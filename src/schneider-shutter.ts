/**
 * Schneider Wiser shutter switch (S520567, `NHPB/SHUTTER/1`): sent to
 * `position` 100, the shutter opens, then comes back down by itself, and the
 * module keeps reporting 100. Measured with a light sensor in the room
 * (mchacher/sowel#1567). `state: OPEN` opens it and leaves it open; positions
 * 0 and 50 do what they say. So a full opening is sent as OPEN.
 *
 * A device with Zigbee2MQTT's `invert_cover` is left alone: the option flips
 * its positions and not its OPEN, which would then close it.
 */

const MODEL = "S520567";

interface Options {
  invert_cover?: unknown;
}

export class SchneiderShutters {
  /** Friendly name → IEEE address, from the last bridge/devices. */
  private shutters = new Map<string, string>();
  private devices: Record<string, Options | undefined> = {};
  private defaults: Options = {};

  learn(devices: { friendly_name: string; ieee_address: string; definition?: { model: string } }[]): void {
    this.shutters = new Map(
      devices.filter((d) => d.definition?.model === MODEL).map((d) => [d.friendly_name, d.ieee_address]),
    );
  }

  /** Reads the devices' options in `bridge/info`. */
  onInfo(info: { config?: { devices?: Record<string, Options>; device_options?: Options } } | null): void {
    this.devices = info?.config?.devices ?? {};
    this.defaults = info?.config?.device_options ?? {};
  }

  /** The `/set` payload to send in place of this one. */
  translate(friendlyName: string, payload: Record<string, unknown>): Record<string, unknown> {
    const ieee = this.shutters.get(friendlyName);
    if (ieee === undefined || (payload.position !== 100 && payload.position !== "100")) return payload;
    if (this.devices[ieee]?.invert_cover ?? this.defaults.invert_cover) return payload;
    const { position: _position, ...rest } = payload;
    return { ...rest, state: "OPEN" };
  }
}
