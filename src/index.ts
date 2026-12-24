/**
 * Sowel Plugin: Zigbee2MQTT
 *
 * Integrates Zigbee devices via a Zigbee2MQTT MQTT bridge.
 * Subscribes to bridge/devices for discovery, device state, availability, and bridge events.
 * Supports read + write (orders via MQTT publish to device/set topic).
 */

import { MqttConnector } from "./mqtt-connector.js";
import { DEFAULT_MQTT_URL } from "./mqtt-status-detail.js";
import { Zigbee2MqttParser } from "./z2m-parser.js";
import { pairingOf, type PairingControl } from "./pairing.js";
import { DiscoveryRegistry } from "./discovery-registry.js";
import {
  formerNetworkOf,
  parseBaseTopics,
  readPrefixes,
  rememberPrefixes,
  resolveDevice,
  type NetworkPrefixes,
  type TopicConfig,
} from "./base-topics.js";
import { pilotPayloadToZ2m } from "./pilot-wire.js";
import { parseRefreshHours } from "./battery-refresh.js";

// ============================================================
// Local type definitions (no imports from Sowel source)
// ============================================================

interface Logger {
  child(bindings: Record<string, unknown>): Logger;
  info(obj: Record<string, unknown>, msg: string): void;
  info(msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
  debug(obj: Record<string, unknown>, msg: string): void;
}

interface EventBus { emit(event: unknown): void; }
interface SettingsManager { get(key: string): string | undefined; set(key: string, value: string): void; }

interface DeviceManager {
  upsertFromDiscovery(integrationId: string, source: string, discovered: unknown): void;
  updateDeviceData(integrationId: string, sourceDeviceId: string, payload: Record<string, unknown>): void;
  updateDeviceStatus(integrationId: string, sourceDeviceId: string, status: string): void;
  removeStaleDevices(integrationId: string, activeIds: Set<string>): void;
  getAll(): { integrationId: string; sourceDeviceId: string; status: string }[];
  /** Available since Sowel v1.4 — used to reclaim devices stored under a legacy integration id. */
  migrateIntegrationId?(oldIntegrationId: string, newIntegrationId: string): number;
  logSummary(): void;
}

interface Device { id: string; integrationId: string; sourceDeviceId: string; name: string; }
interface PluginDeps { logger: Logger; eventBus: EventBus; settingsManager: SettingsManager; deviceManager: DeviceManager; pluginDir: string; }

type IntegrationStatus = "connected" | "disconnected" | "not_configured" | "error";
interface IntegrationSettingDef { key: string; label: string; type: "text" | "password" | "number" | "boolean"; required: boolean; placeholder?: string; defaultValue?: string; }

interface IntegrationPlugin {
  readonly id: string; readonly name: string; readonly description: string; readonly icon: string;
  readonly apiVersion?: number;
  getStatus(): IntegrationStatus; isConfigured(): boolean; getSettingsSchema(): IntegrationSettingDef[];
  start(options?: { pollOffset?: number }): Promise<void>; stop(): Promise<void>;
  executeOrder(device: Device, orderKeyOrDispatchConfig: string | Record<string, unknown>, value: unknown): Promise<void>;
  readonly pairing?: PairingControl;
  refresh?(): Promise<void>; getStatusDetail?(): string | null; getPollingInfo?(): { lastPollAt: string; intervalMs: number } | null;
}

// ============================================================
// Plugin
// ============================================================

const INTEGRATION_ID = "zigbee2mqtt";
const SETTINGS_PREFIX = `integration.${INTEGRATION_ID}.`;

class Zigbee2MqttPlugin implements IntegrationPlugin {
  readonly id = INTEGRATION_ID;
  readonly name = "Zigbee2MQTT";
  readonly description = "Zigbee devices via MQTT bridge";
  readonly icon = "Radio";
  readonly apiVersion = 2;

  private logger: Logger;
  private eventBus: EventBus;
  private settingsManager: SettingsManager;
  private deviceManager: DeviceManager;
  private mqttConnector: MqttConnector | null = null;
  private status: IntegrationStatus = "disconnected";
  /** One entry per Zigbee2MQTT network, in `base_topic` order. */
  private topics: TopicConfig[] = [];
  /** Device prefix of every network ever served, listed now or not. */
  private prefixes: NetworkPrefixes = {};
  /** Records which network discovered each device — authoritative for order routing. */
  private registry: DiscoveryRegistry | null = null;
  /** One parser per Zigbee2MQTT network, by base topic: orders go through it (spec 234). */
  private readonly parsers = new Map<string, Zigbee2MqttParser>();
  /** By base topic, the devices to put back online when their bridge returns. */
  private readonly onlineBeforeOutage = new Map<string, Set<string>>();
  /** Sowel's "Add a device" (Sowel spec 243). */
  readonly pairing = pairingOf(
    () => new Map([...this.parsers].map(([topic, parser]) => [topic, parser.pairing])),
  );

