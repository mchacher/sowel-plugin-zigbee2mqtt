/**
 * Zigbee2MQTT Parser — handles bridge/devices discovery, device state, availability, and bridge events.
 * Verbatim port of the built-in Sowel Z2M parser.
 */

import type { MqttConnector } from "./mqtt-connector.js";
import { NetworkPairing } from "./pairing.js";
import type { DiscoveryRegistry } from "./discovery-registry.js";
import { isPilotWireExpose, pilotModeToSowel, pilotPayloadToSowel } from "./pilot-wire.js";
import { Pj1203aHandler, isPj1203a } from "./pj1203a.js";
import { EnergyCounterNormaliser, ENERGY_KEY, ENERGY_TOTAL_KEY } from "./energy-counter.js";
import { BatteryRefresher, BATTERY_READ_PAYLOAD, DEFAULT_REFRESH_HOURS, type PowerCfgDevice } from "./battery-refresh.js";
import { SleepyOrders, wakeSettingKeys } from "./sleepy-orders.js";
import { SchneiderShutters } from "./schneider-shutter.js";

// ============================================================
// Z2M types
// ============================================================

interface Z2MExpose {
  type: "binary" | "numeric" | "enum" | "text" | "composite" | "list";
  name?: string;
  property?: string;
  access?: number;
  unit?: string;
  value_min?: number;
  value_max?: number;
  values?: string[];
  value_on?: unknown;
  value_off?: unknown;
  features?: Z2MExpose[];
  description?: string;
}

interface Z2MDevice {
  ieee_address: string;
  friendly_name: string;
  type: "Coordinator" | "Router" | "EndDevice";
  definition?: { model: string; vendor: string; description: string; exposes: Z2MExpose[] };
  manufacturer?: string;
  model_id?: string;
  /** "Battery", "Mains (single phase)", "DC Source", "Unknown", … */
  power_source?: string;
  /** Bindings and reporting Z2M configured, read by the battery refresh. */
  endpoints?: PowerCfgDevice["endpoints"];
  supported: boolean;
  disabled: boolean;
}

interface Z2MBridgeEvent {
  type: string;
  data: Record<string, unknown>;
}

// ============================================================
// Constants
// ============================================================

type DataType = "number" | "boolean" | "enum" | "text" | "json";
type DataCategory = string;

const Z2M_TYPE_TO_DATA_TYPE: Record<string, DataType> = {
  binary: "boolean", numeric: "number", enum: "enum", text: "text", composite: "json",
};

const Z2M_ACCESS_STATE = 0b001;
const Z2M_ACCESS_SET = 0b010;

/** Keep only JSON primitives — value_on/value_off are untyped in the Z2M schema. */
function wirePrimitive(v: unknown): string | number | boolean | undefined {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? v : undefined;
}

/**
 * Whether Z2M's availability feature is enabled, across config shapes:
 * Z2M 2.x: `config.availability.enabled` (boolean). Z2M 1.x legacy:
 * `config.availability` as a boolean, or an object without `enabled`
 * (object form meant enabled). Absent config → disabled.
 */
export function availabilityEnabledFromBridgeInfo(info: unknown): boolean {
  if (typeof info !== "object" || info === null) return false;
  const avail = (info as { config?: { availability?: unknown } }).config?.availability;
  if (typeof avail === "boolean") return avail;
  if (typeof avail === "object" && avail !== null) {
    const enabled = (avail as { enabled?: unknown }).enabled;
    return typeof enabled === "boolean" ? enabled : true;
  }
  return false;
}

/**
 * Read `bridge/state`, which Z2M publishes as `{"state":"online"}` (2.x) and
 * used to publish as the bare string `online` (1.x). The same shapes come back
 * as the broker-delivered last will when the instance dies. Anything else is
 * ignored rather than guessed.
 */
export function parseBridgeState(raw: string): "online" | "offline" | null {
  let value: unknown = raw.trim();
  try {
    const parsed: unknown = JSON.parse(raw);
    value = typeof parsed === "object" && parsed !== null ? (parsed as { state?: unknown }).state : parsed;
  } catch { /* bare string (Z2M 1.x) — keep the trimmed payload */ }
  return value === "online" || value === "offline" ? value : null;
}

