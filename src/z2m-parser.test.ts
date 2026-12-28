import { describe, it, expect } from "vitest";
import { inferCategory, inferOrderCategory, mapPowerSource } from "./z2m-parser.js";

describe("inferCategory", () => {
  it("maps a contact sensor to contact_door (recognised by core for open/closed + openDoors)", () => {
    // Regression: previously mapped to "contact", which core does not recognise,
    // so gate open/closed state and the zone openDoors count stayed empty.
    expect(inferCategory("contact", new Set(["contact", "battery"]))).toBe("contact_door");
  });

  it("keeps the other common mappings", () => {
    expect(inferCategory("occupancy", new Set(["occupancy"]))).toBe("motion");
    expect(inferCategory("temperature", new Set(["temperature", "humidity"]))).toBe("temperature");
    expect(inferCategory("illuminance", new Set(["illuminance"]))).toBe("luminosity");
    expect(inferCategory("linkquality", new Set(["linkquality"]))).toBe("generic");
  });

  it("keeps a chip's and the soil's readings out of the room's (sowel spec 245)", () => {
    const props = new Set(["device_temperature", "soil_temperature", "soil_moisture", "humidity"]);
    expect(inferCategory("device_temperature", props)).toBe("temperature_device");
    expect(inferCategory("soil_temperature", props)).toBe("temperature_soil");
    expect(inferCategory("soil_moisture", props)).toBe("humidity_soil");
    expect(inferCategory("humidity", props)).toBe("humidity");
  });

  it("resolves `state` by context", () => {
    expect(inferCategory("state", new Set(["state"]), "switch")).toBe("on_off_state");
    expect(inferCategory("state", new Set(["state", "brightness"]))).toBe("on_off_state");
    expect(inferCategory("state", new Set(["state"]))).toBe("generic");
  });

  it("treats a top-level binary `state` as a relay (Tuya WHD02 & co.)", () => {
    // No switch grouping, no light siblings, but binary ON/OFF → relay.
    expect(inferCategory("state", new Set(["state"]), undefined, "binary")).toBe("on_off_state");
  });

  it("treats endpoint-suffixed binary `state_lN` channels as relays", () => {
    expect(inferCategory("state_l1", new Set(["state_l1", "state_l2"]), undefined, "binary")).toBe(
      "on_off_state",
    );
    expect(inferCategory("state_left", new Set(["state_left"]), undefined, "binary")).toBe(
      "on_off_state",
    );
  });

  it("does NOT relay-classify an enum `state` (cover / appliance)", () => {
    // OPEN/CLOSE/STOP or run/pause come through as enum, must stay generic.
    expect(inferCategory("state", new Set(["state"]), undefined, "enum")).toBe("generic");
    expect(inferCategory("state_x", new Set(["state_x"]), undefined, "enum")).toBe("generic");
  });
});

describe("inferOrderCategory", () => {
  it("keeps existing switch/light and cover behavior", () => {
    expect(inferOrderCategory("state", new Set(["state"]), "switch")).toBe("toggle_power");
    expect(inferOrderCategory("state", new Set(["state"]), "cover")).toBe("shutter_move");
    expect(inferOrderCategory("state", new Set(["state", "brightness"]))).toBe("toggle_power");
    expect(inferOrderCategory("state", new Set(["state"]))).toBeUndefined();
  });

  it("makes a top-level binary `state` an on-off command (the WHD02 fix)", () => {
    // This is what gives the device a `toggle_power` order, which the core
    // on/off candidate rule requires to bind it to a light/switch equipment.
    expect(inferOrderCategory("state", new Set(["state"]), undefined, "binary")).toBe(
      "toggle_power",
    );
    expect(inferOrderCategory("state_l1", new Set(["state_l1"]), undefined, "binary")).toBe(
      "toggle_power",
    );
  });

  it("leaves an enum `state` without a relay order category", () => {
    expect(inferOrderCategory("state", new Set(["state"]), undefined, "enum")).toBeUndefined();
  });
});

// ============================================================
// Discovery: binary wire values on orders (issue #4)
// ============================================================

import { Zigbee2MqttParser } from "./z2m-parser.js";

