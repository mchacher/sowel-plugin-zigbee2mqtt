/**
 * Orders delivered to sleepy devices when they wake up (Sowel spec 234).
 *
 * A battery Zigbee end device listens only for a moment after it sent a
 * message. An order published while it sleeps times out in Zigbee2MQTT and is
 * lost: setting a Tuya PIR's sensitivity meant standing in front of it at the
 * moment of the click. Zigbee2MQTT has no queue for these devices (herdsman
 * queues only for devices with a poll-control check-in), so the plugin keeps
 * the order and sends it again on the one moment it knows the device is awake:
 * right after the device published a state message (same moment as the
 * battery read on wake, issue #23).
 *
 * Delivery is confirmed by Zigbee2MQTT itself: after a successful set it
 * publishes the new value in the device state. Until then the cached state
 * repeats the old value, so a message carrying the pending value means done.
 *
 * Only settings are kept, never actuator orders: resending a blind's STOP or a
 * valve's setpoint on a later wake-up would undo what happened since (a hand
 * on the knob, a later order on another key). The allowlist starts with the
 * motion sensors' `sensitivity` and `keep_time`. One value per device and key,
 * the newest wins. Pending orders live in memory: a restart forgets them.
 */

import { BRIDGE_RESTART_GRACE_MS } from "./battery-refresh.js";

/**
 * The settings kept for a device until it wakes, from its exposed properties.
 * A motion sensor is a device that reports `occupancy`.
 */
export const MOTION_SETTING_KEYS: readonly string[] = ["sensitivity", "keep_time"];

export function wakeSettingKeys(properties: Set<string>): string[] {
  if (!properties.has("occupancy")) return [];
  return MOTION_SETTING_KEYS.filter((key) => properties.has(key));
}


interface Logger {
  child(bindings: Record<string, unknown>): Logger;
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

/** The slice of a `bridge/devices` entry this module reads. */
export interface PowerSourceDevice {
  friendly_name: string;
  power_source?: string;
  /** The settings that may be kept for this device (`wakeSettingKeys`). */
  settingKeys?: readonly string[];
}

/**
 * Minimum gap between two sends of one order. A wake-up often brings two or
 * three messages within a second (occupancy, then Z2M's echo); one send is
 * enough for that wake-up.
 */
export const RESEND_GAP_MS = 30_000;
/** Sends before giving up on a device that never takes the order. */
export const MAX_SENDS = 10;
/** Age after which a pending order is dropped, sends or not. */
export const MAX_AGE_MS = 7 * 24 * 3_600_000;

interface Pending {
  value: unknown;
  firstAt: number;
  lastSentAt: number;
  sends: number;
}

export function isBatteryPowered(device: PowerSourceDevice): boolean {
  return device.power_source?.toLowerCase() === "battery";
}

export class SleepyOrders {
  /** Returns false when the order could not be published (MQTT down). */
  private readonly publish: (friendlyName: string, payload: Record<string, unknown>) => boolean;
  private readonly logger: Logger;
  private readonly now: () => number;

  /** Battery devices with settings worth keeping: friendly name → keys. */
  private sleepy = new Map<string, Set<string>>();
  private quietUntil = -Infinity;
  /** Friendly name → order key → pending order. */
  private readonly pending = new Map<string, Map<string, Pending>>();

  constructor(
    publish: (friendlyName: string, payload: Record<string, unknown>) => boolean,
    logger: Logger,
    now: () => number = Date.now,
  ) {
    this.publish = publish;
    this.logger = logger.child({ module: "sleepy-orders" });
    this.now = now;
  }

  /** Rebuild the battery set from a bridge/devices snapshot; forget devices gone. */
  learn(devices: PowerSourceDevice[]): void {
    this.sleepy = new Map(
      devices
        .filter((d) => isBatteryPowered(d) && (d.settingKeys?.length ?? 0) > 0)
        .map((d) => [d.friendly_name, new Set(d.settingKeys)]),
    );
    for (const name of [...this.pending.keys()]) {
      if (!this.sleepy.has(name)) this.pending.delete(name);
    }
  }

  /**
   * The bridge came back online: Z2M replays its cached states, which do not
   * mean the devices are awake. Confirm on them, but do not spend a send.
   */
  bridgeRestarted(): void {
    this.quietUntil = this.now() + BRIDGE_RESTART_GRACE_MS;
  }

  /**
   * An order was just published to this device. Keep it when the device
   * sleeps, so its next wake-ups carry it until Zigbee2MQTT reports the value.
   */
  keep(friendlyName: string, key: string, value: unknown): void {
    if (!this.sleepy.get(friendlyName)?.has(key)) return;
    const now = this.now();
    const orders = this.pending.get(friendlyName) ?? new Map<string, Pending>();
    orders.set(key, { value, firstAt: now, lastSentAt: now, sends: 1 });
    this.pending.set(friendlyName, orders);
    this.logger.info({ device: friendlyName, key, value } as Record<string, unknown>, "Order kept until the device wakes");
  }

  /** A state message from the device: it is awake. Confirm or send again. */
  onState(friendlyName: string, state: Record<string, unknown>): void {
    const orders = this.pending.get(friendlyName);
    if (!orders) return;
    const now = this.now();
    for (const [key, order] of [...orders]) {
      if (key in state && sameValue(state[key], order.value)) {
        orders.delete(key);
        this.logger.info({ device: friendlyName, key, value: order.value, sends: order.sends } as Record<string, unknown>, "Order delivered on wake");
        continue;
      }
      if (order.sends >= MAX_SENDS || now - order.firstAt >= MAX_AGE_MS) {
        orders.delete(key);
        this.logger.warn({ device: friendlyName, key, value: order.value, sends: order.sends } as Record<string, unknown>, "Order not delivered, given up");
        continue;
      }
      if (now < this.quietUntil || now - order.lastSentAt < RESEND_GAP_MS) continue;
      if (!this.publish(friendlyName, { [key]: order.value })) continue;
      order.lastSentAt = now;
      order.sends += 1;
    }
    if (orders.size === 0) this.pending.delete(friendlyName);
  }

  /** For tests and logs: the pending value of one order, if any. */
  pendingValue(friendlyName: string, key: string): unknown {
    return this.pending.get(friendlyName)?.get(key)?.value;
  }
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  // Z2M may echo an enum in another case than the order carried it.
  return typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
}