const PROPERTY_TO_CATEGORY: Record<string, DataCategory> = {
  occupancy: "motion", presence: "motion",
  // Sowel spec 245: `temperature` and `humidity` are the air inside a room, which
  // the zone averages. A chip or the soil has a category of its own.
  temperature: "temperature", device_temperature: "temperature_device", soil_temperature: "temperature_soil",
  humidity: "humidity", soil_moisture: "humidity_soil",
  pressure: "pressure",
  illuminance: "luminosity", illuminance_lux: "luminosity",
  battery: "battery",
  // NOT "battery": that category's contract is a numeric percentage, and this
  // is a boolean flag. Core's low-battery monitor (spec 143) matches it by key
  // regardless of category — `isBatteryData` is `category === "battery" ||
  // key === "battery_low"` — so the semantics are kept without lying about the
  // type. See the regression note in the test file.
  battery_low: "generic",
  voltage: "voltage", current: "current",
  power: "power", energy: "energy",
  co2: "co2", voc: "voc",
  action: "action",
  // Core recognises door/window openings via "contact_door" / "contact_window"
  // (drives gate open/closed state + the zone openDoors/openWindows counts).
  // Default to door; can be re-categorised to contact_window per device.
  contact: "contact_door",
  state: "on_off_state",
  // color_temp is its own category: under light_brightness a bulb exposing
  // both landed two readings on the alias `brightness` (sowel#931).
  brightness: "light_brightness", color_temp: "light_color_temp",
  position: "shutter_position",
  rain: "rain", wind: "wind", noise: "noise",
  // The core's leak/smoke alarms and zone folds key on these categories;
  // under "generic" a leak sensor could never raise its alarm (sowel#931).
  water_leak: "water_leak", smoke: "smoke",
  // Sowel spec 271: the flow of a valve, recognised by its name until then.
  flow: "water_flow",
};

const PROPERTY_TO_ORDER_CATEGORY: Record<string, string> = {
  brightness: "set_brightness",
  color_temp: "set_color_temp",
  color: "set_color",
  color_xy: "set_color",
  color_hs: "set_color",
  position: "set_shutter_position",
};

const LIGHT_INDICATOR_PROPERTIES = new Set(["brightness", "color_temp", "color", "color_xy", "color_hs"]);

// ============================================================
// Category inference
// ============================================================

/**
 * Map Zigbee2MQTT's `power_source` onto Sowel's vocabulary (spec 143). Sowel
 * only alerts on low batteries of devices it knows run on one, so an unmapped
 * or missing value must stay `unknown` (Sowel then falls back to its own
 * heuristic) rather than guess.
 */
export function mapPowerSource(powerSource?: string): PowerSource {
  if (!powerSource) return "unknown";
  const s = powerSource.toLowerCase();
  if (s.includes("battery")) return "battery";
  if (s.includes("mains")) return "mains";
  if (s.includes("dc source")) return "dc";
  return "unknown";
}

/**
 * A relay / switch on-off channel: `state`, or an endpoint-suffixed
 * `state_l1` / `state_left` / `state_right`, exposed as a `binary` (ON/OFF).
 *
 * The plain-`state`-under-a-`switch`-grouping check alone misses Tuya relay
 * modules (e.g. WHD02) that expose the switch at the top level or per-endpoint
 * — those land as category `generic` with no `toggle_power` order, so they
 * cannot be bound to a light or switch equipment. Gating on `binary` keeps an
 * enum `state` (cover OPEN/CLOSE/STOP, appliance run/pause) out.
 */
const RELAY_STATE_PROPERTY = /^state(_.+)?$/;
function isRelayState(property: string, exposeType?: string): boolean {
  return exposeType === "binary" && RELAY_STATE_PROPERTY.test(property);
}

/**
 * A motion sensor's detection sensitivity (Sowel spec 234): the enum
 * `sensitivity` of a device that reports `occupancy`. On other devices (a
 * vibration sensor, a smoke detector) the same name means something else.
 */
function isMotionSensitivity(property: string, allProperties: Set<string>, exposeType?: string): boolean {
  return property === "sensitivity" && exposeType === "enum" && allProperties.has("occupancy");
}

/**
 * A lock's own `state` is a binary too (LOCK / UNLOCK), under a `lock` grouping.
 * It is not a relay: declared as one, "off" would unlock the door.
 */
function isLockState(property: string, parentExposeType?: string): boolean {
  return parentExposeType === "lock" && RELAY_STATE_PROPERTY.test(property);
}