function runDiscovery(z2mDevices: unknown[]): any[] {
  const handlers = new Map<string, (topic: string, payload: Buffer) => void>();
  const mqtt = {
    subscribe: (pattern: string, handler: (topic: string, payload: Buffer) => void) => {
      handlers.set(pattern, handler);
    },
    publish: () => true,
    isConnected: () => true,
  };
  const discovered: any[] = [];
  const deviceManager = {
    upsertFromDiscovery: (_id: string, _src: string, d: unknown) => discovered.push(d),
    updateDeviceData: () => {},
    updateDeviceStatus: () => {},
    removeStaleDevices: () => {},
    logSummary: () => {},
  };
  const logger = {
    child: () => logger,
    info: () => {},
    error: () => {},
  } as any;
  const parser = new Zigbee2MqttParser({
    integrationId: "zigbee2mqtt",
    baseTopic: "z2m",
    devicePrefix: "",
    mqttConnector: mqtt as any,
    deviceManager: deviceManager as any,
    registry: { report: () => {} } as any,
    logger,
  });
  parser.start();
  handlers.get("z2m/bridge/devices")!("z2m/bridge/devices", Buffer.from(JSON.stringify(z2mDevices)));
  return discovered;
}

describe("discovery order wire values (issue #4)", () => {
  const device = (exposes: unknown[]) => ({
    ieee_address: "0xabc",
    friendly_name: "relay",
    type: "Router",
    supported: true,
    disabled: false,
    definition: { model: "WHD02", vendor: "Tuya", exposes },
  });

  it("propagates value_on/value_off from a binary expose onto the order", () => {
    const [d] = runDiscovery([
      device([
        { type: "binary", property: "state", access: 7, value_on: "ON", value_off: "OFF" },
      ]),
    ]);
    const order = d.orders.find((o: any) => o.key === "state");
    expect(order.valueOn).toBe("ON");
    expect(order.valueOff).toBe("OFF");
  });

  it("keeps literal boolean wire values as booleans", () => {
    const [d] = runDiscovery([
      device([
        { type: "binary", property: "led_night", access: 7, value_on: true, value_off: false },
      ]),
    ]);
    const order = d.orders.find((o: any) => o.key === "led_night");
    expect(order.valueOn).toBe(true);
    expect(order.valueOff).toBe(false);
  });

  it("leaves wire values undefined on non-binary orders", () => {
    const [d] = runDiscovery([
      device([
        { type: "numeric", property: "brightness", access: 7, value_min: 0, value_max: 254 },
      ]),
    ]);
    const order = d.orders.find((o: any) => o.key === "brightness");
    expect(order.valueOn).toBeUndefined();
    expect(order.valueOff).toBeUndefined();
  });
});

// ============================================================
// Availability gating on bridge/info (stale retained topics)
// ============================================================

import { availabilityEnabledFromBridgeInfo, parseBridgeState } from "./z2m-parser.js";

/** `stored` is what Sowel already holds, as after a plugin restart. */
function makeParser(stored: Record<string, string> = {}, onlineBeforeOutage?: Set<string>) {
  const handlers = new Map<string, (topic: string, payload: Buffer) => void>();
  const statusUpdates: { name: string; status: string }[] = [];
  const statuses = new Map(Object.entries(stored));
  const mqtt = {
    subscribe: (pattern: string, handler: (topic: string, payload: Buffer) => void) => {
      handlers.set(pattern, handler);
    },
    publish: () => true,
    isConnected: () => true,
  };
  const deviceManager = {
    upsertFromDiscovery: () => {},
    updateDeviceData: () => {},
    updateDeviceStatus: (_id: string, name: string, status: string) => {
      statusUpdates.push({ name, status });
      statuses.set(name, status);
    },
    getAll: () => [
      ...[...statuses].map(([sourceDeviceId, status]) => ({
        integrationId: "zigbee2mqtt",
        sourceDeviceId,
        status,
      })),
      // Same name on another integration: never ours to restore.
      { integrationId: "other", sourceDeviceId: "lamp", status: "online" },
    ],
    removeStaleDevices: () => {},
    logSummary: () => {},
  };
  const logger = { child: () => logger, info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;
  const parser = new Zigbee2MqttParser({
    integrationId: "zigbee2mqtt",
    baseTopic: "z2m",
    devicePrefix: "",
    mqttConnector: mqtt as any,
    deviceManager: deviceManager as any,
    registry: { report: () => {} } as any,
    logger,
    onlineBeforeOutage,
  });
  parser.start();
  // Bridge topics are subscribed under their exact name, devices under a wildcard.
  const send = (topic: string, payload: unknown) =>
    (handlers.get(topic) ??
      handlers.get(topic.split("/").length === 2 ? "z2m/+" : "z2m/+/availability")!)(
      topic,
      Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload)),
    );
  return { send, statusUpdates };
}

