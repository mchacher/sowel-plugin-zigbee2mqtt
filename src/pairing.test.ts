import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NetworkPairing, pairingOf } from "./pairing.js";

const logger = { info: () => {} };
const ieee = (n: number) => ({ ieee_address: `0x00${n}`, friendly_name: `0x00${n}` });

/** A bridge that answers what the test tells it to. */
function network(baseTopic = "zigbee2mqtt", answer: "ok" | "refused" | "nothing" = "ok") {
  const sent: { time: number; value: boolean; transaction: string }[] = [];
  const pairing: NetworkPairing = new NetworkPairing(
    baseTopic,
    {
      publish: (topic, payload) => {
        expect(topic).toBe(`${baseTopic}/bridge/request/permit_join`);
        const request = JSON.parse(payload.toString());
        sent.push(request);
        if (answer === "nothing") return true;
        queueMicrotask(() =>
          pairing.onResponse(
            answer === "ok"
              ? { status: "ok", transaction: request.transaction, data: { time: request.time } }
              : { status: "error", transaction: request.transaction, error: "Coordinator is busy" },
          ),
        );
        return true;
      },
    },
    logger,
  );
  return { pairing, sent };
}

describe("pairing (Sowel spec 243)", () => {
  beforeEach(() => void vi.useFakeTimers({ now: 1_800_000_000_000 }));
  afterEach(() => void vi.useRealTimers());

  it("opens for the time asked, counts down, and closes", async () => {
    const { pairing, sent } = network();
    expect(pairing.state()).toEqual({ open: false, secondsLeft: 0, joining: 0 });
    await pairing.open(900);
    // 1.x reads `value`, 2.x reads `time`; Zigbee allows 254 s.
    expect(sent[0]).toMatchObject({ value: true, time: 254 });
    vi.advanceTimersByTime(54_000);
    expect(pairing.state()).toMatchObject({ open: true, secondsLeft: 200 });
    await pairing.close();
    expect(sent[1]).toMatchObject({ value: false, time: 0 });
    expect(pairing.state().open).toBe(false);
    await pairing.close();
    expect(sent).toHaveLength(2);
  });

  it("is closed once the time is over, without a word from the bridge", async () => {
    const { pairing } = network();
    await pairing.open(60);
    vi.advanceTimersByTime(60_000);
    expect(pairing.state()).toMatchObject({ open: false, secondsLeft: 0 });
  });

  it("gives the reason of a refusal, and says when nobody answers", async () => {
    await expect(network("z", "refused").pairing.open(60)).rejects.toThrow("Coordinator is busy");
    const { pairing, sent } = network("z", "nothing");
    const asked = pairing.open(60);
    asked.catch(() => {});
    expect(pairing.state()).toMatchObject({ open: true, secondsLeft: 60 });
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(asked).rejects.toThrow("did not answer on z");
    expect(pairing.state().open).toBe(false);
    // The coordinator may still act on it: closing the panel closes the network.
    void pairing.close().catch(() => {});
    expect(sent[1]).toMatchObject({ value: false, time: 0 });
  });

  it("says that the broker is not there", async () => {
    const pairing = new NetworkPairing("z", { publish: () => false }, logger);
    await expect(pairing.open(60)).rejects.toThrow("MQTT not connected");
  });

  it("closes what was still opening", async () => {
    const { pairing, sent } = network();
    const opened = pairing.open(60);
    await pairing.close();
    await opened;
    expect(sent.map((s) => s.time)).toEqual([60, 0]);
    expect(pairing.state().open).toBe(false);
  });

  it("follows what is done from Zigbee2MQTT's own page, whatever its clock says", () => {
    const { pairing } = network();
    pairing.onInfo({ permit_join: true, permit_join_end: Date.now() + 100_000 });
    expect(pairing.state()).toMatchObject({ open: true, secondsLeft: 100 });
    pairing.onInfo({ permit_join: false });
    expect(pairing.state().open).toBe(false);
    pairing.onInfo({ permit_join: true, permit_join_end: Date.now() - 3_600_000 });
    expect(pairing.state()).toMatchObject({ open: true, secondsLeft: 254 });
    pairing.onInfo({ permit_join: false });
    pairing.onInfo({ permit_join: true, permit_join_timeout: 30 }); // 1.x
    expect(pairing.state().secondsLeft).toBe(30);
    pairing.onOffline();
    expect(pairing.state().open).toBe(false);
  });

  it("counts the devices whose model is being read", () => {
    const { pairing } = network();
    pairing.onEvent({ type: "device_joined", data: ieee(1) });
    pairing.onEvent({ type: "device_interview", data: { ...ieee(1), status: "started" } });
    pairing.onEvent({ type: "device_joined", data: ieee(2) });
    pairing.onEvent({ type: "device_announce", data: ieee(3) });
    expect(pairing.state().joining).toBe(2);
    pairing.onEvent({ type: "device_interview", data: { ...ieee(1), status: "successful" } });
    pairing.onEvent({ type: "device_leave", data: ieee(2) });
    expect(pairing.state().joining).toBe(0);
    pairing.onEvent({ type: "device_joined", data: ieee(4) });
    vi.advanceTimersByTime(3 * 60_000 + 1);
    expect(pairing.state().joining).toBe(0);
    for (const odd of [null, 3, {}, { type: "device_joined" }]) pairing.onEvent(odd);
  });

  it("asks the first of several networks unless another is named", async () => {
    const a = network("a");
    const b = network("b");
    const all = new Map([
      ["a", a.pairing],
      ["b", b.pairing],
    ]);
    const control = pairingOf(() => all);
    expect(control.state().networks).toEqual(["a", "b"]);
    await control.open(60);
    expect([a.sent.length, b.sent.length]).toEqual([1, 0]);
    await control.open(100, "b");
    expect(control.state()).toMatchObject({ open: true, secondsLeft: 100 });
    await expect(control.open(60, "c")).rejects.toThrow("Unknown network: c");
    await control.close();
    expect(control.state().open).toBe(false);
    expect([a.sent.at(-1)!.time, b.sent.at(-1)!.time]).toEqual([0, 0]);
  });

  it("has nothing to open before the plugin has started", async () => {
    const control = pairingOf(() => new Map());
    expect(control.state()).toEqual({ open: false, secondsLeft: 0, joining: 0 });
    await expect(control.open(60)).rejects.toThrow("not started");
    await control.close();
  });
});