export function inferCategory(
  property: string,
  allProperties: Set<string>,
  parentExposeType?: string,
  exposeType?: string,
): DataCategory {
  if (isLockState(property, parentExposeType)) return "lock_state";
  if (property === "state") {
    if (parentExposeType === "light" || parentExposeType === "switch") return "on_off_state";
    const hasLightProperties = [...LIGHT_INDICATOR_PROPERTIES].some((p) => allProperties.has(p));
    if (hasLightProperties) return "on_off_state";
    // A top-level binary `state` (no switch grouping) is a relay/switch.
    if (exposeType === "binary") return "on_off_state";
    return "generic";
  }
  // Endpoint-suffixed relay channel (state_l1, state_left, ...).
  if (isRelayState(property, exposeType)) return "on_off_state";
  if (isMotionSensitivity(property, allProperties, exposeType)) return "motion_sensitivity";
  return PROPERTY_TO_CATEGORY[property] ?? "generic";
}

export function inferOrderCategory(
  property: string,
  allProperties: Set<string>,
  parentExposeType?: string,
  exposeType?: string,
): string | undefined {
  // Sowel has no lock order: without a category, it is no longer an on/off candidate.
  if (isLockState(property, parentExposeType)) return undefined;
  if (property === "state") {
    if (parentExposeType === "cover") return "shutter_move";
    if (parentExposeType === "light" || parentExposeType === "switch") return "toggle_power";
    const hasLightProperties = [...LIGHT_INDICATOR_PROPERTIES].some((p) => allProperties.has(p));
    if (hasLightProperties) return "toggle_power";
    // A top-level binary `state` (no switch grouping) is a relay on-off command.
    if (exposeType === "binary") return "toggle_power";
    return undefined;
  }
  // Endpoint-suffixed relay command (state_l1, state_left, ...).
  if (isRelayState(property, exposeType)) return "toggle_power";
  if (isMotionSensitivity(property, allProperties, exposeType)) return "set_motion_sensitivity";
  return PROPERTY_TO_ORDER_CATEGORY[property];
}

function collectProperties(exposes: Z2MExpose[]): Set<string> {
  const props = new Set<string>();
  for (const expose of exposes) {
    if (expose.property) props.add(expose.property);
    if (expose.features) for (const prop of collectProperties(expose.features)) props.add(prop);
  }
  return props;
}

// ============================================================
// Types for DeviceManager interaction
// ============================================================

type PowerSource = "battery" | "mains" | "dc" | "unknown";

interface DiscoveredDevice {
  ieeeAddress?: string; friendlyName: string; manufacturer?: string; model?: string;
  powerSource?: PowerSource;
  rawExpose?: unknown;
  data: {
    key: string; type: string; category: string; unit?: string; enumValues?: string[];
    valueOn?: string | number | boolean; valueOff?: string | number | boolean;
  }[];
  orders: {
    key: string; type: string; category?: string; min?: number; max?: number;
    enumValues?: string[]; unit?: string;
    valueOn?: string | number | boolean; valueOff?: string | number | boolean;
  }[];
}

interface DeviceManager {
  upsertFromDiscovery(integrationId: string, source: string, discovered: DiscoveredDevice): void;
  updateDeviceData(integrationId: string, sourceDeviceId: string, payload: Record<string, unknown>): void;
  updateDeviceStatus(integrationId: string, sourceDeviceId: string, status: string): void;
  getAll(): { integrationId: string; sourceDeviceId: string; status: string }[];
  /** Available since Sowel v1.5.1 — used by the PJ-1203A handler for baselines. */
  getDeviceDataValue?(integrationId: string, sourceDeviceId: string, key: string): string | number | boolean | null;
  logSummary(): void;
}

interface Logger {
  child(bindings: Record<string, unknown>): Logger;
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
  debug(obj: Record<string, unknown>, msg: string): void;
}

// ============================================================
// Parser
// ============================================================

export interface ParserOptions {
  /** Sowel integration id — the same for every network the plugin serves. */
  integrationId: string;
  /** MQTT base topic of this Z2M instance. */
  baseTopic: string;
  /** Prepended to friendly names to build Sowel source ids. Empty for the primary network. */
  devicePrefix: string;
  mqttConnector: MqttConnector;
  deviceManager: DeviceManager;
  /** Shared across networks so stale cleanup runs on the union of their devices. */
  registry: DiscoveryRegistry;
  logger: Logger;
  /** Hours between two battery reads of one device; 0 disables (issue #23). */
  batteryRefreshHours?: number;
  /** Kept by the plugin, so that a restart during an outage forgets nothing. */
  onlineBeforeOutage?: Set<string>;
}