/** Minimal bridge/devices entry — one relay, enough to be discovered. */
const relayDevice = (friendlyName: string) => ({
  friendly_name: friendlyName,
  ieee_address: `0x${friendlyName}`,
  type: "Router",
  supported: true,
  definition: {
    model: "WHD02",
    vendor: "Tuya",
    exposes: [{ type: "binary", property: "state", access: 7, value_on: "ON", value_off: "OFF" }],
  },
});

describe("availability gating on bridge/info", () => {
  const info = (availability: unknown) => ({ version: "2.4.0", config: { availability } });

  it("honors availability when the feature is enabled", () => {
    const { send, statusUpdates } = makeParser();
    send("z2m/bridge/info", info({ enabled: true }));
    send("z2m/relay/availability", { state: "offline" });
    expect(statusUpdates).toEqual([{ name: "relay", status: "offline" }]);
  });

  it("ignores stale retained availability when the feature is disabled", () => {
    const { send, statusUpdates } = makeParser();
    send("z2m/bridge/info", info({ enabled: false }));
    send("z2m/relay/availability", { state: "offline" });
    expect(statusUpdates).toEqual([]);
  });

  it("queues availability seen before bridge/info, replays if enabled", () => {
    const { send, statusUpdates } = makeParser();
    send("z2m/relay/availability", { state: "offline" });
    expect(statusUpdates).toEqual([]);
    send("z2m/bridge/info", info({ enabled: true }));
    expect(statusUpdates).toEqual([{ name: "relay", status: "offline" }]);
  });

  it("queues availability seen before bridge/info, drops if disabled", () => {
    const { send, statusUpdates } = makeParser();
    send("z2m/relay/availability", { state: "offline" });
    send("z2m/bridge/info", info({ enabled: false }));
    expect(statusUpdates).toEqual([]);
  });

  it("follows a live enable of the feature", () => {
    const { send, statusUpdates } = makeParser();
    send("z2m/bridge/info", info({ enabled: false }));
    send("z2m/relay/availability", { state: "offline" });
    send("z2m/bridge/info", info({ enabled: true }));
    send("z2m/relay/availability", { state: "online" });
    expect(statusUpdates).toEqual([{ name: "relay", status: "online" }]);
  });
});

// ============================================================
// A dead Z2M instance (bridge/state / MQTT last will)
// ============================================================