  constructor(deps: PluginDeps) {
    this.logger = deps.logger;
    this.eventBus = deps.eventBus;
    this.settingsManager = deps.settingsManager;
    this.deviceManager = deps.deviceManager;
  }

  getStatus(): IntegrationStatus {
    if (!this.isConfigured()) return "not_configured";
    if (this.status === "connected" && this.mqttConnector && !this.mqttConnector.isConnected()) return "error";
    return this.status;
  }

  /** Spec 216 (sowel): why the broker connection is down, shown under the status. */
  getStatusDetail(): string | null {
    const status = this.getStatus();
    if (status === "connected" || status === "not_configured") return null;
    return this.mqttConnector?.getStatusDetail() ?? null;
  }

  isConfigured(): boolean { return this.getSetting("mqtt_url") !== undefined; }

  getSettingsSchema(): IntegrationSettingDef[] {
    return [
      { key: "mqtt_url", label: "MQTT Broker URL", type: "text", required: true, placeholder: DEFAULT_MQTT_URL, defaultValue: DEFAULT_MQTT_URL },
      { key: "mqtt_username", label: "MQTT Username", type: "text", required: false },
      { key: "mqtt_password", label: "MQTT Password", type: "password", required: false },
      { key: "mqtt_client_id", label: "MQTT Client ID", type: "text", required: false, defaultValue: "sowel-z2m" },
      { key: "base_topic", label: "Zigbee2MQTT Base Topic(s)", type: "text", required: false, defaultValue: "zigbee2mqtt", placeholder: "zigbee2mqtt, zigbee2mqtt_maison2" },
      { key: "battery_refresh_hours", label: "Battery refresh interval (hours, min 1, 0 = off)", type: "number", required: false, defaultValue: "24" },
    ];
  }

  async start(): Promise<void> {
    if (!this.isConfigured()) { this.status = "not_configured"; return; }

    const mqttUrl = this.getSetting("mqtt_url")!;
    const mqttUsername = this.getSetting("mqtt_username") || undefined;
    const mqttPassword = this.getSetting("mqtt_password") || undefined;
    // Append a random suffix so a stale broker session or a previous Sowel
    // process holding the same clientId can't kick this one in a loop.
    const baseClientId = this.getSetting("mqtt_client_id") ?? "sowel-z2m";
    const mqttClientId = `${baseClientId}-${Math.random().toString(36).slice(2, 8)}`;
    const batteryRefreshHours = parseRefreshHours(this.getSetting("battery_refresh_hours"));

    try {
      this.readNetworks();
      this.reclaimLegacyDevices();
      this.setFormerDevicesOffline();

      const connector = new MqttConnector(
        mqttUrl,
        { username: mqttUsername, password: mqttPassword, clientId: mqttClientId },
        this.eventBus, this.logger, INTEGRATION_ID,
        // Keeps `this.status` in sync with the real socket state for the
        // whole lifetime of the plugin, not just a one-shot snapshot taken
        // before the connection may even be established (see #19).
        // Ignore a connector this plugin no longer owns (a stop/start cycle
        // leaves the old client emitting for a while), and never resurrect a
        // start() that failed.
        (connected) => {
          if (this.mqttConnector !== connector || this.status === "error") return;
          this.status = connected ? "connected" : "disconnected";
        },
      );
      this.mqttConnector = connector;
      await this.mqttConnector.connect();

      // Zigbee2MQTT drives one coordinator per instance, so each network is a
      // separate parser — but they share the MQTT connection, the Sowel
      // integration id, and the stale-device registry.
      const registry = new DiscoveryRegistry(
        this.topics.map((t) => t.baseTopic),
        INTEGRATION_ID,
        this.deviceManager,
        this.logger,
        (id) => formerNetworkOf(id, this.topics, this.prefixes) !== undefined,
      );
      this.registry = registry;
      this.parsers.clear();
      for (const topic of this.topics) {
        const onlineBeforeOutage = this.onlineBeforeOutage.get(topic.baseTopic) ?? new Set<string>();
        this.onlineBeforeOutage.set(topic.baseTopic, onlineBeforeOutage);
        const parser = new Zigbee2MqttParser({
          onlineBeforeOutage,
          integrationId: INTEGRATION_ID,
          baseTopic: topic.baseTopic,
          devicePrefix: topic.devicePrefix,
          mqttConnector: this.mqttConnector,
          deviceManager: this.deviceManager,
          registry,
          logger: this.logger,
          batteryRefreshHours,
        });
        parser.start();
        this.parsers.set(topic.baseTopic, parser);
      }

      // Best-effort snapshot for the log line below — the connector's
      // onStatusChange callback above is the source of truth from here on
      // and will correct this if the broker wasn't reachable yet.
      this.status = this.mqttConnector.isConnected() ? "connected" : "disconnected";
      this.logger.info(
        { networks: this.topics.map((t) => t.baseTopic) } as Record<string, unknown>,
        "Zigbee2MQTT started",
      );
    } catch (err) {
      this.status = "error";
      this.logger.error({ err } as Record<string, unknown>, "Failed to start Zigbee2MQTT");
    }
  }

