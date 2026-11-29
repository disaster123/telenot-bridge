# AP12 migration: environment-only native bridge

AP12 is an intentional cutover: static sensor/location management, regex event
classification and Home Assistant autodiscovery have been removed. Native discovery
and the AP13 readable projection are always enabled. Supplied obsolete flags are
ignored silently; `NATIVE_DISCOVERY=false` no longer disables native operation.
Technical native MQTT topics, names, scalar values, retained inventory/journal,
F16 deletion gate, F23 scheduling and existing control actions are preserved.

## Before production cutover

1. Keep a private backup of the working `.env`, Compose file and old `src/config`
   directory (including locations). Do not put backups in Git or the Docker context.
   Record the old running image/commit for rollback. If using Git for deployment,
   do not overwrite or force-remove private files while checking out the branch.
2. Inspect dependencies on old static sensor topic names, legacy JSON payloads,
   static alarm mappings, HA entities and regex event diagnostics. Migrate ioBroker
   objects, scripts and automations to the technical native or readable contracts
   before production cutover. Equal display names do not establish address identity.
   AP13's actual ioBroker tree appearance remains a local check, not agent-verified.
3. Preserve the existing environment values. Remove `NATIVE_DISCOVERY`, `DISCOVER`,
   `HOMEASSISTANT_AUTODISCOVERY`, `TELENOT_DISCOVERY` if present. No replacement enable
   flag is required. Do not recopy `.env.example` over the working `.env`.
4. If the old JS config customized `Connection.panelTrafficTimeoutMs`, translate it
   to `PANEL_TRAFFIC_TIMEOUT_MS`. If it customized `Telenot.COMMAND_SB_STATE_ON`,
   translate it to `COMMAND_SB_STATE_ON`. Both are optional, with unchanged defaults.
   Static position offsets, inversions, locations, types, `alarmState`,
   `alarmStateTopics` and custom sensor topics have no native mapping setting.
5. Update Compose as below; build this branch locally. With Node directly, install
   from `yarn.lock` and run `npm start`. No `src/config` generation/copy is needed.
6. Verify [pending AP12 checks](HARDWARE-CHECKLIST.md), including empty/unknown
   general alarm state, controls, transport recovery, MQTT reconnect and availability.
   Review local ioBroker/automation behavior before relying on the new deployment.
7. Only after consumer migration is verified, consider **manual scoped** retained
   cleanup below. AP12 itself does not delete old static or HA retained topics.

## Your Compose change

Keep your current `env_file: .env`, existing host by-id device, container device
name and numeric group. Remove the configuration volume:

```yaml
services:
    telenot:
        # Keep your existing build/image/deployment settings for this branch.
        env_file:
            - .env
        devices:
            - /dev/serial/by-id/YOUR_EXISTING_DEVICE:/dev/ttyTelenot
        group_add:
            - "20"
        # Remove this old mount (no replacement volume):
        # volumes:
        #     - ./src/config:/app/src/config:ro
```

Keep `SERIAL_TTY_PATH=/dev/ttyTelenot` in `.env`. Do not pass `${VAR}` entries with
empty values in an `environment:` section that override `env_file` unexpectedly.
No source tree mount is needed either. The new Compose example uses the optional
Compose-only `SERIAL_DEVICE_HOST` variable instead of a literal by-id path: set it
only if adopting that example. It is not a new application requirement. Keep GID
20 if that is your working device group; other hosts may require another numeric
GID. For TCP remove `devices` and `group_add`, set `SERIAL_TTY_PATH=` and retain
`TELNETHOST`/`TELNETPORT`.

```sh
docker compose config --quiet
docker compose up -d --build telenot
```

The image no longer copies `.env.example` into `/app/.env`, and copies only named
source paths. Environment variables supplied by Compose remain authoritative.
For rollback, use the privately backed-up Compose/config and old image/commit;
leave the native retained inventory journal intact. Do not run both bridge versions
against the same panel transport simultaneously.

## Environment reference

Application defaults apply when a variable is absent/empty. Existing general
integer options retain `parseInt(value, 10) || default` behavior; the JSON switch
is true **only** for the exact string `true`. A nonempty serial path selects serial.

| Variable | Default / meaning |
| --- | --- |
| `LOGLEVEL` | `debug`; `error`, `warn`, `info`, `verbose`, `debug`. Example uses `info`. Former `discover` level quietly maps to `info`; discovery file logging is removed. |
| `MQTTHOST` | `mqtt://localhost` |
| `MQTTPORT` | `1883` |
| `MQTTUSER`, `MQTTPASSWORD` | Empty |
| `PUBLISHTOPIC` | `telenot/alarm` (native prefix and existing global availability) |
| `COMMANDTOPIC` | `telenot/alarm/command` |
| `STATETOPIC` | `telenot/alarm/state` |
| `USE_JSON_PAYLOAD` | `false`; existing string/JSON handling retained, native scalar leaves always plain strings |
| `TELNETHOST`, `TELNETPORT` | `localhost`, `1234` |
| `SERIAL_TTY_PATH` | Empty (TCP); process/container-visible serial device otherwise |
| `SERIAL_BAUDRATE` | `9600` |
| `PANEL_TRAFFIC_TIMEOUT_MS` | Optional replacement for old JS timeout; `60000`, positive finite milliseconds. Also per-address freshness. No scheduler changes. |
| `COMMAND_SB_STATE_ON` | Optional replacement for old JS command prefix; `680909687301050200`. Retain an existing custom value only; no new action/address inference. |
| `NODE_ENV`, `TZ` | Existing Node/runtime environment, not sensor settings; Compose example uses production/Europe-Berlin. |
| `SERIAL_DEVICE_HOST` | Compose-example-only host mapping variable, ignored by application; not needed with your existing literal by-id mapping |

