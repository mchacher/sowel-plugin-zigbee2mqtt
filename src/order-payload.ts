/**
 * The `/set` payload of an order.
 *
 * Zigbee2MQTT reads each top-level key of a `/set` payload as a device
 * attribute, so an object value published as is could write any of them. Only
 * the "on with timed off" command is: `{ <order key>, on_time?, off_wait_time? }`.
 * Sowel's core applies the same rule (mchacher/sowel#1310), except to `json`
 * orders. Any other value goes under the order's own key (issue #28).
 */

const TIMED_KEYS: ReadonlySet<string> = new Set(["on_time", "off_wait_time"]);

export function isTimedOrder(orderKey: string, value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.includes(orderKey) && keys.every((k) => k === orderKey || TIMED_KEYS.has(k));
}

export function orderPayload(orderKey: string, value: unknown): Record<string, unknown> {
  return isTimedOrder(orderKey, value) ? value : { [orderKey]: value };
}
