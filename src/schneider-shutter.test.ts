import { describe, expect, it } from "vitest";
import { Zigbee2MqttParser } from "./z2m-parser.js";

const logger: any = { child: () => logger, info() {}, warn() {}, error() {}, debug() {} };

/** A network with one shutter module, its options, and what the plugin publishes. */
function network({ model = "S520567", config }: { model?: string; config?: unknown } = {}) {
  const handlers = new Map<string, (topic: string, payload: Buffer) => void>();
  const sent: unknown[] = [];
  const parser = new Zigbee2MqttParser({
    integrationId: "zigbee2mqtt",
    baseTopic: "z2m",
    devicePrefix: "",
    mqttConnector: {
      subscribe: (p: string, h: (topic: string, payload: Buffer) => void) => handlers.set(p, h),
      publish: (topic: string, payload: string) => {
        if (topic === "z2m/shutter/set") sent.push(JSON.parse(payload));
        return true;
      },
      isConnected: () => true,
    } as any,
    deviceManager: {
      upsertFromDiscovery() {},
      updateDeviceData() {},
      updateDeviceStatus() {},
      logSummary() {},
    } as any,
    registry: { report() {} } as any,
    logger,
  });
  parser.start();
  const receive = (topic: string, body: unknown) =>
    handlers.get(topic)!(topic, Buffer.from(JSON.stringify(body)));
  receive("z2m/bridge/devices", [
    {
      ieee_address: "0x1",
      friendly_name: "shutter",
      type: "Router",
      supported: true,
      disabled: false,
      definition: { model, vendor: "", description: "", exposes: [] },
    },
  ]);
  if (config) receive("z2m/bridge/info", { config });
  const order = (payload: Record<string, unknown>) => {
    parser.sendOrder("shutter", payload, true);
    return sent[sent.length - 1];
  };
  return { order };
}

describe("Schneider S520567 (sowel#1567)", () => {
  it("sends a full opening as OPEN", () => {
    const { order } = network({ config: { devices: { "0x1": { friendly_name: "shutter" } } } });
    expect(order({ position: 100 })).toEqual({ state: "OPEN" });
    expect(order({ position: "100" })).toEqual({ state: "OPEN" });
    expect(order({ position: 100, tilt: 50 })).toEqual({ state: "OPEN", tilt: 50 });
  });

  it("sends everything else as it is", () => {
    const { order } = network();
    for (const payload of [{ position: 99 }, { position: 0 }, { state: "CLOSE" }, { tilt: 100 }]) {
      expect(order(payload)).toEqual(payload);
    }
  });

  it("leaves another model alone", () => {
    const { order } = network({ model: "TS130F" });
    expect(order({ position: 100 })).toEqual({ position: 100 });
  });

  it("leaves an inverted module alone, whether the option is its own or everyone's", () => {
    const own = network({ config: { devices: { "0x1": { invert_cover: true } } } });
    expect(own.order({ position: 100 })).toEqual({ position: 100 });
    const all = network({ config: { device_options: { invert_cover: true } } });
    expect(all.order({ position: 100 })).toEqual({ position: 100 });
    const except = network({
      config: { devices: { "0x1": { invert_cover: false } }, device_options: { invert_cover: true } },
    });
    expect(except.order({ position: 100 })).toEqual({ state: "OPEN" });
  });
});
