# sowel-plugin-zigbee2mqtt

Sowel integration plugin for Zigbee devices exposed by a [Zigbee2MQTT](https://www.zigbee2mqtt.io/) bridge.

It subscribes to `<base_topic>/bridge/devices` for discovery, `<base_topic>/<device>` for state,
`<base_topic>/<device>/availability` for online/offline, and publishes orders to
`<base_topic>/<device>/set`.

## Settings

| Key              | Required | Default      | Description                                 |
| ---------------- | -------- | ------------ | ------------------------------------------- |
| `mqtt_url`       | yes      | `mqtt://host.docker.internal:1883` | `mqtt://host:1883`                          |
| `mqtt_username`  | no       | —            |                                             |
| `mqtt_password`  | no       | —            |                                             |
| `mqtt_client_id` | no       | `sowel-z2m`  | A random suffix is added                    |
| `base_topic`     | no       | `zigbee2mqtt`| Base topic, or a comma-separated list — see below |
| `battery_refresh_hours` | no | `24`     | Battery read on wake-up, `0` = off — see below |

Discovery is generic: every expose becomes a device data (readable) and/or a device order (writable),
with its Sowel `DataCategory` inferred from the property name.

## Pilot-wire modules

A module exposing `pilot_wire_mode` with Zigbee2MQTT's standard values (NodOn SIN-4-FP-20/21 and FPS-4-1-00,
ADEO, VAV, Legrand cable outlet) is
published under Sowel's `pilot_wire_mode` / `set_pilot_wire_mode` categories. Its values are translated both
ways (`comfort_-1` is Sowel's `comfort_minus_1`, `comfort_-2` is `comfort_minus_2`); the others are the same.

## Schneider Wiser shutter switches

A Schneider S520567 sent to `position` 100 opens the shutter, then lets it come back down, and still reports 100.
The plugin sends it `state: OPEN` instead, which leaves it open. The other positions are sent as they are, and so is
100 when the device has Zigbee2MQTT's `invert_cover` option.

## Several Zigbee coordinators

Zigbee2MQTT drives **one coordinator per instance**, so a home with several coordinators runs several
Z2M instances — each with its own `base_topic`, all sharing a single MQTT broker. Sharing a base topic
between instances is not an option: `bridge/devices`, `bridge/info` and `bridge/state` are retained
topics, so the instances would overwrite each other's device list.

The plugin serves them all from one integration. List the base topics in `base_topic`, in a stable
order:

```
zigbee2mqtt, zigbee2mqtt_maison2, zigbee2mqtt_garage
```

- The **first** network ever listed is primary: its devices keep their bare `friendly_name` as Sowel source id,
  so an existing install and its equipment bindings survive the upgrade untouched.
- Every **other** network prefixes its devices with its base topic — `zigbee2mqtt_maison2/salon` —
  so two networks hosting the same friendly name stay two distinct Sowel devices.
- An entry can override that prefix with `topic:prefix` (`zigbee2mqtt_maison2:m2` → `m2/salon`), or
  drop it entirely with a trailing colon (`zigbee2mqtt_maison2:` → `salon`). Dropping the prefix is
  only safe when friendly names are unique across networks; on a collision the two devices merge
  into one and a warning is logged.

Sowel remembers the prefix of each network, so reordering the list renames no device. **Do not change a
prefix** by hand once devices exist: source ids are derived from it, so any change orphans the
affected devices and drops their equipment bindings.

A network taken off the list keeps its devices in Sowel, offline, with their equipments. They work
again when it is put back. To get rid of them, delete each one from its own page in Devices.

Stale-device cleanup runs on the union of all networks and only once each of them has published its
`bridge/devices`. A network whose Z2M instance is down therefore never gets its devices purged.

When `bridge/state` says a Z2M instance is down, its devices are marked offline. When it comes back,
the ones that were online before are put back online at once; the others wait for their own message.
A broker restart goes through the same path, because the broker then delivers Z2M's last will while
Z2M keeps running. If Sowel or this plugin restarts during the outage and Z2M's availability feature
is off, nothing says which devices were online any more: they come back with their next message, or
when Z2M restarts.

Orders are routed back to the instance that discovered the device, as recorded from each network's
`bridge/devices` (retained, so received right after connect). Until a network has reported, orders
fall back to prefix-based routing — which is why an unprefixed id belongs to the primary by default.

Two Zigbee networks in the same building should use **different Zigbee channels** (Z2M's
`advanced.channel`); otherwise they share airtime and both degrade.

### Upgrading from ≤ 2.3.x

Version 2.4.0 requires **Sowel >= 1.38.0** (`sowelVersion` in the manifest): older cores are not
offered the update and refuse to install it.

Up to 2.3.x the plugin passed the base topic where the core expects an integration id — which only
worked because the default topic and the plugin id are both `zigbee2mqtt`. An install with a custom
`base_topic` had its devices stored under that topic; on first start 2.4.0 migrates them to the
`zigbee2mqtt` integration id, keeping their bindings. Installs on the default topic are unaffected.

## Orders to battery devices (2.11.0+)

A battery Zigbee device sleeps and listens only right after it sent a message, so an order published while it sleeps is lost. The plugin publishes the order at once, as before. For a battery device (`power_source: Battery`) it also keeps a motion sensor's settings (`sensitivity`, `keep_time` on a device that reports `occupancy`; never an actuator order such as a blind's STOP or a setpoint): each later message from the device (it is awake) sends it again, at most every 30 s, until Zigbee2MQTT reports the new value. It gives up after 10 sends or 7 days, with a warning in the logs. The newest value per key wins; a restart forgets them, and for a minute after the bridge restarts nothing is sent. Mains devices and other orders are unchanged.

