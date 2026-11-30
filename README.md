# Telenot Bridge

A native Node.js MQTT bridge for Telenot complex 400 GMS over local RS232 or a
serial-to-TCP converter. Occupancy, names and current cyclic state are discovered
automatically; no static addresses, location files or local JavaScript configuration
are needed. Technical JSON, primitive scalar fields and a German names-first
ioBroker tree are always published. Home Assistant autodiscovery and static sensor
management have been removed in AP12.

The panel's RS232 interface must already be configured for GMS by the installer.
This bridge is not a replacement for the alarm panel or a certified alarm interface.

For an existing installation, read [AP12 migration](AP12-MIGRATION.md) **before
cutover**. Old retained static/HA values are not removed automatically. Migrate old
ioBroker/automation dependencies before production cutover. The user verified the
F23 full run and recovery; AP13's actual ioBroker appearance and AP12 deployment
checks remain pending.

## Start from a fresh checkout

Use Node.js 22 (the CI/image target) and the committed Yarn lockfile:

```sh
yarn install --frozen-lockfile
# New installations only; do not overwrite an existing private .env.
test -f .env || cp .env.example .env
# Edit .env with your broker and transport settings.
npm start
```

For TCP, set `SERIAL_TTY_PATH=` and configure `TELNETHOST`/`TELNETPORT`.
For direct serial, set `SERIAL_TTY_PATH` to the device path visible to the process
and `SERIAL_BAUDRATE` (default 9600; 8 data bits, no parity, 1 stop bit).
A nonempty serial path takes priority over TCP. A converter or socat can expose
the existing RS232 stream; the bridge uses plain TCP, not Telnet negotiation.