describe("bridge/state", () => {
  const devices = [relayDevice("relay"), relayDevice("lamp")];

  it("marks every device of the network offline when the bridge dies", () => {
    const { send, statusUpdates } = makeParser();
    send("z2m/bridge/state", { state: "online" });
    send("z2m/bridge/devices", devices);
    statusUpdates.length = 0;

    send("z2m/bridge/state", { state: "offline" });

    expect(statusUpdates).toEqual([
      { name: "relay", status: "offline" },
      { name: "lamp", status: "offline" },
    ]);
  });

  // A broker restart delivers Z2M's last will while Z2M keeps running: it then
  // publishes bridge/state again and no device state (sowel#1452).
  it("puts back the devices that were online, and only those", () => {
    const { send, statusUpdates } = makeParser({ relay: "online", lamp: "offline" });
    send("z2m/bridge/devices", devices);
    send("z2m/bridge/state", { state: "offline" });
    statusUpdates.length = 0;

    send("z2m/bridge/state", { state: "online" });

    expect(statusUpdates).toEqual([{ name: "relay", status: "online" }]);
  });

  it("restores once: a device that died between two outages stays offline", () => {
    const { send, statusUpdates } = makeParser({ relay: "online" });
    send("z2m/bridge/info", { config: { availability: { enabled: true } } });
    send("z2m/bridge/devices", devices);
    send("z2m/bridge/state", { state: "offline" });
    send("z2m/bridge/state", { state: "online" });
    send("z2m/relay/availability", { state: "offline" });
    send("z2m/bridge/state", { state: "offline" });
    statusUpdates.length = 0;

    send("z2m/bridge/state", { state: "online" });

    expect(statusUpdates).toEqual([]);
  });

  it("keeps what to restore when bridge/devices is read again during the outage", () => {
    const { send, statusUpdates } = makeParser({ relay: "online" });
    send("z2m/bridge/devices", devices);
    send("z2m/bridge/state", { state: "offline" });
    send("z2m/bridge/devices", devices);
    statusUpdates.length = 0;

    send("z2m/bridge/state", { state: "online" });

    expect(statusUpdates).toEqual([{ name: "relay", status: "online" }]);
  });

  it("does not restore a device that left the network during the outage", () => {
    const { send, statusUpdates } = makeParser({ relay: "online", lamp: "online" });
    send("z2m/bridge/devices", devices);
    send("z2m/bridge/state", { state: "offline" });
    send("z2m/bridge/devices", [relayDevice("lamp")]);
    statusUpdates.length = 0;

    send("z2m/bridge/state", { state: "online" });

    expect(statusUpdates).toEqual([{ name: "lamp", status: "online" }]);
  });

  it("does not take a value the broker retained for a sign of life", () => {
    const { send, statusUpdates } = makeParser({ relay: "offline", lamp: "offline" });
    send("z2m/bridge/devices", devices);
    send("z2m/bridge/state", { state: "offline" });
    statusUpdates.length = 0;

    send("z2m/relay", { state: "ON" });
    expect(statusUpdates.at(-1)).toEqual({ name: "relay", status: "offline" });

    send("z2m/bridge/state", { state: "online" });
    statusUpdates.length = 0;
    send("z2m/relay", { state: "ON" });
    expect(statusUpdates).toEqual([]);
  });

  it("lets availability read during the outage decide what to restore", () => {
    // Sowel restarted while the bridge is down: it holds everything offline.
    const { send, statusUpdates } = makeParser({ relay: "offline", lamp: "online" });
    send("z2m/bridge/state", { state: "offline" });
    send("z2m/bridge/info", { config: { availability: { enabled: true } } });
    send("z2m/bridge/devices", devices);
    send("z2m/relay/availability", { state: "online" });
    send("z2m/lamp/availability", { state: "offline" });

    // Nothing is reachable through a bridge that is down.
    expect(statusUpdates.filter((u) => u.status === "online")).toEqual([]);
    statusUpdates.length = 0;

    send("z2m/bridge/state", { state: "online" });

    expect(statusUpdates).toEqual([{ name: "relay", status: "online" }]);
  });

  it("restores after a plugin restart during the outage, whatever comes first", () => {
    const kept = new Set<string>();
    const before = makeParser({ relay: "online", lamp: "online" }, kept);
    before.send("z2m/bridge/devices", devices);
    before.send("z2m/bridge/state", { state: "offline" });

    // Restarted while the bridge is still down: every device reads offline.
    const during = makeParser({ relay: "offline", lamp: "offline" }, kept);
    during.send("z2m/bridge/state", { state: "offline" });
    during.send("z2m/bridge/devices", devices);

    // Restarted again, and the bridge came back meanwhile.
    const after = makeParser({ relay: "offline", lamp: "offline" }, kept);
    after.send("z2m/bridge/state", { state: "online" });
    after.send("z2m/bridge/info", { config: { availability: { enabled: true } } });
    after.send("z2m/lamp/availability", { state: "offline" });
    after.statusUpdates.length = 0;
    after.send("z2m/bridge/devices", devices);

    expect(after.statusUpdates).toEqual([{ name: "relay", status: "online" }]);
    expect(kept.size).toBe(0);
  });

  it("keeps an availability offline read before the device list", () => {
    const { send, statusUpdates } = makeParser({ relay: "online" });
    send("z2m/bridge/state", { state: "offline" });
    send("z2m/bridge/info", { config: { availability: { enabled: true } } });
    send("z2m/relay/availability", { state: "offline" });
    send("z2m/bridge/devices", devices);
    statusUpdates.length = 0;

    send("z2m/bridge/state", { state: "online" });

    expect(statusUpdates).toEqual([]);
  });

  it("applies a meter's availability to both of its channels, bridge up or down", () => {
    const { send, statusUpdates } = makeParser({
      "meter - ch A": "online",
      "meter - ch B": "online",
    });
    const meter = {
      ...relayDevice("meter"),
      definition: { model: "PJ-1203A", vendor: "Tuya", exposes: [] },
    };
    const both = (status: string) => [
      { name: "meter - ch A", status },
      { name: "meter - ch B", status },
    ];
    send("z2m/bridge/info", { config: { availability: { enabled: true } } });
    send("z2m/bridge/devices", [meter]);
    send("z2m/meter/availability", { state: "online" });
    expect(statusUpdates).toEqual(both("online"));

    send("z2m/bridge/state", { state: "offline" });
    send("z2m/meter/availability", { state: "offline" });
    statusUpdates.length = 0;
    send("z2m/bridge/state", { state: "online" });
    expect(statusUpdates).toEqual([]);

    send("z2m/bridge/state", { state: "offline" });
    send("z2m/meter/availability", { state: "online" });
    statusUpdates.length = 0;
    send("z2m/bridge/state", { state: "online" });
    expect(statusUpdates).toEqual(both("online"));
  });

  it("applies a bridge already down to devices discovered afterwards", () => {
    // Both topics are retained, so bridge/state can land first on resubscribe.
    const { send, statusUpdates } = makeParser();
    send("z2m/bridge/state", { state: "offline" });
    expect(statusUpdates).toEqual([]);

    send("z2m/bridge/devices", devices);

    expect(statusUpdates).toEqual([
      { name: "relay", status: "offline" },
      { name: "lamp", status: "offline" },
    ]);
  });

  it("is independent of the availability feature being disabled", () => {
    // The case that has no other offline signal at all.
    const { send, statusUpdates } = makeParser();
    send("z2m/bridge/info", { version: "2.4.0", config: { availability: { enabled: false } } });
    send("z2m/bridge/devices", devices);
    send("z2m/relay/availability", { state: "offline" });
    expect(statusUpdates).toEqual([]);

    send("z2m/bridge/state", { state: "offline" });

    expect(statusUpdates).toEqual([
      { name: "relay", status: "offline" },
      { name: "lamp", status: "offline" },
    ]);
  });

  it("ignores repeated states so a retained redelivery is not a status storm", () => {
    const { send, statusUpdates } = makeParser();
    send("z2m/bridge/devices", devices);
    send("z2m/bridge/state", { state: "offline" });
    statusUpdates.length = 0;

    send("z2m/bridge/state", { state: "offline" });

    expect(statusUpdates).toEqual([]);
  });
});