A motion sensor's `sensitivity` (a device that also reports `occupancy`) is published as data category `motion_sensitivity` and order category `set_motion_sensitivity` (Sowel spec 234), so the `sensor` equipment binds it and its page offers Low / Medium / High.

## Water valves

The `flow` of a valve is published as data category `water_flow` (Sowel spec 271, Sowel 1.110.0). Its key and its unit do not change.

## Adding a device from Sowel (2.13.0+)

Sowel's "Add a device" panel lets new devices join without opening Zigbee2MQTT's own page. The plugin
publishes `<base_topic>/bridge/request/permit_join` and waits for the answer of Zigbee2MQTT, so a refusal
or a bridge that is down is told. It follows `bridge/info` (opened or closed from elsewhere) and
`bridge/event` (a device is joining, its model is being read). With several networks, the panel asks which
one; the first is the default. Closing the panel closes the network, and Zigbee2MQTT closes it by itself
after 254 seconds at most.

This needs a Sowel that has the Connections page (spec 243). An older one ignores it.

## Battery reporting (2.5.0+)

Two things feed Sowel's low-battery monitoring (core spec 143):

- every discovered device declares its **power source** from Zigbee2MQTT's `power_source`
  (`Battery` → `battery`, any `Mains …` → `mains`, `DC Source` → `dc`, anything else → `unknown`),
  so Sowel only warns about devices that actually run on a cell;
- `battery_low` is categorised **battery** instead of `generic`. Sensors that expose only that
  boolean (Tuya ZP01 motion detectors, for instance) were invisible to any battery logic before.

Older Sowel cores ignore the extra field, so the plugin stays compatible with them.

### Battery refresh on wake-up (2.8.0+)

Some devices never report their battery on their own: Tuya IH012-RT01 / ZMS-102 motion sensors
send occupancy on every motion, but their battery once every few months, or never again. Zigbee2MQTT
keeps the last value in its state cache and repeats it in every message, so Sowel shows a
months-old level with a fresh timestamp — a swapped cell can keep reading 11 %.

