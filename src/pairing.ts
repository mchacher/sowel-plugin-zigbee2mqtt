import type { MqttConnector } from "./mqtt-connector.js";

/** What Sowel shows while it waits for a new device (Sowel spec 243). */
export interface PairingState {
  open: boolean;
  secondsLeft: number;
  /** Devices seen joining, whose model is still being read. */
  joining: number;
  /** The networks one can choose from, when there are several. */
  networks?: string[];
}

export interface PairingControl {
  open(seconds: number, network?: string): Promise<void>;
  close(): Promise<void>;
  state(): PairingState;
}

interface Logger {
  info(obj: Record<string, unknown>, msg: string): void;
}

/** Zigbee allows no more. */
const MAX_SECONDS = 254;
/** Zigbee2MQTT answers within a second; a busy coordinator takes longer. */
const ANSWER_MS = 8_000;
/** An interview nobody reported the end of. */
const INTERVIEW_MS = 3 * 60_000;

type Connector = Pick<MqttConnector, "publish">;
type Fields = Record<string, unknown>;
const fieldsOf = (value: unknown): Fields =>
  value !== null && typeof value === "object" ? (value as Fields) : {};

/** The pairing of one Zigbee2MQTT network. The parser hands it what the bridge says. */
export class NetworkPairing {
  /** When the network closes, epoch ms; null when it is closed. */
  private until: number | null = null;
  /** A request to open that Zigbee2MQTT has not answered yet. */
  private opening: { seconds: number; done: Promise<void> } | null = null;
  /** Device address → when it was first heard of. */
  private joining = new Map<string, number>();
  private waiting = new Map<string, { resolve: () => void; reject: (err: Error) => void }>();
  private requests = 0;
  /** A request to open got no answer: a busy coordinator may still act on it. */
  private unsure = false;

  constructor(
    private readonly baseTopic: string,
    private readonly connector: Connector,
    private readonly logger: Logger,
  ) {}

  /** Resolves once Zigbee2MQTT has let new devices in; rejects with its reason. */
  async open(seconds: number): Promise<void> {
    const time = Math.min(MAX_SECONDS, Math.max(1, Math.round(seconds)));
    const opening = { seconds: time, done: this.request(time) };
    this.opening = opening;
    try {
      await opening.done;
    } finally {
      if (this.opening === opening) this.opening = null;
    }
    this.until = Date.now() + time * 1000;
    this.logger.info({ baseTopic: this.baseTopic, seconds: time }, "Pairing opened");
  }

  async close(): Promise<void> {
    // The panel may close before the answer came: what it opened is closed all the same.
    if (this.opening) await this.opening.done.then(() => Promise.resolve(), () => {});
    if (!this.isOpen() && !this.unsure) return;
    await this.request(0);
    this.unsure = false;
    this.until = null;
    this.joining.clear();
    this.logger.info({ baseTopic: this.baseTopic }, "Pairing closed");
  }

  isOpen(): boolean {
    return this.until !== null && this.until > Date.now();
  }

  state(): PairingState {
    const now = Date.now();
    for (const [address, since] of this.joining) {
      if (now - since > INTERVIEW_MS) this.joining.delete(address);
    }
    return {
      open: this.isOpen() || this.opening !== null,
      secondsLeft: this.isOpen()
        ? Math.ceil((this.until! - now) / 1000)
        : (this.opening?.seconds ?? 0),
      joining: this.joining.size,
    };
  }

  /** `bridge/info`: opened or closed, from here, from its own page or by the time limit. */
  onInfo(info: unknown): void {
    const { permit_join, permit_join_end, permit_join_timeout } = fieldsOf(info);
    if (permit_join !== true) {
      this.until = null;
      return;
    }
    if (this.isOpen()) return; // known to the second, on our own clock
    const now = Date.now();
    const end =
      typeof permit_join_end === "number"
        ? permit_join_end
        : now + (typeof permit_join_timeout === "number" ? permit_join_timeout : MAX_SECONDS) * 1000;
    // The clock of another machine may be off: open is open.
    this.until = end > now && end <= now + MAX_SECONDS * 1000 ? end : now + MAX_SECONDS * 1000;
  }

  /** `bridge/event`: a device joins, its model is read, then it is in `bridge/devices`. */
  onEvent(event: unknown): void {
    const { type, data } = fieldsOf(event);
    const { ieee_address: address, status } = fieldsOf(data);
    if (typeof address !== "string") return;
    if (type === "device_joined" || (type === "device_interview" && status === "started")) {
      if (!this.joining.has(address)) this.joining.set(address, Date.now());
    } else if (type === "device_interview" || type === "device_leave") {
      this.joining.delete(address);
    }
  }

  /** `bridge/response/permit_join`: the answer to a request of ours. */
  onResponse(response: unknown): void {
    const { transaction, status, error } = fieldsOf(response);
    const waiting = typeof transaction === "string" && this.waiting.get(transaction);
    if (!waiting) return;
    if (status === "ok") waiting.resolve();
    else waiting.reject(new Error(typeof error === "string" ? error : "Zigbee2MQTT refused"));
  }

  /** The bridge went away: it lets nobody in. */
  onOffline(): void {
    this.until = null;
    this.joining.clear();
  }

  private request(time: number): Promise<void> {
    const transaction = `sowel-pairing-${++this.requests}`;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (time > 0) this.unsure = true;
        reject(new Error(`Zigbee2MQTT did not answer on ${this.baseTopic}`));
      }, ANSWER_MS);
      const settle = <T extends unknown[]>(then: (...args: T) => void) => (...args: T) => {
        clearTimeout(timer);
        this.waiting.delete(transaction);
        then(...args);
      };
      this.waiting.set(transaction, { resolve: settle(resolve), reject: settle(reject) });
      // `value` is what Zigbee2MQTT 1.x reads; 2.x reads `time` alone.
      const payload = JSON.stringify({ value: time > 0, time, transaction });
      if (!this.connector.publish(`${this.baseTopic}/bridge/request/permit_join`, payload)) {
        this.waiting.get(transaction)?.reject(new Error("MQTT not connected"));
      }
    });
  }
}

/** The networks of the integration as one: the first is asked unless another is named. */
export function pairingOf(networks: () => Map<string, NetworkPairing>): PairingControl {
  return {
    async open(seconds, network) {
      const all = networks();
      const chosen = network === undefined ? [...all.values()][0] : all.get(network);
      if (!chosen) {
        throw new Error(network === undefined ? "Zigbee2MQTT not started" : `Unknown network: ${network}`);
      }
      await chosen.open(seconds);
    },
    async close() {
      await Promise.all([...networks().values()].map((n) => n.close()));
    },
    state() {
      const all = networks();
      const states = [...all.values()].map((n) => n.state());
      return {
        open: states.some((s) => s.open),
        secondsLeft: Math.max(0, ...states.map((s) => s.secondsLeft)),
        joining: states.reduce((sum, s) => sum + s.joining, 0),
        ...(all.size > 1 ? { networks: [...all.keys()] } : {}),
      };
    },
  };
}