/** One instance per Zigbee2MQTT network; several share the MQTT connection. */
export class Zigbee2MqttParser {
  private logger: Logger;
  private mqttConnector: MqttConnector;
  private deviceManager: DeviceManager;
  private registry: DiscoveryRegistry;
  private integrationId: string;
  private baseTopic: string;
  private devicePrefix: string;
  /** Devices needing a bespoke multi-channel mapping (see pj1203a.ts). */
  private pj1203a: Pj1203aHandler;
  /** Cumulative Zigbee `energy` counters turned into Sowel Wh deltas (issue #17). */
  private energyCounter: EnergyCounterNormaliser;
  /** Battery read sent when a device that never reports it wakes up (issue #23). */
  private batteryRefresh: BatteryRefresher;
  /** Orders kept for battery devices and sent again when they wake (Sowel spec 234). */
  private sleepyOrders: SleepyOrders;
  /** Sends a full opening as OPEN to the modules that need it (sowel#1567). */
  private readonly schneiderShutters = new SchneiderShutters();
  /** Lets new devices in, from Sowel (Sowel spec 243). */
  readonly pairing: NetworkPairing;
  /** null until bridge/info is seen; availability messages are queued meanwhile. */
  private availabilityEnabled: boolean | null = null;
  private pendingAvailability: { deviceName: string; status: "online" | "offline" }[] = [];
  /** Sowel source ids owned by this network, from the last bridge/devices. */
  private knownSourceIds = new Set<string>();
  /** null until bridge/state is seen. */
  private bridgeOnline: boolean | null = null;
  /** Source ids to put back online when the bridge returns (sowel#1452). */
  private readonly onlineBeforeOutage: Set<string>;

  constructor(options: ParserOptions) {
    this.onlineBeforeOutage = options.onlineBeforeOutage ?? new Set();
    this.integrationId = options.integrationId;
    this.baseTopic = options.baseTopic;
    this.devicePrefix = options.devicePrefix;
    this.mqttConnector = options.mqttConnector;
    this.deviceManager = options.deviceManager;
    this.registry = options.registry;
    this.logger = options.logger.child({ module: "z2m-parser", baseTopic: options.baseTopic });
    this.pairing = new NetworkPairing(options.baseTopic, options.mqttConnector, this.logger);
    this.pj1203a = new Pj1203aHandler(
      options.integrationId,
      options.devicePrefix,
      options.deviceManager,
      this.logger,
    );
    this.energyCounter = new EnergyCounterNormaliser(
      options.integrationId,
      options.deviceManager,
      this.logger,
    );
    this.batteryRefresh = new BatteryRefresher(
      options.batteryRefreshHours ?? DEFAULT_REFRESH_HOURS,
      (friendlyName) => this.mqttConnector.publish(`${this.baseTopic}/${friendlyName}/set`, BATTERY_READ_PAYLOAD),
      this.logger,
    );
    this.sleepyOrders = new SleepyOrders(
      (friendlyName, payload) => this.mqttConnector.publish(`${this.baseTopic}/${friendlyName}/set`, JSON.stringify(payload)),
      this.logger,
    );
  }

  /**
   * Publish an order to a device of this network. A single scalar setting of a
   * battery device (`wakeSettingKeys`) is also kept and sent again on its next wake-ups until
   * Zigbee2MQTT reports the value (Sowel spec 234): sent now, the device is
   * most likely asleep and the order lost.
   */
  sendOrder(deviceName: string, order: Record<string, unknown>, keepForWake: boolean): void {
    const payload = this.schneiderShutters.translate(deviceName, order);
    this.mqttConnector.publish(`${this.baseTopic}/${deviceName}/set`, JSON.stringify(payload));
    const entries = Object.entries(payload);
    if (!keepForWake || entries.length !== 1) return;
    const [key, value] = entries[0];
    if (value !== null && typeof value === "object") return;
    this.sleepyOrders.keep(deviceName, key, value);
  }