describe("parseBridgeState", () => {
  it("reads the Z2M 2.x object shape", () => {
    expect(parseBridgeState('{"state":"offline"}')).toBe("offline");
    expect(parseBridgeState('{"state":"online"}')).toBe("online");
  });

  it("reads the legacy 1.x bare string", () => {
    expect(parseBridgeState("offline")).toBe("offline");
    expect(parseBridgeState(" online ")).toBe("online");
    expect(parseBridgeState('"offline"')).toBe("offline");
  });

  it("ignores anything it does not recognise", () => {
    expect(parseBridgeState("")).toBeNull();
    expect(parseBridgeState("{}")).toBeNull();
    expect(parseBridgeState('{"state":"weird"}')).toBeNull();
  });
});

describe("availabilityEnabledFromBridgeInfo", () => {
  it("reads Z2M 2.x shape", () => {
    expect(availabilityEnabledFromBridgeInfo({ config: { availability: { enabled: false, active: {} } } })).toBe(false);
    expect(availabilityEnabledFromBridgeInfo({ config: { availability: { enabled: true } } })).toBe(true);
  });

  it("reads legacy 1.x shapes", () => {
    expect(availabilityEnabledFromBridgeInfo({ config: { availability: true } })).toBe(true);
    expect(availabilityEnabledFromBridgeInfo({ config: { availability: false } })).toBe(false);
    expect(availabilityEnabledFromBridgeInfo({ config: { availability: { active: { timeout: 10 } } } })).toBe(true);
  });

  it("treats absent config as disabled", () => {
    expect(availabilityEnabledFromBridgeInfo({ config: {} })).toBe(false);
    expect(availabilityEnabledFromBridgeInfo({})).toBe(false);
    expect(availabilityEnabledFromBridgeInfo(null)).toBe(false);
  });
});

