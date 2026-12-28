import { describe, it, expect, vi } from "vitest";
import { SleepyOrders, MAX_AGE_MS, MAX_SENDS, RESEND_GAP_MS, wakeSettingKeys } from "./sleepy-orders.js";
import { BRIDGE_RESTART_GRACE_MS } from "./battery-refresh.js";
import { Zigbee2MqttParser, inferCategory, inferOrderCategory } from "./z2m-parser.js";
import { createPlugin } from "./index.js";

const logger = { child: () => logger, info: vi.fn(), debug: () => {}, warn: vi.fn(), error: () => {} } as any;

const PIR = { friendly_name: "Tuya_PIR_07", power_source: "Battery", settingKeys: ["sensitivity", "keep_time"] };
const BLIND = { friendly_name: "Blind", power_source: "Battery", settingKeys: [] };
const PLUG = { friendly_name: "Plug", power_source: "Mains (single phase)", settingKeys: ["sensitivity"] };

function make() {
  let now = 1_000_000;
  let connected = true;
  const sent: { name: string; payload: Record<string, unknown> }[] = [];
  const orders = new SleepyOrders(
    (name, payload) => { if (connected) sent.push({ name, payload }); return connected; },
    logger,
    () => now,
  );
  orders.learn([PIR, PLUG, BLIND]);
  return {
    orders,
    sent,
    advance: (ms: number) => { now += ms; },
    setConnected: (c: boolean) => { connected = c; },
  };
}

describe("SleepyOrders (spec 234)", () => {
  it("drops the order once the device reports the value, without sending again", () => {
    const { orders, sent, advance } = make();
    orders.keep("Tuya_PIR_07", "sensitivity", "low");
    advance(RESEND_GAP_MS + 1);
    orders.onState("Tuya_PIR_07", { occupancy: true, sensitivity: "low" });
    expect(sent).toEqual([]);
    expect(orders.pendingValue("Tuya_PIR_07", "sensitivity")).toBeUndefined();
    expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ key: "sensitivity" }), "Order delivered on wake");
  });

  it("sends the order again when the device wakes still reporting the old value", () => {
    const { orders, sent, advance } = make();
    orders.keep("Tuya_PIR_07", "sensitivity", "low");
    advance(RESEND_GAP_MS + 1);
    orders.onState("Tuya_PIR_07", { occupancy: true, sensitivity: "medium" });
    expect(sent).toEqual([{ name: "Tuya_PIR_07", payload: { sensitivity: "low" } }]);
    // Z2M echoes the new value after the set: done.
    orders.onState("Tuya_PIR_07", { sensitivity: "low" });
    expect(orders.pendingValue("Tuya_PIR_07", "sensitivity")).toBeUndefined();
  });

  it("does not send again within the resend gap", () => {
    const { orders, sent, advance } = make();
    orders.keep("Tuya_PIR_07", "sensitivity", "low");
    advance(RESEND_GAP_MS - 1);
    orders.onState("Tuya_PIR_07", { sensitivity: "medium" });
    expect(sent).toEqual([]);
  });

  it("keeps the newest value for the same key", () => {
    const { orders, sent, advance } = make();
    orders.keep("Tuya_PIR_07", "sensitivity", "low");
    orders.keep("Tuya_PIR_07", "sensitivity", "high");
    advance(RESEND_GAP_MS);
    orders.onState("Tuya_PIR_07", { sensitivity: "low" });
    expect(sent).toEqual([{ name: "Tuya_PIR_07", payload: { sensitivity: "high" } }]);
  });

  it("gives up after MAX_SENDS sends", () => {
    const { orders, sent, advance } = make();
    orders.keep("Tuya_PIR_07", "sensitivity", "low");
    for (let i = 0; i < MAX_SENDS + 2; i++) {
      advance(RESEND_GAP_MS);
      orders.onState("Tuya_PIR_07", { sensitivity: "medium" });
    }
    expect(sent).toHaveLength(MAX_SENDS - 1);
    expect(orders.pendingValue("Tuya_PIR_07", "sensitivity")).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ sends: MAX_SENDS }), "Order not delivered, given up");
  });

  it("gives up after MAX_AGE_MS", () => {
    const { orders, sent, advance } = make();
    orders.keep("Tuya_PIR_07", "sensitivity", "low");
    advance(MAX_AGE_MS);
    orders.onState("Tuya_PIR_07", { sensitivity: "medium" });
    expect(sent).toEqual([]);
    expect(orders.pendingValue("Tuya_PIR_07", "sensitivity")).toBeUndefined();
  });

  it("keeps nothing for a mains device", () => {
    const { orders } = make();
    orders.keep("Plug", "state", "ON");
    expect(orders.pendingValue("Plug", "state")).toBeUndefined();
  });

  it("keeps nothing for an actuator order on a battery device", () => {
    const { orders } = make();
    orders.keep("Blind", "state", "STOP");
    orders.keep("Tuya_PIR_07", "state", "ON");
    expect(orders.pendingValue("Blind", "state")).toBeUndefined();
    expect(orders.pendingValue("Tuya_PIR_07", "state")).toBeUndefined();
  });

  it("confirms but does not send during the bridge restart grace", () => {
    const { orders, sent, advance } = make();
    orders.keep("Tuya_PIR_07", "sensitivity", "low");
    advance(RESEND_GAP_MS);
    orders.bridgeRestarted();
    orders.onState("Tuya_PIR_07", { sensitivity: "medium" });
    expect(sent).toEqual([]);
    advance(BRIDGE_RESTART_GRACE_MS);
    orders.onState("Tuya_PIR_07", { sensitivity: "medium" });
    expect(sent).toHaveLength(1);
  });

  it("forgets a device that left bridge/devices", () => {
    const { orders } = make();
    orders.keep("Tuya_PIR_07", "sensitivity", "low");
    orders.learn([PLUG]);
    expect(orders.pendingValue("Tuya_PIR_07", "sensitivity")).toBeUndefined();
  });

  it("keeps the order and its count when the resend cannot be published", () => {
    const { orders, sent, advance, setConnected } = make();
    orders.keep("Tuya_PIR_07", "sensitivity", "low");
    advance(RESEND_GAP_MS);
    setConnected(false);
    orders.onState("Tuya_PIR_07", { sensitivity: "medium" });
    setConnected(true);
    orders.onState("Tuya_PIR_07", { sensitivity: "medium" });
    expect(sent).toHaveLength(1);
    expect(orders.pendingValue("Tuya_PIR_07", "sensitivity")).toBe("low");
  });
});