  /**
   * Sowel source device id for a Z2M friendly name on this network.
   * Only the prefix distinguishes two networks, and a network keeps its own.
   */
  private sourceId(friendlyName: string): string {
    return `${this.devicePrefix}${friendlyName}`;
  }

  start(): void {
    this.mqttConnector.subscribe(`${this.baseTopic}/bridge/state`, (_topic, payload) => { this.handleBridgeState(payload); });
    this.mqttConnector.subscribe(`${this.baseTopic}/bridge/info`, (_topic, payload) => { this.handleBridgeInfo(payload); });
    this.mqttConnector.subscribe(`${this.baseTopic}/bridge/devices`, (_topic, payload) => { this.handleBridgeDevices(payload); });
    this.mqttConnector.subscribe(`${this.baseTopic}/bridge/event`, (_topic, payload) => { this.handleBridgeEvent(payload); });
    this.mqttConnector.subscribe(`${this.baseTopic}/bridge/response/permit_join`, (_topic, payload) => { this.pairing.onResponse(JSON.parse(payload.toString())); });
    this.mqttConnector.subscribe(`${this.baseTopic}/+`, (topic, payload) => { this.handleDeviceState(topic, payload); });
    this.mqttConnector.subscribe(`${this.baseTopic}/+/availability`, (topic, payload) => { this.handleDeviceAvailability(topic, payload); });
    this.logger.info({ baseTopic: this.baseTopic }, "Zigbee2MQTT parser started");
  }

  /**
   * Track the Z2M instance itself (`bridge/state`: retained, and the MQTT last
   * will Z2M registers with the broker).
   *
   * A dead Z2M instance is invisible from the device topics alone: it stops
   * publishing, its retained `<device>/availability` topics keep their last
   * "online", and the plugin's own MQTT connection to the broker stays up — so
   * every device of that network sits on a stale "online" for as long as the
   * instance is down. `bridge/state` is the only signal that the whole network
   * went away, so mirror it onto the devices it owns.
   *
   * This matters most on a multi-instance setup, where one dead coordinator
   * leaves the integration "connected" and the rest of the home reporting
   * normally, and on installs that keep Z2M's availability feature disabled,
   * where nothing else can ever mark a device offline.
   */
  private handleBridgeState(payload: Buffer): void {
    const state = parseBridgeState(payload.toString());
    if (state === null) return;
    const online = state === "online";
    if (this.bridgeOnline === online) return;
    const first = this.bridgeOnline === null;
    this.bridgeOnline = online;

    if (online) {
      this.restoreAfterOutage();
      if (!first) {
        this.batteryRefresh.bridgeRestarted();
        this.sleepyOrders.bridgeRestarted();
      }
      return;
    }
    this.pairing.onOffline();
    this.markAllOffline();
  }

  /**
   * Undo `markAllOffline()` (sowel#1452).
   *
   * "offline" is also what the broker says when the broker itself restarts: it
   * delivers Z2M's last will while Z2M keeps running. Z2M then only publishes
   * `bridge/state` again. It sends its cached device states when it starts, not
   * when it reconnects, so waiting for them left quiet devices (shutters,
   * buttons) offline for hours. A device that was not online before the outage
   * is left alone, unless its availability topic said otherwise meanwhile: the
   * bridge coming back says nothing new about it.
   */
  private restoreAfterOutage(): void {
    // Until the device list is read, there is nothing to match them with.
    if (this.onlineBeforeOutage.size === 0 || this.knownSourceIds.size === 0) return;
    const restored = [...this.onlineBeforeOutage].filter((id) => this.knownSourceIds.has(id));
    this.onlineBeforeOutage.clear();
    this.logger.info({ devices: restored.length }, "Zigbee2MQTT bridge back online — restoring its devices");
    for (const sourceDeviceId of restored) {
      this.deviceManager.updateDeviceStatus(this.integrationId, sourceDeviceId, "online");
    }
  }

  /**
   * Mirror a down bridge onto every device it owns, remembering which ones were
   * online. That is read from Sowel, not tracked here: after a plugin restart
   * this parser has heard from almost no device yet.
   */
  private markAllOffline(): void {
    for (const device of this.deviceManager.getAll()) {
      if (device.integrationId !== this.integrationId || device.status !== "online") continue;
      if (this.knownSourceIds.has(device.sourceDeviceId)) this.onlineBeforeOutage.add(device.sourceDeviceId);
    }
    this.logger.warn(
      { devices: this.knownSourceIds.size },
      "Zigbee2MQTT bridge offline — marking its devices offline",
    );
    for (const sourceDeviceId of this.knownSourceIds) {
      this.deviceManager.updateDeviceStatus(this.integrationId, sourceDeviceId, "offline");
    }
  }