The central [configuration module](src/config.mjs) loads the checkout-root `.env`
before its consumers. Explicit process/container environment wins. The `.env` file
is optional when all settings are supplied by the process environment. There are
no discovery/HA feature flags and no `src/config` directory to generate or mount.
The [environment reference](AP12-MIGRATION.md#environment-reference) lists defaults,
retained names, removed names and the two optional replacements for old JS settings.

## Docker / Compose

Build the checked-out feature branch rather than assuming an upstream `latest`
image contains it:

```sh
cp docker-compose.yaml.example docker-compose.yaml
# Edit .env and the serial device mapping as needed.
docker compose config --quiet
docker compose up -d --build telenot
```

The example uses `env_file: .env`, a host `/dev/serial/by-id/...` selected by
`SERIAL_DEVICE_HOST`, container path `/dev/ttyTelenot`, and numeric `group_add: "20"`.
Keep your working host by-id path and group; the container user needs permission
for that device. `SERIAL_TTY_PATH=/dev/ttyTelenot` must match the container mapping.
For TCP remove `devices`/`group_add` and leave `SERIAL_TTY_PATH` empty. USB replugging
may require recreating the container's device mapping.

Remove the old `./src/config:/app/src/config:ro` volume. No source/config volume is
needed. Docker uses explicit source copies and a context allowlist: it does not
copy `.env`, private old configuration, captures or host logs, and does not turn
`.env.example` into runtime configuration. Local Node logs are in `src/logs`; the
container also logs to stdout/stderr (`docker compose logs telenot`). No log volume
is required for startup.

## MQTT and controls

The configured `PUBLISHTOPIC` (default `telenot/alarm`) owns native topics:

- `native/points/XXXX/state`: JSON metadata, ON/OFF/null state, validity/generation.
- `native/inputs`, `outputs`, `reporting_areas`, `reporting_area_bypasses`,
  `security_areas`, `system_status`: stable address-based scalar fields.
- `native/events/security_areas/XXXX`: last confirmed alarm set/clear event for
  each panel security area, with a combined JSON payload.
- `native/Lesbar`: German `Meldegruppen`, `Meldebereiche`, `Sicherungsbereiche`,
  `Ausgänge`, final `Unbenannt`; direct ON/OFF/UNKNOWN leaves with name then address.
- `native/inventory`, `discovery`, `status`: metadata/journal, acquisition/coverage,
  and current state synchronization. Completion does not imply deletion authority.

See [native MQTT/protocol limits](NATIVE-DISCOVERY.md) and
[readable tree contract](READABLE-MQTT.md). These native contracts and the AP13
retained journal are unchanged by AP12. Names never determine classification,
addressing or control. Unknown/stale state is never inferred from occupancy.

The [alarm event contract](NATIVE-DISCOVERY.md#security-area-alarm-events) also
describes the [ioBroker OpenHAB compatibility script](examples/iobroker-openhab-compatibility.js)
and explains how to map native data to existing legacy states.

`COMMANDTOPIC` still accepts `DISARM`, `ARM_HOME`, `ARM_AWAY`, `ARM_NIGHT`, `RESET`
for the existing area-1 controls. `ARM_NIGHT` sends the existing internal-arm command
and maps the subsequently verified home state to `armed_night`; it adds no panel
mode/action. Disarm resets virtual mode. The existing command encoder, serial/TCP
writes, control priority and retry behavior are preserved. `STATETOPIC` still emits
`disarmed`, `armed_home`, `armed_away`, `armed_night`, `triggered`. AP12 clears that
retained topic with a true zero-byte payload if verified area-1 coverage is missing,
stale or inconsistent; consumers must handle an empty/absent state as unknown.
Only confirmed 0530–0533 cyclic bits produce the general alarm state. Historical
messages no longer override it; no static alarm mapping or multi-area guess remains.
Publishing to the base publish topic still requests the current general alarm state.

Global `<publishTopic>/status` is retained `online`/`offline` with an offline LWT.
Only supported semantic panel communication makes it online; framing/checksum
success or unknown/unsupported-only records do not. A broker connection alone does not.
`PANEL_TRAFFIC_TIMEOUT_MS` defaults to 60000 and also bounds per-address freshness.
Global availability cannot replace per-point validity. ioBroker consumers need a
script/automation combining MQTT connection, global LWT availability, individual
validity and native generation; raw browsable leaves do not implement that rule.
See [F9 consumer pseudocode and limits](REVIEW-FOLLOWUPS.md#f9-consumer-availability-and-iobroker-requirements). After an abrupt bridge/network
loss, consumers must honor availability and their own broker connectivity before
using retained values. MQTT reconnect does not start a GMS scan. Graceful shutdown
publishes offline and closes the serial/TCP handle and timers.

## Validation and hardware checks

```sh
npm test -- --runInBand
npm run lint
git diff --check
```

Tests use public reference vectors and anonymous synthetic data, with no local
configuration or hardware. See [AP12 validation/self-check](AP12-REVIEW.md) for the
removed/rewritten-test ledger and remaining risks. The
[hardware checklist](HARDWARE-CHECKLIST.md) includes exact filtered diagnostic
commands and pending AP12/AP13 checks. Never share unfiltered logs, panel names,
inventory dumps or captures.

Protocol work references [carhensi/telenot-esp-bridge](https://github.com/carhensi/telenot-esp-bridge).
Thanks to Michel Munzert for the initial application that inspired this project.
Licensed under the [ISC License](LICENSE).

MQTT command publishers must use **nonretained** publications. Retained deliveries
(replays on subscription/reconnect) are rejected before command dispatch. MQTT
3.1.1 can deliver a newly published retained command to an existing subscriber
with `retain=false`; the bridge cannot detect that publisher-side misuse. Remove
any old retained command manually using your reviewed exact command topic, and
configure command publishers never to retain commands.


PR #2 [F1–F9 implementation/verification notes](REVIEW-FOLLOWUPS.md) describe the
retained-journal recovery barrier, broker ordering requirement/ACLs, connected retry,
per-address absence proof, conflict quarantine, bounded acquisition recovery and
cached state work. No new environment variables. Recovery uses a temporary
MQTT 5 reader and the existing inventory. The internal `native/_recovery` topic
is reserved for the ordered-broker fallback. ioBroker normally replies directly
when **Publish states on subscribe** is enabled. See the recovery notes for broker limits.