describe("wakeSettingKeys", () => {
  it("lists a motion sensor's settings only", () => {
    expect(wakeSettingKeys(new Set(["occupancy", "sensitivity", "keep_time", "battery"]))).toEqual(["sensitivity", "keep_time"]);
    expect(wakeSettingKeys(new Set(["position", "state", "sensitivity"]))).toEqual([]);
  });
});

describe("motion sensitivity categories (spec 234)", () => {
  const pirProps = new Set(["occupancy", "battery", "sensitivity", "keep_time"]);

  it("tags a PIR's enum sensitivity", () => {
    expect(inferCategory("sensitivity", pirProps, undefined, "enum")).toBe("motion_sensitivity");
    expect(inferOrderCategory("sensitivity", pirProps, undefined, "enum")).toBe("set_motion_sensitivity");
  });

  it("leaves sensitivity alone on a device without occupancy", () => {
    const vibration = new Set(["vibration", "sensitivity"]);
    expect(inferCategory("sensitivity", vibration, undefined, "enum")).toBe("generic");
    expect(inferOrderCategory("sensitivity", vibration, undefined, "enum")).toBeUndefined();
  });
});

describe("executeOrder on a battery device (spec 234)", () => {
  function makePlugin() {
    const handlers = new Map<string, (topic: string, payload: Buffer) => void>();
    const published: { topic: string; payload: string }[] = [];
    const mqtt = {
      subscribe: (pattern: string, handler: (topic: string, payload: Buffer) => void) => { handlers.set(pattern, handler); },
      publish: (topic: string, payload: string) => { published.push({ topic, payload }); return true; },
      isConnected: () => true,
    };
    const parser = new Zigbee2MqttParser({
      integrationId: "zigbee2mqtt",
      baseTopic: "z2m",
      devicePrefix: "",
      mqttConnector: mqtt as any,
      deviceManager: { upsertFromDiscovery() {}, updateDeviceData() {}, updateDeviceStatus() {}, removeStaleDevices() {}, logSummary() {} } as any,
      registry: { report: () => {} } as any,
      logger,
      batteryRefreshHours: 0,
    });
    parser.start();
    handlers.get("z2m/bridge/devices")!("z2m/bridge/devices", Buffer.from(JSON.stringify([
      { ...PIR, ieee_address: "0x1", type: "EndDevice", supported: true, disabled: false, definition: { model: "IH012-RT01", vendor: "Tuya", description: "", exposes: [
        { type: "binary", property: "occupancy", access: 1 },
        { type: "enum", property: "sensitivity", access: 7, values: ["low", "medium", "high"] },
      ] } },
    ])));
    const plugin: any = createPlugin({
      logger, eventBus: { emit() {} }, settingsManager: { get: () => undefined }, deviceManager: {}, pluginDir: "/tmp/plugin",
    } as any);
    plugin.mqttConnector = mqtt;
    plugin.topics = [{ baseTopic: "z2m", devicePrefix: "" }];
    plugin.parsers.set("z2m", parser);
    const state = (payload: unknown) => handlers.get("z2m/+")!("z2m/Tuya_PIR_07", Buffer.from(JSON.stringify(payload)));
    return { plugin, published, state };
  }

  it("publishes a scalar order at once and again when the device wakes", async () => {
    vi.useFakeTimers();
    try {
      const { plugin, published, state } = makePlugin();
      await plugin.executeOrder({ sourceDeviceId: "Tuya_PIR_07" }, "sensitivity", "low");
      expect(published.map((p) => p.payload)).toEqual([JSON.stringify({ sensitivity: "low" })]);
      vi.advanceTimersByTime(RESEND_GAP_MS);
      state({ occupancy: true, sensitivity: "medium" });
      expect(published.map((p) => p.payload)).toEqual([
        JSON.stringify({ sensitivity: "low" }),
        JSON.stringify({ sensitivity: "low" }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("publishes a timed order once, without keeping it", async () => {
    vi.useFakeTimers();
    try {
      const { plugin, published, state } = makePlugin();
      await plugin.executeOrder({ sourceDeviceId: "Tuya_PIR_07" }, "sensitivity", { sensitivity: "low", on_time: 600 });
      vi.advanceTimersByTime(RESEND_GAP_MS);
      state({ sensitivity: "medium" });
      expect(published.map((p) => p.payload)).toEqual([JSON.stringify({ sensitivity: "low", on_time: 600 })]);
    } finally {
      vi.useRealTimers();
    }
  });
});