  /**
   * Track whether Z2M's availability feature is enabled (bridge/info, retained).
   *
   * When the feature is disabled, `<device>/availability` topics can only be
   * stale retained leftovers from a time it was enabled — Z2M neither updates
   * nor clears them on disable — and honoring them falsely marks working
   * devices offline at every (re)subscribe. Availability messages that arrive
   * before bridge/info are queued and replayed once the flag is known.
   */
  private handleBridgeInfo(payload: Buffer): void {
    try {
      const info = JSON.parse(payload.toString());
      this.pairing.onInfo(info);
      this.schneiderShutters.onInfo(info);
      const enabled = availabilityEnabledFromBridgeInfo(info);
      const previous = this.availabilityEnabled;
      this.availabilityEnabled = enabled;
      if (previous === null || previous !== enabled) {
        this.logger.info({ enabled }, enabled
          ? "Z2M availability feature enabled — availability topics honored"
          : "Z2M availability feature disabled — availability topics ignored (stale retained)");
      }
      const pending = this.pendingAvailability;
      this.pendingAvailability = [];
      if (enabled) for (const p of pending) this.applyAvailability(p.deviceName, p.status);
    } catch (err) { this.logger.error({ err } as Record<string, unknown>, "Failed to parse bridge/info"); }
  }

  private handleBridgeDevices(payload: Buffer): void {
    try {
      const devices: Z2MDevice[] = JSON.parse(payload.toString());
      this.logger.info({ count: devices.length }, "Received bridge/devices");
      const currentNames = new Set<string>();
      const pj1203aNames = new Set<string>();
      for (const z2mDevice of devices) {
        if (z2mDevice.type === "Coordinator") continue;
        if (!z2mDevice.supported || z2mDevice.disabled) continue;

        // Multi-channel energy meter: registered as one Sowel device per channel
        // instead of a single flattened one. Its friendly_name is deliberately
        // absent from currentNames so a monolithic device left over from an
        // older plugin version is garbage-collected below.
        if (isPj1203a(z2mDevice.definition?.model, z2mDevice.model_id)) {
          pj1203aNames.add(z2mDevice.friendly_name);
          for (const sid of this.pj1203a.discover(z2mDevice)) currentNames.add(sid);
          continue;
        }

        currentNames.add(this.sourceId(z2mDevice.friendly_name));
        const parsed = this.parseZ2MDevice(z2mDevice);
        if (parsed) this.deviceManager.upsertFromDiscovery(this.integrationId, "zigbee2mqtt", parsed);
      }
      const live = devices.filter((d) => d.type !== "Coordinator" && d.supported && !d.disabled);
      this.batteryRefresh.learn(live);
      this.schneiderShutters.learn(live);
      this.sleepyOrders.learn(live.map((d) => ({
        friendly_name: d.friendly_name,
        power_source: d.power_source,
        settingKeys: wakeSettingKeys(collectProperties(d.definition?.exposes ?? [])),
      })));
      this.pj1203a.retainOnly(pj1203aNames);
      this.energyCounter.retainOnly(currentNames);
      this.knownSourceIds = currentNames;
      this.registry.report(this.baseTopic, currentNames);
      // Both topics are retained, so on (re)subscribe they can arrive in either
      // order: a bridge already known to be down must still reach the devices
      // discovered after it.
      if (this.bridgeOnline === false) this.markAllOffline();
      else if (this.bridgeOnline) this.restoreAfterOutage();
    } catch (err) { this.logger.error({ err } as Record<string, unknown>, "Failed to parse bridge/devices"); }
  }

  private handleBridgeEvent(payload: Buffer): void {
    try {
      const event: Z2MBridgeEvent = JSON.parse(payload.toString());
      this.pairing.onEvent(event);
      if (event.type === "device_joined" || event.type === "device_announce" || event.type === "device_interview") {
        this.logger.info({ eventType: event.type, data: event.data }, "Bridge event");
      }
      // A battery device announces itself when its cell is swapped (issue #23).
      if (event.type === "device_announce" && typeof event.data?.friendly_name === "string") {
        this.batteryRefresh.rejoined(event.data.friendly_name);
      }
    } catch (err) { this.logger.error({ err } as Record<string, unknown>, "Failed to parse bridge/event"); }
  }

