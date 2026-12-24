import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPlugin } from "./index.js";

/** A network taken off the list, and put back: its devices stay the same ones. */

class Client extends EventEmitter {
  connected = true;
  sent: string[] = [];
  subscribe(_topic: string, cb: (err: Error | null) => void) { cb(null); }
  publish(topic: string, _payload: unknown, ...rest: unknown[]) {
    this.sent.push(topic);
    (rest.at(-1) as ((err: null) => void) | undefined)?.(null);
  }
  async endAsync() { this.connected = false; }
}
let client: Client;
vi.mock("mqtt", () => ({
  default: {
    connect: () => {
      client = new Client();
      queueMicrotask(() => client.emit("connect"));
      return client;
    },
  },
}));

const settings = new Map<string, string>();
/** Devices as Sowel keeps them: the same row as long as the source id is the same. */
let devices: Map<string, { id: number; status: string }>;
let nextId: number;

function house() {
  const logger = { child: () => logger, info() {}, warn() {}, error: vi.fn(), debug() {} };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const plugin: any = createPlugin({
    logger,
    eventBus: { emit() {} },
    settingsManager: { get: (k: string) => settings.get(k), set: (k: string, v: string) => void settings.set(k, v) },
    deviceManager: {
      getAll: () =>
        [...devices].map(([sourceDeviceId, d]) => ({ ...d, sourceDeviceId, integrationId: "zigbee2mqtt" })),
      getDeviceDataValue: () => undefined,
      upsertFromDiscovery: (_i: string, _s: string, d: { friendlyName: string }) => {
        if (!devices.has(d.friendlyName)) devices.set(d.friendlyName, { id: nextId++, status: "unknown" });
      },
      updateDeviceData() {},
      updateDeviceStatus: (_i: string, id: string, status: string) => {
        const device = devices.get(id);
        if (device) device.status = status;
      },
      removeStaleDevices: (_i: string, active: Set<string>) => {
        if (active.size === 0) return;
        for (const id of devices.keys()) if (!active.has(id)) devices.delete(id);
      },
      logSummary() {},
    },
    pluginDir: "/tmp/plugin",
  } as never);
  /** Start on this list, and let each network tell its devices. */
  const serve = async (list: string, networks: Record<string, string[]>) => {
    await plugin.stop();
    settings.set("integration.zigbee2mqtt.base_topic", list);
    await plugin.start();
    for (const [topic, names] of Object.entries(networks)) {
      const told = names.map((friendly_name) => ({
        friendly_name,
        ieee_address: `0x${friendly_name}`,
        type: "Router",
        supported: true,
        disabled: false,
        definition: { model: "M", vendor: "V", description: "", exposes: [] },
      }));
      client.emit("message", `${topic}/bridge/devices`, Buffer.from(JSON.stringify(told)));
    }
    expect(logger.error).not.toHaveBeenCalled();
  };
  return { plugin, serve };
}

describe("a Zigbee network set aside", () => {
  beforeEach(() => {
    settings.clear();
    settings.set("integration.zigbee2mqtt.mqtt_url", "mqtt://broker:1883");
    devices = new Map();
    nextId = 1;
  });
  const ids = () => Object.fromEntries([...devices].map(([name, d]) => [name, d.id]));

  it("keeps the devices of the second one, offline, and finds them back", async () => {
    const { serve } = house();
    await serve("a, b", { a: ["lampe"], b: ["volet"] });
    const before = ids();
    expect(before).toEqual({ lampe: 1, "b/volet": 2 });
    devices.get("b/volet")!.status = "online";

    await serve("a", { a: ["lampe"] });
    expect(ids()).toEqual(before);
    expect(devices.get("b/volet")!.status).toBe("offline");

    // Sowel itself restarted in between.
    const again = house();
    await again.serve("a", { a: ["lampe"] });
    expect(ids()).toEqual(before);
    await again.serve("a, b", { a: ["lampe"], b: ["volet"] });
    expect(ids()).toEqual(before);
  });

  it("does the same with the first one, whose devices carry no prefix", async () => {
    const { serve } = house();
    await serve("a, b", { a: ["lampe"], b: ["volet"] });
    const before = ids();
    await serve("b", { b: ["volet"] });
    expect(ids()).toEqual(before);
    await serve("b, a", { a: ["lampe"], b: ["volet"] });
    expect(ids()).toEqual(before);
  });

  it("still removes what a network it serves no longer has", async () => {
    const { serve } = house();
    await serve("a, b", { a: ["lampe", "prise"], b: ["volet"] });
    await serve("a", { a: ["lampe"] });
    expect(Object.keys(ids())).toEqual(["lampe", "b/volet"]);
  });

  it("sends no order of its devices to another network", async () => {
    const { plugin, serve } = house();
    await serve("a, b", { a: ["lampe"], b: ["lampe"] });
    await serve("b", { b: ["lampe"] });
    client.sent = [];
    const order = (sourceDeviceId: string) =>
      plugin.executeOrder({ id: "1", integrationId: "zigbee2mqtt", sourceDeviceId, name: "" }, "state", "ON");
    await expect(order("lampe")).rejects.toThrow('"a" is no longer used');
    expect(client.sent).toEqual([]);
    await order("b/lampe");
    expect(client.sent).toContain("b/lampe/set");
  });
});
