import { describe, it, expect } from "vitest";
import {
  formerNetworkOf,
  parseBaseTopics,
  readPrefixes,
  rememberPrefixes,
  resolveDevice,
} from "./base-topics.js";

describe("parseBaseTopics", () => {
  it("falls back to the default topic when unset or blank", () => {
    expect(parseBaseTopics(undefined)).toEqual([{ baseTopic: "zigbee2mqtt", devicePrefix: "" }]);
    expect(parseBaseTopics("  , ,")).toEqual([{ baseTopic: "zigbee2mqtt", devicePrefix: "" }]);
  });

  it("leaves a single network unprefixed", () => {
    expect(parseBaseTopics("zigbee2mqtt")).toEqual([{ baseTopic: "zigbee2mqtt", devicePrefix: "" }]);
    expect(parseBaseTopics("z2m_maison")).toEqual([{ baseTopic: "z2m_maison", devicePrefix: "" }]);
  });

  it("prefixes every network but the first", () => {
    expect(parseBaseTopics("zigbee2mqtt, zigbee2mqtt_maison2 ,zigbee2mqtt_garage")).toEqual([
      { baseTopic: "zigbee2mqtt", devicePrefix: "" },
      { baseTopic: "zigbee2mqtt_maison2", devicePrefix: "zigbee2mqtt_maison2/" },
      { baseTopic: "zigbee2mqtt_garage", devicePrefix: "zigbee2mqtt_garage/" },
    ]);
  });

  it("honours an explicit prefix, and an empty one opts out", () => {
    expect(parseBaseTopics("zigbee2mqtt, zigbee2mqtt_maison2:m2")).toEqual([
      { baseTopic: "zigbee2mqtt", devicePrefix: "" },
      { baseTopic: "zigbee2mqtt_maison2", devicePrefix: "m2/" },
    ]);
    expect(parseBaseTopics("zigbee2mqtt, zigbee2mqtt_maison2:")).toEqual([
      { baseTopic: "zigbee2mqtt", devicePrefix: "" },
      { baseTopic: "zigbee2mqtt_maison2", devicePrefix: "" },
    ]);
  });

  it("drops duplicate topics and trailing slashes", () => {
    expect(parseBaseTopics("zigbee2mqtt/, zigbee2mqtt, zigbee2mqtt_maison2")).toEqual([
      { baseTopic: "zigbee2mqtt", devicePrefix: "" },
      { baseTopic: "zigbee2mqtt_maison2", devicePrefix: "zigbee2mqtt_maison2/" },
    ]);
  });
});