  private handleDeviceState(topic: string, payload: Buffer): void {
    const prefix = `${this.baseTopic}/`;
    if (!topic.startsWith(prefix)) return;
    const rest = topic.slice(prefix.length);
    if (rest.startsWith("bridge/") || rest.includes("/")) return;
    let data: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(payload.toString());
      if (typeof parsed !== "object" || parsed === null) return;
      data = parsed as Record<string, unknown>;
      if (this.pj1203a.isKnown(rest)) {
        this.pj1203a.handleState(rest, data as Record<string, unknown>);
        for (const id of this.pj1203a.sourceIds(rest)) this.stayOffline(id);
        return;
      }
      const sourceId = this.sourceId(rest);
      this.deviceManager.updateDeviceData(
        this.integrationId,
        sourceId,
        pilotPayloadToSowel(this.energyCounter.normalise(sourceId, data as Record<string, unknown>)),
      );
      this.stayOffline(sourceId);
    } catch { /* non-JSON ignored */ return; }
    try {
      this.sleepyOrders.onState(rest, data);
    } catch (err) {
      this.logger.error({ err, device: rest } as Record<string, unknown>, "Sleepy order delivery failed");
    }
    try {
      this.batteryRefresh.onWake(rest);
    } catch (err) {
      this.logger.error({ err, device: rest } as Record<string, unknown>, "Battery refresh failed");
    }
  }

  /**
   * A value read while the bridge is down was retained by the broker (Z2M's
   * `retain` option). Sowel takes any value as a sign of life: nothing is alive.
   */
  private stayOffline(sourceDeviceId: string): void {
    if (this.bridgeOnline !== false) return;
    this.deviceManager.updateDeviceStatus(this.integrationId, sourceDeviceId, "offline");
  }

  private handleDeviceAvailability(topic: string, payload: Buffer): void {
    const prefix = `${this.baseTopic}/`;
    const suffix = "/availability";
    if (!topic.startsWith(prefix) || !topic.endsWith(suffix)) return;
    const deviceName = topic.slice(prefix.length, -suffix.length);
    try {
      const raw = payload.toString();
      let status: string;
      try { const parsed = JSON.parse(raw); status = typeof parsed === "object" && parsed !== null ? parsed.state : raw; }
      catch { status = raw; }
      if (status === "online" || status === "offline") {
        if (this.availabilityEnabled === null) {
          // bridge/info not seen yet — queue instead of trusting blindly.
          if (this.pendingAvailability.length < 512) this.pendingAvailability.push({ deviceName, status });
          return;
        }
        if (!this.availabilityEnabled) {
          this.logger.debug({ deviceName, status } as Record<string, unknown>, "Availability ignored (feature disabled in Z2M)");
          return;
        }
        this.applyAvailability(deviceName, status);
      }
    } catch (err) { this.logger.error({ err, topic } as Record<string, unknown>, "Failed to parse availability"); }
  }

  private applyAvailability(deviceName: string, status: "online" | "offline"): void {
    const sourceIds = this.pj1203a.isKnown(deviceName)
      ? this.pj1203a.sourceIds(deviceName)
      : [this.sourceId(deviceName)];
    for (const sourceDeviceId of sourceIds) {
      // A retained topic is Z2M's last word on the device: read while the bridge
      // is down, it decides what to restore, but nothing is reachable now.
      if (status === "offline") this.onlineBeforeOutage.delete(sourceDeviceId);
      else if (this.bridgeOnline === false) {
        this.onlineBeforeOutage.add(sourceDeviceId);
        continue;
      }
      this.deviceManager.updateDeviceStatus(this.integrationId, sourceDeviceId, status);
    }
  }

  private parseZ2MDevice(z2mDevice: Z2MDevice): DiscoveredDevice | null {
    const exposes = z2mDevice.definition?.exposes ?? [];
    const allProperties = collectProperties(exposes);
    const data: DiscoveredDevice["data"] = [];
    const orders: DiscoveredDevice["orders"] = [];
    this.flattenExposes(exposes, allProperties, data, orders, z2mDevice.friendly_name);
    this.declareEnergyAsDelta(this.sourceId(z2mDevice.friendly_name), data);
    return {
      ieeeAddress: z2mDevice.ieee_address,
      // friendlyName drives sourceDeviceId in upsertFromDiscovery — prefixed so
      // two networks can host the same friendly name.
      friendlyName: this.sourceId(z2mDevice.friendly_name),
      manufacturer: z2mDevice.definition?.vendor ?? z2mDevice.manufacturer,
      model: z2mDevice.definition?.model ?? z2mDevice.model_id,
      // Only an explicit Z2M declaration writes powerSource; an absent field
      // stays undefined so core keeps the last known value (device-manager's
      // `?? existing.power_source`) rather than clobbering it to "unknown".
      powerSource: z2mDevice.power_source
        ? mapPowerSource(z2mDevice.power_source)
        : undefined,
      data, orders, rawExpose: exposes,
    };
  }

  /**
   * Re-declare a cumulative `energy` expose as what core actually receives: a
   * Wh delta. The raw counter keeps its own key, deliberately outside
   * `category: "energy"` so it never reaches an energy aggregation.
   * See energy-counter.ts for why Zigbee lets us assert this generically.
   */
  private declareEnergyAsDelta(sourceId: string, data: DiscoveredDevice["data"]): void {
    const energy = data.find((d) => d.key === ENERGY_KEY);
    if (!energy || energy.category !== "energy") return;

    // A device already publishing its own `energy_total` would collide on the
    // declaration and on the payload key: leave it entirely alone.
    if (data.some((d) => d.key === ENERGY_TOTAL_KEY)) return;

    const rawUnit = energy.unit;
    this.energyCounter.register(sourceId, rawUnit);
    energy.unit = "Wh";
    data.push({ key: ENERGY_TOTAL_KEY, type: "number", category: "generic", unit: rawUnit });
  }

  private flattenExposes(
    exposes: Z2MExpose[], allProperties: Set<string>,
    data: DiscoveredDevice["data"], orders: DiscoveredDevice["orders"],
    deviceName: string, parentExposeType?: string,
  ): void {
    for (const expose of exposes) {
      if ((expose.type === "composite" || expose.type === "list") && expose.features) {
        this.flattenExposes(expose.features, allProperties, data, orders, deviceName, parentExposeType);
        continue;
      }
      if (!expose.property && expose.features) {
        this.flattenExposes(expose.features, allProperties, data, orders, deviceName, expose.type);
        continue;
      }
      if (!expose.property) continue;

      const access = expose.access ?? Z2M_ACCESS_STATE;
      const dataType = Z2M_TYPE_TO_DATA_TYPE[expose.type] ?? "text";
      const pilotWire = isPilotWireExpose(expose);
      const enumValues = pilotWire ? expose.values?.map(pilotModeToSowel) : expose.values;

      if (access & Z2M_ACCESS_STATE) {
        const category = pilotWire
          ? "pilot_wire_mode"
          : inferCategory(expose.property, allProperties, parentExposeType, expose.type);
        data.push({
          key: expose.property, type: dataType, category, unit: expose.unit, enumValues,
          // Same wire literals as the order below, on the reading side. Core
          // coerces a boolean value onto them at ingestion (Sowel >= 1.56),
          // so a binary expose whose vocabulary is not ON/OFF — child_lock's
          // LOCK/UNLOCK, typically — no longer lands as a raw string in a
          // column declared boolean. Ignored by older cores.
          valueOn: wirePrimitive(expose.value_on), valueOff: wirePrimitive(expose.value_off),
        });
      }

      if (access & Z2M_ACCESS_SET) {
        const orderCat = pilotWire
          ? "set_pilot_wire_mode"
          : inferOrderCategory(expose.property, allProperties, parentExposeType, expose.type);
        orders.push({
          key: expose.property, type: dataType, category: orderCat,
          min: expose.value_min, max: expose.value_max, enumValues, unit: expose.unit,
          // Wire representations of a binary expose (usually "ON"/"OFF", but
          // some devices use literal booleans or "LOCK"/"UNLOCK"). Core maps
          // boolean order values onto them at dispatch (Sowel >= 1.34), so
          // executeOrder stays a pass-through. Fixes silently dropped
          // {"state": true} payloads (issue #4).
          valueOn: wirePrimitive(expose.value_on), valueOff: wirePrimitive(expose.value_off),
        });
      }
    }
  }
}
