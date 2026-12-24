/**
 * Base-topic list — one Zigbee2MQTT instance per Zigbee coordinator.
 *
 * Zigbee2MQTT drives a single coordinator per instance, so a home with several
 * coordinators runs several Z2M instances, each with its own `base_topic`, all
 * sharing one MQTT broker. The `base_topic` setting therefore accepts a
 * comma-separated list.
 *
 * The first entry is the primary network: its devices keep their bare
 * `friendly_name` as Sowel source id, so an existing single-network install and
 * its equipment bindings are untouched by the upgrade. Every other network
 * prefixes its devices with its own base topic (`zigbee2mqtt_maison2/salon`),
 * so two networks sharing a friendly name stay two distinct Sowel devices.
 *
 * An entry may override that prefix with `topic:prefix`, including
 * `topic:` (empty) to opt out of prefixing entirely — legitimate when the
 * friendly names are known to be unique across networks, at the cost of two
 * same-named devices silently collapsing into one if they ever collide.
 *
 * The prefix of a network is remembered once given (`network_prefixes`): taking
 * a network off the list, putting it back or reordering the list renames no
 * device, so the equipments bound to them keep working.
 */

export interface TopicConfig {
  /** MQTT base topic of the Z2M instance. */
  readonly baseTopic: string;
  /**
   * Prepended to `friendly_name` to build the Sowel source device id.
   * Empty for the primary network.
   */
  readonly devicePrefix: string;
}

export const DEFAULT_BASE_TOPIC = "zigbee2mqtt";

/** Device prefix of every network ever served, by base topic. */
export type NetworkPrefixes = Record<string, string>;

/** The remembered prefixes, or none when the setting is absent or malformed. */
export function readPrefixes(raw: string | undefined): NetworkPrefixes {
  try {
    const parsed: unknown = JSON.parse(raw ?? "{}");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === "string"),
    );
  } catch {
    return {};
  }
}

/**
 * What to remember from now on. The unprefixed place has one holder: a network
 * that takes it from one no longer listed (a renamed base topic) replaces it.
 */
export function rememberPrefixes(known: NetworkPrefixes, topics: TopicConfig[]): NetworkPrefixes {
  const listed = new Set(topics.map((t) => t.baseTopic));
  const taken = new Set(topics.map((t) => t.devicePrefix));
  const kept = Object.entries(known).filter(([topic, p]) => !listed.has(topic) && !taken.has(p));
  return Object.fromEntries([...kept, ...topics.map((t) => [t.baseTopic, t.devicePrefix])]);
}

/**
 * The network a device belongs to when it is one this plugin served and no
 * longer does. Its devices stay in Sowel: the network may come back.
 */
export function formerNetworkOf(
  sourceDeviceId: string,
  topics: TopicConfig[],
  known: NetworkPrefixes,
): string | undefined {
  const listed = new Set(topics.map((t) => t.devicePrefix));
  const [topic, prefix] =
    [...Object.entries(known), ...topics.map((t) => [t.baseTopic, t.devicePrefix] as const)]
      .filter(([, p]) => sourceDeviceId.startsWith(p))
      .sort((a, b) => b[1].length - a[1].length)[0] ?? [];
  return prefix === undefined || listed.has(prefix) ? undefined : topic;
}

/**
 * Parse the `base_topic` setting into an ordered network list.
 * Blank entries and duplicate topics are dropped; an empty setting falls back
 * to the single default topic. A network without an explicit prefix keeps the
 * one it is `known` by.
 */
export function parseBaseTopics(
  raw: string | undefined,
  known: NetworkPrefixes = {},
): TopicConfig[] {
  const entries: Array<{ baseTopic: string; prefix: string | undefined }> = [];

  for (const part of (raw ?? "").split(",")) {
    const entry = part.trim();
    if (!entry) continue;

    // `topic` | `topic:prefix` | `topic:` — the alias is everything past the
    // first colon, so an empty one is an explicit "no prefix".
    const colon = entry.indexOf(":");
    const baseTopic = (colon === -1 ? entry : entry.slice(0, colon)).trim().replace(/\/+$/, "");
    if (!baseTopic || entries.some((e) => e.baseTopic === baseTopic)) continue;

    const alias = colon === -1 ? undefined : entry.slice(colon + 1).trim().replace(/\/+$/, "");
    const prefix = alias === undefined ? known[baseTopic] : alias === "" ? "" : `${alias}/`;
    entries.push({ baseTopic, prefix });
  }

  if (entries.length === 0) {
    entries.push({ baseTopic: DEFAULT_BASE_TOPIC, prefix: known[DEFAULT_BASE_TOPIC] });
  }

  // The first network is the unprefixed one, unless another listed one already was.
  const unprefixed = entries.some((e) => e.prefix === "" && known[e.baseTopic] === "");
  return entries.map(({ baseTopic, prefix }, i) => ({
    baseTopic,
    devicePrefix: prefix ?? (i === 0 && !unprefixed ? "" : `${baseTopic}/`),
  }));
}

export interface ResolvedDevice {
  /** Base topic of the network owning the device. */
  baseTopic: string;
  /** Z2M friendly name, i.e. the source device id stripped of its prefix. */
  deviceName: string;
}

/**
 * Map a Sowel source device id back to the network that owns it — the reverse
 * of the prefixing done at discovery, used to address the right instance when
 * publishing an order.
 *
 * When `ownerBaseTopic` is known (recorded at discovery), it is authoritative:
 * a `topic:` network's devices carry no prefix at all, so only discovery can
 * tell them apart from the primary's.
 *
 * Otherwise, longest prefix wins, so a topic that is itself a prefix of
 * another one still resolves to the right network. Anything unprefixed belongs
 * to the unprefixed network.
 */
export function resolveDevice(
  topics: TopicConfig[],
  sourceDeviceId: string,
  ownerBaseTopic?: string,
): ResolvedDevice {
  const owner = ownerBaseTopic
    ? topics.find((t) => t.baseTopic === ownerBaseTopic)
    : undefined;
  if (owner && sourceDeviceId.startsWith(owner.devicePrefix)) {
    return {
      baseTopic: owner.baseTopic,
      deviceName: sourceDeviceId.slice(owner.devicePrefix.length),
    };
  }

  const prefixed = topics
    .filter((t) => t.devicePrefix !== "")
    .sort((a, b) => b.devicePrefix.length - a.devicePrefix.length);

  for (const topic of prefixed) {
    if (sourceDeviceId.startsWith(topic.devicePrefix)) {
      return {
        baseTopic: topic.baseTopic,
        deviceName: sourceDeviceId.slice(topic.devicePrefix.length),
      };
    }
  }

  const unprefixed = topics.find((t) => t.devicePrefix === "") ?? topics[0];
  return {
    baseTopic: unprefixed?.baseTopic ?? DEFAULT_BASE_TOPIC,
    deviceName: sourceDeviceId,
  };
}
