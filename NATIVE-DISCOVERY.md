# Native complex 400 discovery

Native discovery reads occupancy, panel names and current cyclic status directly
from the GMS stream. It requires no static sensor addresses. Enable it with
`NATIVE_DISCOVERY=true`; it is disabled by default. `DISCOVER` still controls the
existing discovery logging, and `HOMEASSISTANT_AUTODISCOVERY` still controls the
existing static Home Assistant discovery. Neither flag enables native discovery.

Existing installations can keep their configuration and enable the new flag.
Static sensor topics, payloads, Home Assistant definitions, alarm/control topics
and virtual night mode remain supported. Keep legacy configuration during the
hardware verification and migration period. No legacy configuration is removed.
Native discovery does not create Home Assistant entities or enable output control.

For a new native-only installation, copy `src/config-example/native-config.mjs`
to `src/config/config.mjs` and configure the existing MQTT and serial/TCP environment
variables. This example has no location imports or `Telenot` section. Export
`NATIVE_DISCOVERY=true` in the process environment before starting. The normal
configuration example also exposes `NativeDiscovery`. A configured serial path
selects serial; otherwise the existing TCP converter transport is used.

## Wire behavior

`FrameDecoder` validates the variable FT1.2 frame, checksum and terminator. The
native parser then walks records after C/A, using payload LEN + 2 per record and
excluding checksum/end. Known records are length checked; unknown records remain
length delimited. Unknown control functions receive an ACK and a diagnostic.
ACK/NAK do not open discovery send slots and receive no native ACK in return.
Malformed record sequences receive an ACK without updating native state.

Only a genuine SEND_NORM poll without records can transmit a discovery query.
The query replaces that poll's ACK. A normal status telegram is ACKed and never
opens a discovery send slot. This corrects the older reference documentation's
suggestion to send after status. Every native write, including ACKs and existing
controls, goes through the same transmit coordinator. Controls keep their existing
immediate-send behavior and reserve a four-second response window. Discovery is
suspended during that window. Mutating controls gain no automatic retries.

There is one discovery request outstanding. Occupancy uses the byte-exact query
`680909687302051000000071241F16`, accepting input (0x71) and output (0x72) blocks
from that request. Each attempt collects multiple blocks for four seconds; at most
three attempts are sent. Text queries use extension 0x73 and query type 0x0C, with
one retry after a four-second timeout. A bounded 250 ms backoff and every send are
driven by subsequent genuine panel polls. There is no extra wire polling timer.
Consequently elapsed scan time depends on actual panel poll intervals.

A text response must contain a matching pending 0x0C address/extension/namespace
and then 0x54 in the same frame. 0x50 time records may intervene. Other records
break the association, and frames containing spontaneous messages or errors cannot
supply a name. A bare 0x11 error has no query address: it is diagnosed, never used
to finish a request. This includes 0x18/0x19 errors, so their occupied points remain
in inventory and eventually carry `nameStatus: "timeout"`. Delayed replies for
other addresses, duplicates after completion, and replies outside the pending
window are ignored.

HD44780 bytes E1/EF/F5/E2 decode to ä/ö/ü/ß. Printable ASCII is preserved; other
bytes become `?`. Padding is trimmed and raw name bytes remain hex in `rawName`.
Blank text yields `name: null, nameStatus: "blank"`. Timeouts and duplicate names
retain their own address topics. There are no generated names or name slugs.

## Namespaces and current state

Addresses are `(high << 8) | low`; block bits are LSB first from the base address.
A zero occupancy bit means occupied. Only extensions 0x01/0x02 are cyclic state;
a zero cyclic bit means active/ON. Occupancy never overwrites live state.

Supported occupancy blocks use device 0. Output addresses must be 0x0500–0x077F.
The public cyclic input fixture uses device 0x10; the native implementation
explicitly accepts that complex input representation and device 0. Output status
uses device 0. Text responses accept only the reference's area/device byte 1 or
0. Other namespaces are diagnosed instead of folded into these addresses. An
occupied input/output address collision produces `unsupported_overlap`, no valid
state, and prevents authoritative deletion. Broader namespace semantics require
additional captures.