  async stop(): Promise<void> {
    if (this.mqttConnector) {
      await this.mqttConnector.disconnect();
      this.mqttConnector = null;
      this.registry = null;
      this.parsers.clear();
      this.status = "disconnected";
      this.eventBus.emit({ type: "system.integration.disconnected", integrationId: this.id });
      this.logger.info("Zigbee2MQTT stopped");
    }
  }

  async executeOrder(device: Device, orderKey: string, value: unknown): Promise<void> {
    if (!this.mqttConnector?.isConnected()) throw new Error("MQTT not connected");
    const former = formerNetworkOf(device.sourceDeviceId, this.topics, this.prefixes);
    // Sent to another network, it could act on a device of the same name.
    if (former) throw new Error(`Zigbee network "${former}" is no longer used`);
    // The network that discovered the device owns it — the prefix alone can't
    // tell, since a `topic:` entry produces unprefixed ids. The prefix-based
    // fallback only covers an order arriving before `bridge/devices` (retained,
    // so received right after connect).
    const { baseTopic, deviceName } = resolveDevice(
      this.topics,
      device.sourceDeviceId,
      this.registry?.ownerOf(device.sourceDeviceId),
    );
    const topic = `${baseTopic}/${deviceName}/set`;

    // Composite payload support: when `value` is a plain object, publish it
    // directly as the MQTT payload instead of wrapping under `orderKey`.
    const isCompositeValue =
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value);

    const payload: Record<string, unknown> = isCompositeValue
      ? (value as Record<string, unknown>)
      : { [orderKey]: value };

    const wire = pilotPayloadToZ2m(payload);
    // The network's parser keeps a scalar order for a battery device and sends
    // it again when the device wakes (Sowel spec 234).
    const parser = this.parsers.get(baseTopic);
    if (parser) parser.sendOrder(deviceName, wire, !isCompositeValue);
    else this.mqttConnector.publish(topic, JSON.stringify(wire));
  }

  /** The networks to serve, each under the device prefix it always had. */
  private readNetworks(): void {
    const key = `integration.${INTEGRATION_ID}.network_prefixes`;
    const before = this.settingsManager.get(key);
    const known = readPrefixes(before);
    this.topics = parseBaseTopics(this.getSetting("base_topic"), known);
    this.prefixes = rememberPrefixes(known, this.topics);
    const now = JSON.stringify(this.prefixes);
    if (now !== before) this.settingsManager.set(key, now);
  }

  /** Nothing listens to them any more: they must not look alive. */
  private setFormerDevicesOffline(): void {
    for (const { integrationId, sourceDeviceId, status } of this.deviceManager.getAll()) {
      if (integrationId !== INTEGRATION_ID || status === "offline") continue;
      if (!formerNetworkOf(sourceDeviceId, this.topics, this.prefixes)) continue;
      this.deviceManager.updateDeviceStatus(INTEGRATION_ID, sourceDeviceId, "offline");
    }
  }

  /**
   * Up to v2.3.x the parser passed the base topic where the core expects an
   * integration id, so an install whose `base_topic` was not the default
   * `zigbee2mqtt` stored its devices under that topic. Now that every network
   * reports under `zigbee2mqtt`, those rows would be orphaned — hand them over
   * once, on the primary network only (the secondary ones are new by
   * definition, and their devices are prefixed).
   */
  private reclaimLegacyDevices(): void {
    const primary = this.topics[0]?.baseTopic;
    if (!primary || primary === INTEGRATION_ID) return;
    if (typeof this.deviceManager.migrateIntegrationId !== "function") return;

    const moved = this.deviceManager.migrateIntegrationId(primary, INTEGRATION_ID);
    if (moved > 0) {
      this.logger.info(
        { from: primary, to: INTEGRATION_ID, moved } as Record<string, unknown>,
        "Migrated devices from legacy base-topic integration id",
      );
    }
  }

  private getSetting(key: string): string | undefined { return this.settingsManager.get(`${SETTINGS_PREFIX}${key}`); }
}

// ============================================================
// Plugin entry point
// ============================================================

export function createPlugin(deps: PluginDeps): IntegrationPlugin {
  return new Zigbee2MqttPlugin(deps);
}