The plugin therefore asks for it. When a state message arrives from such a device (it is awake for
a moment), and its last read is older than `battery_refresh_hours`, the plugin publishes on
`<base_topic>/<device>/set`:

```json
{"read":{"cluster":"genPowerCfg","attributes":["batteryVoltage","batteryPercentageRemaining"]}}
```

and Zigbee2MQTT publishes the fresh `battery` / `voltage` within a second.

- **Which devices**: battery-powered, with `genPowerCfg` bound or reported in `bridge/devices`.
  Xiaomi devices are left out: they send their battery in a heartbeat.
- **Pacing**: at most one read per device per interval (plus the reads after a swap, below), and at least 10 s between two reads on one
  network, so a Z2M restart does not flood the coordinator. For 60 s after the bridge comes back
  online, reads are held: Z2M is replaying cached states, the devices are not awake.
- **Unanswered reads**: a read is answered within a second. If the device's first message after the
  read comes later than 5 s, the read is taken as unanswered (the device was asleep, the message
  that triggered it came from Z2M) and retried after one hour instead of a whole interval. This is a
  heuristic: any message inside the window counts as the answer, so a device that publishes twice
  in one wake can hide a missed read until the next interval.
- **Battery swap (2.8.1+)**: a device announces itself on the network when its cell is swapped
  (`device_announce` on `bridge/event`). The plugin then forgets its last read, so the new cell is
  read on its next wake-ups (subject to the 10 s spacing and the restart hold above) instead of
  after the interval. One announce per device per interval is honoured: some end devices
  re-announce on every parent change, and reading them on each wake-up would drain the cell.
- **Reads after a swap (2.8.2+)**: the read sent on the first message after a swap can go
  unanswered, because the device has just booted and Z2M is reconfiguring it, and a second boot
  message can pass for its answer. So an honoured announce triggers **3** reads, on the next
  wake-ups at least 120 s apart, without the one-hour backoff in between. The boot burst counts as
  one wake-up, so a later wake-up carries a read the device can answer. If the last of the three
  goes unanswered, the one-hour backoff applies again.
- **Logs (2.8.2+)**: each honoured announce, read sent and read taken as unanswered is logged at
  `info`, so a swap can be checked after the fact.
- **Setting**: `battery_refresh_hours`, default `24`, minimum `1` (lower values are raised to 1);
  `0` turns it off.
- **Limits**: the feature assumes Z2M's per-device `debounce` / `throttle` are not set on these
  devices — they delay the message past the moment the device is awake. Device states published
  with `retain: true` are redelivered on every broker reconnect and can trigger a read on a sleeping
  device; it is then retried an hour later.

## Energy: counters become deltas

Zigbee's Metering cluster defines `currentSummDelivered` as a **summation**, so Zigbee2MQTT
publishes `energy` as a monotonically growing kWh counter. Sowel's `energy` alias is the opposite:
an **additive Wh delta since the previous report**. Handing the counter over untouched makes Sowel
add the whole meter reading on every message — cumuls sit flat at 0 while the counter reads 0, then
turn absurd once it moves.

Since **2.7.0** the plugin converts this on the generic path, for every metering device:

| Key            | Unit | Category  | Meaning                                          |
| -------------- | ---- | --------- | ------------------------------------------------ |
| `energy`       | Wh   | `energy`  | Delta since the previous report — bind this one   |
| `energy_total` | kWh  | `generic` | The device's raw counter, for display only        |

`energy_total` is deliberately **not** `category: "energy"`: a cumul carrying that category would be
summed into every energy aggregation. It also persists the baseline, so a Sowel restart credits the
energy consumed while it was down once, instead of the whole counter.

The first report after pairing emits `0` and anchors the baseline. A counter reset, or any jump
above 10 kWh in a single report, re-anchors and emits `0` rather than crediting a spike.

Devices reporting only `power` and no `energy` are untouched: Sowel's own `PowerSubmeterIntegrator`
derives their energy.