Removed names: `NATIVE_DISCOVERY` / JS `NativeDiscovery`, `DISCOVER` / JS `Discover`,
`HOMEASSISTANT_AUTODISCOVERY` / JS `homeassistant_autodiscovery`, and the previously
unused `TELENOT_DISCOVERY`. Leftover values produce no warning and have no effect.
There are **no new required application environment variables**. Existing explicitly
configured ports, JSON mode, topics and log levels are not replaced by examples.

## Behavior differences to migrate

- Static sensor topics/payloads and HA configuration publication stop. Their old
  retained values remain on the broker until manually removed. Old regex-based
  event/diagnostic topics (`diagnostics/state`, alarm, intrusion, battery/power,
  flasher/horn, communication and restart) stop; native status/log diagnostics
  continue. This is current state monitoring, not historical event reconstruction.
- The general alarm/control topics keep their configured names and known scalar
  payloads. General alarm state now comes exclusively from fresh verified area-1
  bits 0530–0533. Triggered has priority; otherwise exactly one mode must be active.
  Unknown/stale/inconsistent coverage **clears the retained alarm value with a true
  zero-byte QoS1 payload**. Consumers must treat an empty/absent state as unknown,
  never disarmed. The existing global LWT/availability and per-point validity are
  still required; a process crash cannot atomically clear all retained values.
- `ARM_NIGHT` remains virtual internal arm plus external `armed_night` projection.
  No new commands, retries, multi-area semantics or guessed addresses are added.
  A dormant MQTT fallback now delegates to the same existing `CommandHandler`
  instead of a nonexistent service method. The unused programmatic `addCommand`
  extension is removed; the supported MQTT command set is unchanged.
- Configuration is evaluated after root `.env` loading. Process/container values
  take precedence. Previously the entry point loaded a different `.env` too late
  for configuration imports; direct `npm start` now behaves as documented.
- There are no `discover` file logs/daily rotation or legacy state-format helpers.
  Normal console/error/combined logs and existing info/debug native diagnostics
  remain. At `LOGLEVEL=info`, completed traffic remains quiet.

## Optional manual retained cleanup

Stop the old publisher, back up its exact topic list privately, and verify every
consumer has migrated. List only the known old installation prefix locally with
your broker client. Never share the output. Choose exact topic names from the old
config/retained listing; do not guess slugs, addresses or entity IDs. The old HA
module used `homeassistant/binary_sensor/telenot/<entityId>/config`; verify each
actual retained path and that it belongs to this installation.

For **one reviewed exact old topic at a time**, using your broker authentication:

```sh
mosquitto_pub -h BROKER -t 'EXACT_OLD_SENSOR_TOPIC' -q 1 -r -n
mosquitto_pub -h BROKER -t 'homeassistant/binary_sensor/telenot/EXACT_OLD_ENTITY_ID/config' -q 1 -r -n
```

`-n` sends zero bytes. Do not publish the literal placeholders; do not use a wildcard
or bulk-clear shared prefixes. Do not clear `<publishTopic>/native/#`, its inventory,
readable journal, current general state, command or global availability topics.
Those belong to the current runtime and its conservative cleanup transactions.
AP12 did not relax F16. Subsequent [F3/F6 follow-ups](REVIEW-FOLLOWUPS.md) permit
only explicitly proven-empty historical namespace/addresses after completed
collection; unobserved/conflicting addresses remain protected. Broker retained deletion does not necessarily delete existing
ioBroker objects or user automations: handle those manually after verification.


## Subsequent PR #2 follow-up impact

No newly required environment variables or static config. Existing MQTT leaf paths,
German groups, control payloads and serial/TCP selection remain. The short-lived
MQTT 5 reader uses the existing broker settings and requires QoS 1 access to the
exact inventory. The ordered-broker fallback also uses `native/_recovery`.
For ioBroker server mode, enable **Publish states on subscribe**. Upgrade the bridge
without deleting the existing retained inventory.
See [broker guarantees/limits](REVIEW-FOLLOWUPS.md), including verification required
for other broker implementations. Do not manually clear inventory to bypass a
recovery diagnostic. Optional validated namespace-history fields extend schema 1;
old journals are accepted conservatively. Individually proven-empty historical
namespaces can now retire after collection; unobserved/conflicting addresses cannot.
Failed acquisition may make two bounded recovery collections, without repeating
successful scans merely because global coverage is partial or names timed out.

Consumers must reject stale/unknown effective state using global availability,
MQTT connectivity and native validity/generation. ioBroker requires corresponding
consumer script/automation; see the F9 pseudocode. A raw retained ON/OFF or valid=true
is last-reported data and does not clear itself on abrupt bridge exit. Nonretained
command publication is required; retained subscription/reconnect command deliveries
are rejected without changing the supported command set.

The subsequent [readable bypass migration](READABLE-MQTT.md#retained-lifecycle-renames-and-availability)
may retire exact journaled standalone bypass leaves whose protocol pairs already
have a readable `Gesperrt` projection. Update consumer references to the paired
leaf where applicable. ioBroker may retain empty objects after broker cleanup.

The area-1 readable folder can move from `Bereich_1` to a corroborated panel
name with suffix `__0001`. Update consumers of moved status leaves to the new
folder. The journal migrates exact obsolete readable leaves after acknowledging
their replacements. Technical addresses and metadata retain their existing
contract. See [readable tree and migration behavior](READABLE-MQTT.md).