describe("mapPowerSource", () => {
  it("maps the values Zigbee2MQTT actually publishes", () => {
    expect(mapPowerSource("Battery")).toBe("battery");
    expect(mapPowerSource("Mains (single phase)")).toBe("mains");
    expect(mapPowerSource("Mains (3 phase)")).toBe("mains");
    expect(mapPowerSource("DC Source")).toBe("dc");
  });

  it("reads the emergency-mains variants as mains — they are not battery-run", () => {
    expect(mapPowerSource("Emergency mains and transfer switch")).toBe("mains");
    expect(mapPowerSource("Emergency mains constantly powered")).toBe("mains");
  });

  it("stays unknown when absent or unrecognised, so Sowel keeps its own heuristic", () => {
    expect(mapPowerSource(undefined)).toBe("unknown");
    expect(mapPowerSource("")).toBe("unknown");
    expect(mapPowerSource("Unknown")).toBe("unknown");
  });
});

describe("battery_low", () => {
  it("is NOT categorised battery — it is a boolean, that category means a percentage", () => {
    // v2.5.0 mapped it to "battery" for spec 143. Core then logs
    // "Declared data type contradicts category contract" on every discovery
    // (battery expects number, this is boolean), and its device list picks the
    // first category === "battery" row, so a ZP01 showed the flag instead of a
    // level. The monitor matches by key, so "generic" loses nothing.
    expect(inferCategory("battery_low", new Set(["battery_low", "occupancy"]))).toBe("generic");
  });

  it("still leaves a real battery percentage on the battery category", () => {
    expect(inferCategory("battery", new Set(["battery", "battery_low"]))).toBe("battery");
  });
});

// ============================================================
// Categories the core acts on (sowel#931)
// ============================================================

describe("discovery declares the categories the core acts on (sowel#931)", () => {
  it("a leak sensor's water_leak is category water_leak, so its alarm can fire", () => {
    const [device] = runDiscovery([
      {
        friendly_name: "fuite",
        ieee_address: "0xfuite",
        type: "EndDevice",
        supported: true,
        definition: {
          model: "SJCGQ11LM",
          vendor: "Aqara",
          exposes: [
            { type: "binary", property: "water_leak", access: 1, value_on: true, value_off: false },
            { type: "numeric", property: "battery", access: 1, unit: "%" },
          ],
        },
      },
    ]);

    const leak = device.data.find((d: { key: string }) => d.key === "water_leak");
    expect(leak).toMatchObject({ type: "boolean", category: "water_leak" });
  });

  it("a smoke detector's smoke is category smoke", () => {
    const [device] = runDiscovery([
      {
        friendly_name: "fumee",
        ieee_address: "0xfumee",
        type: "EndDevice",
        supported: true,
        definition: {
          model: "JTYJ-GD-01LM/BW",
          vendor: "Xiaomi",
          exposes: [{ type: "binary", property: "smoke", access: 1, value_on: true, value_off: false }],
        },
      },
    ]);

    expect(device.data.find((d: { key: string }) => d.key === "smoke")).toMatchObject({
      type: "boolean",
      category: "smoke",
    });
  });

  it("a valve's flow is category water_flow (sowel spec 271)", () => {
    const [device] = runDiscovery([
      {
        friendly_name: "arrosage",
        ieee_address: "0xarrosage",
        type: "EndDevice",
        supported: true,
        definition: {
          model: "SWV",
          vendor: "SONOFF",
          exposes: [
            {
              type: "switch",
              features: [
                { type: "binary", property: "state", access: 7, value_on: "ON", value_off: "OFF" },
              ],
            },
            { type: "numeric", property: "flow", access: 5, unit: "m³/h" },
          ],
        },
      },
    ]);

    expect(device.data).toMatchObject([
      { key: "state", category: "on_off_state" },
      { key: "flow", type: "number", category: "water_flow", unit: "m³/h" },
    ]);
  });

  it("a white-spectrum bulb keeps colour temperature apart from brightness", () => {
    const [device] = runDiscovery([
      {
        friendly_name: "ampoule",
        ieee_address: "0xampoule",
        type: "Router",
        supported: true,
        definition: {
          model: "LED1545G12",
          vendor: "IKEA",
          exposes: [
            {
              type: "light",
              features: [
                { type: "binary", property: "state", access: 7, value_on: "ON", value_off: "OFF" },
                { type: "numeric", property: "brightness", access: 7, value_min: 0, value_max: 254 },
                { type: "numeric", property: "color_temp", access: 7, value_min: 250, value_max: 454 },
              ],
            },
          ],
        },
      },
    ]);

    const category = (key: string) =>
      device.data.find((d: { key: string }) => d.key === key)?.category;
    expect(category("brightness")).toBe("light_brightness");
    expect(category("color_temp")).toBe("light_color_temp");
    expect(category("state")).toBe("on_off_state");
  });
});