Protocol kinds are `input`, `output`, `system_status`, `detection_area_status`
(0x0570–0x05EF), and `detection_area_bypass` (0x05F0–0x066F). The full system-status
window is 0x0530–0x066F. No detector type is inferred from a name. Area/MB metadata
comes from the matching 0x0C response and remains nullable.

All accepted cyclic blocks are tracked from the first frame, independently of
scan progress. Newly occupied points immediately use the latest observed value,
even before their name is known. Missing/expired coverage yields `state: null`,
`rawBit: null`, `active: null`, `valid: false`. Each address has its own coverage
deadline and generation. One address's traffic cannot keep another address fresh.
The configured `Connection.panelTrafficTimeoutMs` (default 60000) also bounds
per-address freshness. No historical event reconstruction is attempted.

Without static alarm mappings, the existing alarm state topic is derived only
from verified area-1 cyclic output bits: 0x0530 disarmed, 0x0531 home, 0x0532 away,
0x0533 alarm. Alarm takes priority; otherwise exactly one mode must be active.
Missing/conflicting coverage leaves the alarm state unknown internally. The
existing scalar topic is not assigned a fabricated default; use availability
and native validity. Home mode still maps through virtual night mode, and a
verified disarmed state resets virtual mode. Static alarm mappings retain their
existing behavior. Readiness addresses 0x0535/0x0536 are ordinary discovered points;
no multi-area stride or semantics are inferred, and controls keep their existing
addressing and authorization behavior.

## MQTT contract

All native topics live under the configured `<publishTopic>/native/`, use retained
QoS 1 JSON, and publish only changed payloads:

| Suffix | Payload |
| --- | --- |
| `inventory` | `schema: 1`, `panel: "complex400"`, exact `scope`, generation, validity, all occupied `points`, and `cleanupAddresses` journal. Point entries contain metadata, not dynamic state. |
| `discovery` | Phase (`occupancy`, `names`, `complete`), `scanComplete`, `occupancyAuthoritative`, attempts, point count, and coverage counts/conflicts. |
| `status` | Generation, panel `live`, `scanComplete`, and separate `stateSync`. State sync requires input/output coverage and valid state for every discovered point. |
| `points/XXXX/state` | Stable uppercase four-digit hex address, e.g. `points/0007/state`. Numeric `address`, `addressHex`, nullable name, `nameStatus`, protocol `kind`, nullable area/MB/raw name metadata, `state: "ON"/"OFF"/null`, raw bit 0/1/null, active boolean/null, validity and generation. |

`scanComplete` means the bounded scan and name attempts finished; it does not
assert complete occupancy coverage or synchronized state. A partial scan can
finish with valid live points and `occupancyAuthoritative: false`. Unknown state
is never synthesized from occupancy or an alarm event. Inventory metadata changes
when names arrive; ordinary bit changes update only point state and relevant status.

MQTT reconnect replays the latest cached inventory/state without GMS rediscovery.
Connection epochs and publication identity reject stale callbacks. The retained
publication map is capped at 70000 entries; transport queues are capped at 128;
address stores and retained cleanup knowledge are bounded by the 16-bit address
space. MQTT publications never hold the panel response path. Panel restart,
transport disconnect and liveness timeout invalidate scan/state generations,
replace old state with invalid/null payloads and start a fresh scan when traffic
resumes. There is a four-second quiet window after invalidation. Successful scans
are not periodically repeated.

## Retained cleanup and coverage limits

The bridge subscribes to its exact retained native inventory before replacing it.
A bounded one-second startup read does not block the wire; late retained deliveries
are still merged. Only schema 1, complex400, the exact topic scope, and valid numeric
16-bit addresses with matching hex encoding are accepted. Prior-process point
states are invalidated until current coverage exists. Arbitrary retained topic
strings are never trusted for deletion.

Receiving both extensions does **not** prove complete coverage. Coverage is counted
per address across all blocks. The reference establishes the output window
0x0500–0x077F (640 bits), but does not establish a complete input ceiling. Therefore
this implementation requires coverage of all 65536 input bits and the entire
verified output window, without contradictory bits or namespace conflicts, before
marking occupancy authoritative. This is deliberately conservative: real panels
may send smaller ranges, in which case discovery works but retained deletion stays
disabled. There is no guessed input ceiling or administrator override that silently
turns partial coverage into proof. Hardware captures are needed to justify a tighter
complete input profile.