describe("pairing of the plugin", () => {
  it("is wired to the bridge topics of each network", async () => {
    const { Zigbee2MqttParser } = await import("./z2m-parser.js");
    const handlers = new Map<string, (topic: string, payload: Buffer) => void>();
    const say = (topic: string, value: unknown) =>
      handlers.get(topic)!(topic, Buffer.from(typeof value === "string" ? value : JSON.stringify(value)));
    const log = { child: () => log, info() {}, warn() {}, error() {}, debug() {} };
    const parser = new Zigbee2MqttParser({
      integrationId: "zigbee2mqtt",
      baseTopic: "z2m",
      devicePrefix: "",
      mqttConnector: {
        subscribe: (topic: string, handler: never) => void handlers.set(topic, handler),
        publish: (topic: string, payload: string) => {
          const { transaction } = JSON.parse(payload);
          queueMicrotask(() => say("z2m/bridge/response/permit_join", { status: "ok", transaction }));
          return topic === "z2m/bridge/request/permit_join";
        },
      },
      deviceManager: { updateDeviceStatus() {}, getAll: () => [] },
      registry: {},
      logger: log,
    } as never);
    parser.start();
    await parser.pairing.open(60);
    say("z2m/bridge/event", { type: "device_joined", data: ieee(1) });
    expect(parser.pairing.state()).toMatchObject({ open: true, joining: 1 });
    say("z2m/bridge/info", { permit_join: false, config: {} });
    expect(parser.pairing.state().open).toBe(false);
    say("z2m/bridge/state", { state: "offline" });
    expect(parser.pairing.state().joining).toBe(0);
  });
});
