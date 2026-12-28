import { describe, expect, it } from "vitest";
import { createPlugin } from "./index.js";

/** The payload `executeOrder` publishes on the device's `/set` topic. */
async function publishedFor(orderKey: string, value: unknown): Promise<unknown> {
  const published: { topic: string; payload: string }[] = [];
  const logger: any = { child: () => logger, info() {}, warn() {}, error() {}, debug() {} };
  const plugin: any = createPlugin({
    logger, eventBus: { emit() {} }, settingsManager: { get: () => undefined }, deviceManager: {}, pluginDir: "/tmp/plugin",
  } as any);
  plugin.mqttConnector = {
    isConnected: () => true,
    publish: (topic: string, payload: string) => { published.push({ topic, payload }); return true; },
  };
  plugin.topics = [{ baseTopic: "z2m", devicePrefix: "" }];
  await plugin.executeOrder({ sourceDeviceId: "relay" }, orderKey, value);
  expect(published.map((p) => p.topic)).toEqual(["z2m/relay/set"]);
  return JSON.parse(published[0].payload);
}

describe("executeOrder payload (issue #28)", () => {
  it.each([
    ["state", { state: "ON", on_time: 600 }],
    ["state", { state: "ON", on_time: 600, off_wait_time: 10 }],
    ["state_l1", { state_l1: "ON", on_time: 600 }],
  ])("publishes a timed order on %s unchanged", async (key, value) => {
    expect(await publishedFor(key, value)).toEqual(value);
  });

  it.each([
    ["color", { x: 0.3, y: 0.4 }],
    ["state", { child_lock: "LOCK" }],
    ["state", { state: "ON", child_lock: "LOCK" }],
    ["state", { on_time: 600 }],
    ["gradient", ["#ff0000", "#00ff00"]],
    ["state", "ON"],
    ["state", null],
  ])("publishes any other value under its own key: %s %j", async (key, value) => {
    expect(await publishedFor(key, value)).toEqual({ [key]: value });
  });
});