## Tuya PJ-1203A — bidirectional dual-channel energy meter

This meter gets a dedicated mapping (`src/pj1203a.ts`), because the generic flattening cannot feed
Sowel's energy pipeline: the exposes are named per channel (`power_a`, `energy_b`, …) so they all fall
back to the `generic` category, and `energy_a` / `energy_produced_a` are **cumulative kWh counters**
whereas Sowel's `energy` alias is a **signed Wh delta per report**.

The plugin therefore registers **one Sowel device per channel** — exactly like the Shelly Pro 3EM
plugin does for its `em1:N` channels — and publishes the same data set on each:

| Key              | Unit | Category  | Meaning                                                   |
| ---------------- | ---- | --------- | --------------------------------------------------------- |
| `power`          | W    | `power`   | **Signed**: `> 0` consumed/imported, `< 0` produced/exported |
| `voltage`        | V    | `voltage` | Device-level, mirrored on both channels                    |
| `current`        | A    | `current` | Unsigned                                                   |
| `power_factor`   | %    | `generic` |                                                            |
| `energy_flow`    | —    | `generic` | Raw direction: `consuming` / `producing`                   |
| `energy_forward` | Wh   | `energy`  | Raw cumulative import counter (kWh × 1000)                 |
| `energy_reverse` | Wh   | `energy`  | Raw cumulative export counter (kWh × 1000)                 |
| `energy`         | Wh   | `energy`  | **Signed delta** since the previous report                 |

Devices are named `<friendly_name> - ch A` and `<friendly_name> - ch B`.

### Binding in Sowel

Create one equipment per channel and bind with the alias equal to the key:

- **Grid clamp** → equipment type `main_energy_meter`, bind `power` → `power` and `energy` → `energy`.
  `energy_forward` / `energy_reverse` may be bound too; core keeps them as live values and excludes
  them from historization (they are cumuls).
- **PV clamp** → equipment type `energy_production_meter`, same aliases. Wire/configure the clamp so
  production reads as *consuming* on that channel (i.e. `energy` positive), which is what the
  self-consumption writer expects from a production meter.
- **A single circuit** (water heater, EV charger…) → equipment type `energy_meter`, which feeds the
  "by usage" consumption breakdown.

The `EnergyAggregator` triggers on the `energy` alias and computes the hour/day/month/year cumuls
from InfluxDB, so no extra configuration is needed.

### Recommended Zigbee2MQTT options

The PJ-1203A firmware publishes the flow direction **one cycle late**, so for up to
`update_frequency` seconds after a consuming↔producing transition the direction — and therefore the
sign of `power` — can be wrong. Set in Zigbee2MQTT's `configuration.yaml`:

```yaml
devices:
  '0x00124b00xxxxxxxx':
    friendly_name: compteur
    signed_power_a: true
    signed_power_b: true
    update_frequency: 10
```

With `signed_power_x: true`, Z2M publishes an already-signed `power_x` and reports `energy_flow_x` as
the constant `"sign"`; the plugin detects that and passes the value through unchanged. The
alternative is `late_energy_flow_a/b: true`, which delays publication until the direction is known.

The cumulative counters are unaffected by the quirk, so the `energy` deltas — what the energy charts
and cost calculations actually use — are correct either way.

### Upgrading from ≤ 2.2.x

Earlier versions registered the PJ-1203A as a single flattened device. On upgrade it is removed and
replaced by the two channel devices; **any equipment binding pointing at the old device is dropped
and must be recreated**. Nothing is lost history-wise: the old `power_a` / `energy_a` rows were
`generic` and never fed the energy pipeline.

Orders are not exposed on the channel devices — `update_frequency` is device configuration and stays
in Zigbee2MQTT.

## Development

```bash
npm install
npm run build     # tsc → dist/
npm test          # vitest
```

## License

AGPL-3.0