// ============================================================
// Wire literals on the reading side (#14)
// ============================================================

describe("data declarations carry value_on/value_off", () => {
  const childLockExpose = {
    type: "lock",
    features: [
      {
        type: "binary",
        property: "child_lock",
        access: 7,
        value_on: "LOCK",
        value_off: "UNLOCK",
      },
    ],
  };

  it("forwards the pair so core can resolve LOCK/UNLOCK", () => {
    // The plug reports child_lock: "UNLOCK" on a boolean-typed key. Without the
    // pair, core cannot guess the polarity, flags it and stores the raw string.
    const [device] = runDiscovery([
      {
        friendly_name: "prise",
        ieee_address: "0xprise",
        type: "Router",
        supported: true,
        definition: { model: "TS011F", vendor: "Tuya", exposes: [childLockExpose] },
      },
    ]);

    const lock = device.data.find((d: { key: string }) => d.key === "child_lock");
    expect(lock.type).toBe("boolean");
    expect(lock.valueOn).toBe("LOCK");
    expect(lock.valueOff).toBe("UNLOCK");
  });

  it.each(["state", "state_left"])("declares a door lock's %s as a lock, never as a relay", (property) => {
    const [device] = runDiscovery([
      {
        friendly_name: "serrure",
        ieee_address: "0xserrure",
        type: "EndDevice",
        supported: true,
        definition: {
          model: "YRD226HA2619",
          vendor: "Yale",
          exposes: [
            {
              type: "lock",
              features: [
                { type: "binary", property, access: 7, value_on: "LOCK", value_off: "UNLOCK" },
              ],
            },
          ],
        },
      },
    ]);

    const state = device.data.find((d: { key: string }) => d.key === property);
    const order = device.orders.find((o: { key: string }) => o.key === property);
    expect(state.category).toBe("lock_state");
    expect(state.valueOn).toBe("LOCK");
    expect(order.category).toBeUndefined();
  });

  it("leaves a binary expose without declared literals untouched", () => {
    const [device] = runDiscovery([
      {
        friendly_name: "relais",
        ieee_address: "0xrelais",
        type: "Router",
        supported: true,
        definition: {
          model: "WHD02",
          vendor: "Tuya",
          exposes: [{ type: "binary", property: "state", access: 7 }],
        },
      },
    ]);

    const state = device.data.find((d: { key: string }) => d.key === "state");
    expect(state.valueOn).toBeUndefined();
    expect(state.valueOff).toBeUndefined();
  });

  it("declares the same pair on the data and on the order", () => {
    // The two sides must not drift: one dispatches, the other ingests.
    const [device] = runDiscovery([
      {
        friendly_name: "prise",
        ieee_address: "0xprise",
        type: "Router",
        supported: true,
        definition: { model: "TS011F", vendor: "Tuya", exposes: [childLockExpose] },
      },
    ]);

    const data = device.data.find((d: { key: string }) => d.key === "child_lock");
    const order = device.orders.find((o: { key: string }) => o.key === "child_lock");
    expect(data.valueOn).toBe(order.valueOn);
    expect(data.valueOff).toBe(order.valueOff);
  });
});


// ============================================================
// Cumulative energy counters (issue #17)
// ============================================================