Cleanup requires an authoritative completed scan. The retained inventory first
journals every removed address in `cleanupAddresses`. After its QoS1 acknowledgment,
removed point topics are cleared with **true zero-byte Buffer payloads**, sequentially.
Only after those acknowledgments is the final inventory committed with an empty
journal. Interruption retains deletion knowledge for the next process. Partial
scans preserve that journal and never delete retained point topics. JSON payload
mode leaves zero-byte Buffer tombstones intact. Invalidating a panel generation
also removes owned in-flight QoS1 packets from MQTT.js's outgoing replay store.
Already transmitted broker messages cannot be retracted; current invalidation
payloads supersede them.

## Verification and remaining uncertainty

Protocol reference: https://github.com/carhensi/telenot-esp-bridge at commit
`694742d1bbbedefaa666b26161ed5a92ae17d955`, especially protocol record/command/frame,
core discovery/profile/lib, app runtime, reference telegram tests and
`docs/GMS-COVERAGE.md`. Public telegram fixtures in `tests/fixtures/gms.json` are
transcribed from those reference tests. Additional scan/status frames in tests are
synthetic and clearly constructed separately. No private captures are included.

Tests cover byte-exact query encoding; every reference-frame split; coalescing and
framing corruption; typed/unknown/truncated records; occupancy polarity and full
multi-block coverage proof; naming mismatches, duplicate/blank names and timeouts;
spontaneous alarms and ambiguous errors; early/changing/expired cyclic state;
control preemption and bounded attempts; MQTT reconnect and stale callbacks;
retained scope validation, zero-byte clearing and interrupted cleanup; panel reset;
hung transport writes; serial/TCP adapters and shutdown; and all existing tests.
Run `npm test -- --runInBand` and `npm run lint`.

No hardware verification is claimed. Full real scan coverage, poll/response timing,
namespace/device representations beyond the public fixtures, and multi-area status
need real captures. GMS has no transaction or generation ID: a very late identical
reply for the same address after a new request cannot be distinguished on the wire.
Pending address checks, generation invalidation and the quiet window reject known
stale cases but do not invent an unavailable protocol identity. Keep the legacy
mapping until the actual installation and migration have been verified.

## F16 coverage evidence

The reference at the pinned commit does not prove a complete complex400 occupancy
extent. `telenot-core/src/discovery.rs::belegt_complete` checks only whether both
extensions were received. `profile.rs::COMPLEX400` defines the 0x0500..0x0780 output
address window and status subranges; these are semantic address bounds, not a
promise that an occupancy response covers every address in that window. The GMS
coverage document explicitly leaves the full scan address space unverified. The
record layer supplies a base and variable-length bytes without an end-of-scan or
total-length field. Thus repeated responses or a quiet timeout do not prove the
absence of further blocks. The deletion gate is unchanged.

A returned count such as 544 input bits or 480 output bits describes one observed
union of ranges. It is neither the maximum protocol address nor a universal panel
size. `native/discovery` now adds `coverage.returned` and `coverage.accepted`, each
with input/output `bits`, inclusive hex `ranges`, and `rangesTruncated`. Returned
coverage includes the whole supported-device response; accepted output coverage
is restricted to the existing verified output window. Lists are capped at 32
ranges; individual debug headers remain available for investigating gaps.

For the minimal raw evidence, run one normal scan with `LOGLEVEL=debug` and retain
only lines containing `Native coverage block:`. Each line contains the generation,
request attempt, device, extension, base, byte length, inclusive end and whether the
namespace was accepted. It contains no names, identifiers, status bytes, or occupied
bit values. Keep all blocks from all three attempts, including repeated headers;
this distinguishes split/overlapping responses and delayed blocks. Also retain the
`coverage` section of `native/discovery`. Do not share an unfiltered debug log or
inventory: other existing log lines/topics can contain names or sensitive values.
Block headers can establish what this panel returned. Authoritative deletion still
requires independent documentation/captures establishing why that returned extent
is complete for the specific panel/firmware/configuration; do not infer it from
counts, repeated replies, name-query success, or the output address window alone.