describe("resolveDevice", () => {
  const topics = parseBaseTopics("zigbee2mqtt, zigbee2mqtt_maison2, zigbee2mqtt_garage");

  it("routes an unprefixed id to the primary network", () => {
    expect(resolveDevice(topics, "salon_lampe")).toEqual({
      baseTopic: "zigbee2mqtt",
      deviceName: "salon_lampe",
    });
  });

  it("strips the prefix of a secondary network", () => {
    expect(resolveDevice(topics, "zigbee2mqtt_maison2/salon_lampe")).toEqual({
      baseTopic: "zigbee2mqtt_maison2",
      deviceName: "salon_lampe",
    });
    expect(resolveDevice(topics, "zigbee2mqtt_garage/porte")).toEqual({
      baseTopic: "zigbee2mqtt_garage",
      deviceName: "porte",
    });
  });

  it("keeps slashes inside a friendly name", () => {
    expect(resolveDevice(topics, "zigbee2mqtt_maison2/etage/lampe")).toEqual({
      baseTopic: "zigbee2mqtt_maison2",
      deviceName: "etage/lampe",
    });
    expect(resolveDevice(topics, "etage/lampe")).toEqual({
      baseTopic: "zigbee2mqtt",
      deviceName: "etage/lampe",
    });
  });

  it("matches the longest prefix when one topic prefixes another", () => {
    const nested = parseBaseTopics("zigbee2mqtt, z2m, z2m/annexe");
    expect(resolveDevice(nested, "z2m/annexe/porte")).toEqual({
      baseTopic: "z2m/annexe",
      deviceName: "porte",
    });
    expect(resolveDevice(nested, "z2m/porte")).toEqual({ baseTopic: "z2m", deviceName: "porte" });
  });

  it("falls back to the default topic when no network is configured", () => {
    expect(resolveDevice([], "salon")).toEqual({ baseTopic: "zigbee2mqtt", deviceName: "salon" });
  });

  describe("with a discovery-recorded owner", () => {
    it("routes an unprefixed id to its owning secondary network (`topic:` opt-out)", () => {
      const optOut = parseBaseTopics("zigbee2mqtt, zigbee2mqtt_annexe:");
      expect(resolveDevice(optOut, "salon", "zigbee2mqtt_annexe")).toEqual({
        baseTopic: "zigbee2mqtt_annexe",
        deviceName: "salon",
      });
    });

    it("strips the owner's prefix", () => {
      expect(resolveDevice(topics, "zigbee2mqtt_maison2/salon", "zigbee2mqtt_maison2")).toEqual({
        baseTopic: "zigbee2mqtt_maison2",
        deviceName: "salon",
      });
    });

    it("ignores an owner that is no longer configured", () => {
      expect(resolveDevice(topics, "salon", "zigbee2mqtt_disparu")).toEqual({
        baseTopic: "zigbee2mqtt",
        deviceName: "salon",
      });
    });
  });
});

describe("remembered prefixes", () => {
  /** Serve these lists one after the other, as after as many restarts. */
  const serve = (...lists: string[]) => {
    let known = {};
    let topics = parseBaseTopics("", known);
    for (const list of lists) {
      topics = parseBaseTopics(list, known);
      known = rememberPrefixes(known, topics);
    }
    return { known, prefixes: Object.fromEntries(topics.map((t) => [t.baseTopic, t.devicePrefix])) };
  };

  it.each([
    ["the first one is taken off", ["a, b", "b"], { b: "b/" }],
    ["the first one comes back last", ["a, b", "b", "b, a"], { b: "b/", a: "" }],
    ["the second one comes back", ["a, b", "a", "a, b"], { a: "", b: "b/" }],
    ["the list is reordered", ["a, b", "b, a"], { b: "b/", a: "" }],
    ["one is put before the others", ["a, b", "c, a, b"], { c: "c/", a: "", b: "b/" }],
    ["another is added while the first is away", ["a, b", "b", "b, c", "b, c, a"], { b: "b/", c: "c/", a: "" }],
    ["the only one is renamed", ["a", "c"], { c: "" }],
    ["a prefix is given by hand", ["a, b", "a, b:m2"], { a: "", b: "m2/" }],
  ])("renames no device when %s", (_when, lists, expected) => {
    expect(serve(...lists).prefixes).toEqual(expected);
  });

  it("tells the devices of a network set aside from those of the others", () => {
    const of = (id: string, ...lists: string[]) => {
      const { known } = serve(...lists);
      return formerNetworkOf(id, parseBaseTopics(lists.at(-1), known), known);
    };
    expect(of("b/volet", "a, b", "a")).toBe("b");
    expect(of("lampe", "a, b", "a")).toBeUndefined();
    expect(of("lampe", "a, b", "b")).toBe("a");
    expect(of("b/volet", "a, b", "b")).toBeUndefined();
    // Renamed: the new network has taken the place of the old one.
    expect(of("lampe", "a", "c")).toBeUndefined();
    // A friendly name may carry a slash.
    expect(of("salon/lampe", "a, b", "a")).toBeUndefined();
  });

  it("starts afresh from a setting it cannot read", () => {
    for (const raw of [undefined, "", "{", "[1]", "null", '{"a":1}']) expect(readPrefixes(raw)).toEqual({});
  });
});