/** Harness exposing both discovery and device-state, plus captured updates. */
function makeEnergyParser(z2mDevices: unknown[]) {
  const handlers = new Map<string, (topic: string, payload: Buffer) => void>();
  const discovered: any[] = [];
  const updates: { sid: string; payload: Record<string, unknown> }[] = [];
  const mqtt = {
    subscribe: (pattern: string, handler: (topic: string, payload: Buffer) => void) => {
      handlers.set(pattern, handler);
    },
    publish: () => true,
    isConnected: () => true,
  };
  const deviceManager = {
    upsertFromDiscovery: (_id: string, _src: string, d: unknown) => discovered.push(d),
    updateDeviceData: (_id: string, sid: string, payload: Record<string, unknown>) =>
      updates.push({ sid, payload }),
    updateDeviceStatus: () => {},
    removeStaleDevices: () => {},
    logSummary: () => {},
  };
  const logger = { child: () => logger, info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;
  const parser = new Zigbee2MqttParser({
    integrationId: "zigbee2mqtt",
    baseTopic: "z2m",
    devicePrefix: "",
    mqttConnector: mqtt as any,
    deviceManager: deviceManager as any,
    registry: { report: () => {} } as any,
    logger,
  });
  parser.start();
  handlers.get("z2m/bridge/devices")!("z2m/bridge/devices", Buffer.from(JSON.stringify(z2mDevices)));
  const state = (name: string, payload: unknown) =>
    handlers.get("z2m/+")!(`z2m/${name}`, Buffer.from(JSON.stringify(payload)));
  return { discovered, updates, state };
}

/** A metering plug as Z2M exposes one: cumulative `energy` in kWh. */
const meteringPlug = {
  friendly_name: "SONOFF_PLUG_00",
  ieee_address: "0xa4c1",
  type: "Router",
  supported: true,
  definition: {
    model: "S60ZBTPF",
    vendor: "SONOFF",
    exposes: [
      { type: "binary", property: "state", access: 7, value_on: "ON", value_off: "OFF" },
      { type: "numeric", property: "power", access: 1, unit: "W" },
      { type: "numeric", property: "energy", access: 1, unit: "kWh" },
    ],
  },
};

describe("cumulative energy counters (issue #17)", () => {
  it("declares energy as a Wh delta and keeps the raw counter apart (AC5)", () => {
    const { discovered } = makeEnergyParser([meteringPlug]);
    const data = discovered[0].data as { key: string; category: string; unit?: string }[];

    const energy = data.find((d) => d.key === "energy")!;
    expect(energy.category).toBe("energy");
    expect(energy.unit).toBe("Wh");

    // The cumul is preserved, but NOT as category "energy" — otherwise it
    // would be summed into every energy aggregation.
    const total = data.find((d) => d.key === "energy_total")!;
    expect(total.category).toBe("generic");
    expect(total.unit).toBe("kWh");
  });

  it("converts the counter into a per-report Wh delta (AC1, AC2)", () => {
    const { updates, state } = makeEnergyParser([meteringPlug]);

    state("SONOFF_PLUG_00", { state: "ON", power: 23, energy: 0.02 });
    expect(updates[0].payload.energy).toBe(0);          // anchor, no credit
    expect(updates[0].payload.energy_total).toBe(0.02);

    state("SONOFF_PLUG_00", { state: "ON", power: 23, energy: 0.03 });
    expect(updates[1].payload.energy).toBe(10);         // 0.01 kWh = 10 Wh
    expect(updates[1].payload.energy_total).toBe(0.03);

    // Regression: a re-report of an unchanged counter used to add the whole
    // counter again. It must now add nothing.
    state("SONOFF_PLUG_00", { state: "ON", power: 23, energy: 0.03 });
    expect(updates[2].payload.energy).toBe(0);
  });

  it("does not touch a PJ-1203A — it is dispatched before this path (AC6)", () => {
    const pj = {
      friendly_name: "pince",
      ieee_address: "0xpj",
      type: "Router",
      supported: true,
      definition: { model: "PJ-1203A", vendor: "Tuya", exposes: [] },
    };
    const { updates, state } = makeEnergyParser([pj]);
    state("pince", { energy_a: 12.5, energy_produced_a: 0, power_a: 100 });

    // The bespoke handler owns this device: it emits per-channel deltas under
    // energy_forward/energy_reverse. A second conversion here would double it.
    expect(updates.every((u) => !("energy_total" in u.payload))).toBe(true);
    expect(updates.some((u) => u.sid !== "pince")).toBe(true);
  });

  it("leaves non-metering devices untouched", () => {
    const { updates, state } = makeEnergyParser([relayDevice("relay")]);
    state("relay", { state: "ON" });
    expect(updates[0].payload).toEqual({ state: "ON" });
    expect(updates[0].payload).not.toHaveProperty("energy_total");
  });
});
