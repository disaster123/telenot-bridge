# Native complex 400 discovery

Native discovery reads occupancy, panel names and current cyclic status directly
from GMS and is always enabled. No static addresses or local JS configuration are
needed. Configure existing MQTT and serial/TCP environment variables in root `.env`
or the process environment. A nonempty `SERIAL_TTY_PATH` selects serial; otherwise
TCP is used. Technical JSON/scalars and the German readable projection are emitted
in parallel, with no new control path.

AP12 removes static sensor management and Home Assistant autodiscovery. Old flags
are silently ignored, including `NATIVE_DISCOVERY=false`. Existing installations
must follow [AP12 migration](AP12-MIGRATION.md) before production cutover. No old
static/HA retained topics are automatically deleted. Controls and virtual night
mode remain; the native MQTT contract and conservative deletion gate are unchanged.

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
from that request. Each attempt collects multiple blocks until a four-second quiet window; at most
three attempts are sent, with a twelve-second collection cap per attempt. Both
well-formed namespaces can complete acquisition after quiet on the first attempt
without establishing authoritative deletion coverage. Text queries use extension 0x73 and query type 0x0C, with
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
scan progress. Newly occupied points use the latest observed value as soon as
their paths are journaled, even before their name is known. Missing/expired or conflicting occupancy coverage yields `state: null`,
`rawBit: null`, `active: null`, `valid: false`. Each address has its own coverage
deadline and generation. One address's traffic cannot keep another address fresh.
The configured `PANEL_TRAFFIC_TIMEOUT_MS` (default 60000) also bounds
per-address freshness. No historical event reconstruction is attempted.

The existing alarm state topic is derived only from verified area-1 cyclic output bits: 0x0530 disarmed, 0x0531 home, 0x0532 away,
0x0533 alarm. Alarm takes priority; otherwise exactly one mode must be active.
Missing/conflicting coverage leaves the alarm state unknown internally. The
existing scalar topic is cleared with a true zero-byte retained QoS1 payload;
consumers must treat an empty/absent value as unknown, and use availability
and native validity. Home mode still maps through virtual night mode, and a
verified disarmed state resets virtual mode. Readiness addresses 0x0535/0x0536
are ordinary discovered points;
no multi-area stride or semantics are inferred, and controls keep their existing
addressing and authorization behavior.

## MQTT contract

The existing JSON topics under the configured `<publishTopic>/native/` retain
QoS 1 and publish only changed payloads:

| Suffix | Payload |
| --- | --- |
| `inventory` | `schema: 1`, `panel: "complex400"`, exact `scope`, generation, validity, all occupied `points`, and `cleanupAddresses` journal. Point entries contain metadata, not dynamic state. |
| `discovery` | Phase (`occupancy`, `names`, `complete`), `scanComplete`, `occupancyAuthoritative`, attempts, point count, and coverage counts/conflicts. |
| `status` | Generation, panel `live`, `scanComplete`, and separate `stateSync`. State sync requires fresh panel observations and technical publication eligibility. |
| `points/XXXX/state` | Stable uppercase four-digit hex address, e.g. `points/0007/state`. Numeric `address`, `addressHex`, nullable name, `nameStatus`, protocol `kind`, nullable area/MB/raw name metadata, `state: "ON"/"OFF"/null`, raw bit 0/1/null, active boolean/null, validity and generation. |

`scanComplete` means the bounded scan and name attempts finished; it does not
assert complete occupancy coverage or synchronized state. A partial scan can
finish with valid live points and `occupancyAuthoritative: false`. Unknown state
is never synthesized from occupancy or an alarm event. Inventory metadata changes
when names arrive; ordinary bit changes update only point state and relevant status.

`stateSync` requires a live panel, a finished scan, input and output coverage,
and fresh valid state for every discovered point in the current generation. It
also requires journal recovery on the current MQTT connection and durable
identities for every current technical JSON address, namespace and applicable
scalar profile. A scan that found zero points can meet these requirements if
both namespaces returned coverage. State sync describes eligibility to publish
the technical state. Individual publications may still be queued, in flight
or retrying. Consumers must still use global LWT availability, their own broker
connection and individual point validity.

MQTT reconnect recovers the journal and rebuilds point state from current
observations without GMS rediscovery.
Connection epochs and publication identity reject stale callbacks. The retained
publication map is capped at 650000 entries (including scalar/readable fields); transport queues are capped at 128;
address stores and retained cleanup knowledge are bounded by the 16-bit address
space. MQTT publications never hold the panel response path. Panel restart,
transport disconnect and liveness timeout invalidate scan/state generations,
replace old state with invalid/null payloads and start a fresh scan when traffic
resumes. There is a four-second quiet window after invalidation. Successful scans
are not periodically repeated. Genuinely missing/conflicted occupancy can receive
two bounded event-driven recovery collections after 30/60-second backoff; coherent
partial global coverage and stable text timeouts do not trigger recovery. See
[F5 limits and safe status pause](REVIEW-FOLLOWUPS.md).

## Retained cleanup and coverage limits

The bridge subscribes to its exact retained native inventory before replacing it.
Journal recovery never treats a timeout or SUBACK as absence proof. Before any
inventory or point-topic publication, a temporary MQTT 5 reader must confirm
the exact retained inventory at QoS 1 or verify ordered broker replay. New
technical and readable paths also wait for acknowledgment of the same retained
inventory. MQTT reconnect repeats recovery. Panel traffic and state ingestion
continue during recovery. See [journal guarantees and broker limits](REVIEW-FOLLOWUPS.md).

Receiving both extensions does **not** prove complete coverage. Coverage is counted
per address across all blocks. The reference establishes the output window
0x0500–0x077F (640 bits), but does not establish a complete input ceiling. Therefore
this implementation requires coverage of all 65536 input bits and the entire
verified output window, without contradictory bits or namespace conflicts, before
marking occupancy authoritative. This is deliberately conservative: real panels
may send smaller ranges. F3 now permits individually proven-empty addresses to
retire without claiming global authority; unobserved addresses remain protected. There is no guessed input ceiling or administrator override that silently
turns partial coverage into proof. Hardware captures are needed to justify a tighter
complete input profile.

Cleanup requires a completed bounded collection and explicit conflict-free absence
proof for each historical namespace/address (or the stronger global proof).
Unobserved/unsupported/conflicting addresses remain journaled. Shared JSON addresses
are protected while a counterpart is current; ambiguous old namespace history needs
all relevant supported namespaces proven empty. Technical scalar/readable paths
may retire independently for an explicitly empty historical namespace. See
[F3/F6 scope and additive namespace journal](REVIEW-FOLLOWUPS.md).

The inventory first journals old paths/addresses, then ACKs replacements where
applicable, then clears exact retired topics using true zero-byte Buffer payloads,
and only then commits the reduced journal. Partial global coverage never licenses
deletion of unobserved addresses. JSON mode preserves zero-byte tombstones.
Invalidation removes owned in-flight QoS1 packets from MQTT.js replay; messages
already transmitted cannot be retracted and current invalidation supersedes them.

## Security area alarm events

Under `<PUBLISHTOPIC>/native/events/security_areas/XXXX/`, `XXXX` is the
four-digit uppercase hex security area number from the telegram
(e.g. `0001`). These are the MQTT topic suffixes and payloads.

| Topic suffix | Payload | MQTT delivery |
| --- | --- | --- |
| `alarm_contact` | Panel contact text, e.g. `MA-MG02` | Retained, QoS 1 |
| `alarm_set_clear` | `ON` for set (0x22), `OFF` for clear/withdrawal (0xA2) | Retained, QoS 1 |
| `alarm_datetime` | Panel-local `YYYY-MM-DDTHH:mm:ss` | Retained, QoS 1 |
| `alarm_event` | Combined JSON with all three fields plus `area`, `contact_address` and `event_id` | Retained, QoS 1 |
| `alarm_clear_live` | Combined clear JSON plus `received_at_ms`, the bridge's actual Unix receipt time in milliseconds | Nonretained, QoS 0, best effort |

Use `alarm_event` when the fields must come from the same telegram. The three
scalar topics are independently published and can arrive at different times.
For the public set capture the combined payload has this shape (digest abbreviated).

```json
{
  "area": "0001",
  "contact_address": "0001",
  "alarm_contact": "MA-MG02",
  "alarm_set_clear": "ON",
  "alarm_datetime": "2005-03-08T10:16:50",
  "event_id": "…"
}
```

The SmartHome/J binding's [classifier and SBStateMessage parser](https://github.com/smarthomej/addons/tree/f6c95e4f0aba768f9422cff1325a31b31b72c6dc/bundles/org.smarthomej.binding.telenot/src/main/java/org/smarthomej/binding/telenot/internal/protocol)
and [bridge and SB handlers](https://github.com/smarthomej/addons/tree/f6c95e4f0aba768f9422cff1325a31b31b72c6dc/bundles/org.smarthomej.binding.telenot/src/main/java/org/smarthomej/binding/telenot/internal/handler)
select a checked FT1.2 `68 2C 2C 68 73 02` frame starting with
`05 02 <area> <contact high> <contact low> 01 <22|A2>`. The
[pinned GMS reference capture](https://github.com/carhensi/telenot-esp-bridge/blob/694742d1bbbedefaa666b26161ed5a92ae17d955/crates/telenot-protocol/tests/reference_telegrams.rs)
confirms the ordered follow-on records `07 50` (binary panel date/time),
`10 54` (16-byte text) and `06 56` (six-byte identification). The bridge
requires this full layout and a valid calendar date. Arming, disarming,
restart, other spontaneous messages and cyclic bits cannot produce these events.

The timestamp follows the binding's 2000s calendar interpretation with a
zero-padded year. The seven date bytes are read as binary year, unused byte,
month, day, hour, minute, second. The second byte is skipped as in
`SBStateMessage`. The telegram supplies no verified timezone or UTC offset.
The panel clock may be set incorrectly. Contact text uses the bridge's existing
GMS text decoding and padding trim. The framed text ends before the next record
length byte, which the original OpenHAB substring included. An all-space contact
remains 16 spaces so a zero-byte MQTT payload cannot delete its retained value.

The retained topics are the last confirmed event observed per area. They can
remain present through panel restart, bridge restart and broker reconnect. A
running bridge can republish the latest snapshot after a broker reconnect,
including an event received during the MQTT outage. A process restart relies on
broker persistence. There is no event-history log or backfill. The stable
`event_id` is a lowercase SHA-256 digest of the decoded area, contact address,
contact text, transition and panel timestamp. The bridge keeps the 256 most
recently accepted event IDs per area in memory and suppresses repeats in that
window, including across panel transport reconnects. There is no verified panel
event sequence number.
Identical events within the same panel second are indistinguishable when all
decoded fields match. A panel retransmission after a bridge process restart can
look like a new arrival.

The bridge publishes `alarm_clear_live` only for a clear received with an active
MQTT connection and dispatched on the same connection within ten seconds. It
does not queue or replay that topic after a disconnect. Use the combined retained
snapshot for history after an outage. Brokers or adapters can store nonretained
values locally, so consumers should also guard live actions against duplicates and
old receipts. A missed live clear is intentionally not replayed as a reset.

### ioBroker OpenHAB compatibility

Customize the [example script](examples/iobroker-openhab-compatibility.js)
before pasting it into the ioBroker JavaScript adapter. Set `source` to the
MQTT adapter instance and bridge topic prefix, and `target` to the legacy
prefix. Set `area` to the four-digit security area for events and
`legacySecurityArea` to the corresponding legacy destination prefix. In
`reportingAreas`, enter each legacy stem followed by the native contact and
bypass addresses. In `reportingGroups` and `securityArea`, enter each
legacy stem and its native address. Use the four-digit uppercase address
from the bridge's `native/points/XXXX/state` topic. The destination objects
must already exist in ioBroker.

The script refreshes cyclic destinations on source changes and every five
minutes. A fresh value requires acknowledged, good-quality sources, global
`status=online`, `native.status.live=true`, and a valid ON/OFF point in the
current generation. If a source or gate fails these checks, the script sets
ioBroker quality to `0x02` for existing cyclic states, preserving their
values and acknowledgment flags. Fresh valid data writes an acknowledged
value with quality `0`.

For the configured area, the script initializes and updates
`AlarmContact.status` and `AlarmSetClear.status` from the combined history.
It writes `Resetalarm.status` to `OFF` only on a live clear received after
script start and at most ten seconds old. Keep the bridge and ioBroker host
clocks synchronized for that check. The cyclic refresh never updates the
event destinations. Consumers that need the original panel time should read
it from the combined event.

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
stale cases but do not invent an unavailable protocol identity. The user reports
a full F23 run with 147 valid points and maximum gap 22.505 s; this is installation-
specific evidence, not a universal bound or independent agent hardware test.
AP13 appearance and AP12 cutover checks remain pending.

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
bit values. Keep all blocks from every attempt actually sent (up to three), including repeated headers;
this distinguishes split/overlapping responses and delayed blocks. Also retain the
`coverage` section of `native/discovery`. Do not share an unfiltered debug log or
inventory: other existing log lines/topics can contain names or sensitive values.
Block headers can establish what this panel returned. Authoritative deletion still
requires independent documentation/captures establishing why that returned extent
is complete for the specific panel/firmware/configuration; do not infer it from
counts, repeated replies, name-query success, or the output address window alone.


## F17 ioBroker scalar topics

The existing JSON point topics remain unchanged. In parallel,
native discovery publishes retained QoS1 UTF-8 scalar fields under
`<publishTopic>/native/<group>/XXXX/<field>`. `XXXX` is the same uppercase four-digit
point address used by JSON. No name becomes part of a topic, no manual mapping is
needed, and no scalar topic enables control.

| Group | Protocol-confirmed source |
| --- | --- |
| `inputs` | Occupied input namespace (0x71), cyclic state from 0x01. |
| `reporting_areas` | Occupied output status addresses 0570–05EF. |
| `reporting_area_bypasses` | Separate occupied bypass points 05F0–066F; never folded into another point's name or identity. |
| `security_areas` | Only the verified area-1 block 0530–0537, with one topic per status-bit address. These are status points, not eight different security areas. |
| `system_status` | Other system status at 0538–056F; no inferred area number. |
| `outputs` | Remaining supported occupied outputs at 0500–052F and 0670–077F. |

Every group publishes:

| Field | Exact payload |
| --- | --- |
| `name` | Original decoded panel name, including duplicate names. Null/blank/pending/timed-out names use the nonempty sentinel `UNKNOWN`. |
| `name_status` | `known`, `blank`, `pending`, `timeout`, additive `error`, `unsupported`, or `unknown` during invalidation. This distinguishes a literal panel name `UNKNOWN` from the sentinel. |
| `state` | `ON`, `OFF`, or `UNKNOWN` when state coverage is missing/expired/invalid. |
| `valid` | Lowercase `true` or `false`; validity of this point's `state` only. |

Thus an unnamed point can have `name=UNKNOWN`, `name_status=timeout`, `state=OFF`,
`valid=true`. In ioBroker, consume these payloads directly, comparing `state` to
`ON`/`OFF` and gating it with `valid=true`. Never convert `UNKNOWN` to OFF or use
name availability as state validity. Empty payloads are reserved for authoritative
retained deletion, so a blank name does not silently remove its retained topic.
Scalar fields are explicitly passed through JSON-payload mode without parsing,
JSON wrapping or invalid-JSON warnings, even if a name begins with `{`, `[` or `"`.

`reporting_areas/XXXX` additionally publishes `disabled` (`ON`/`OFF`/`UNKNOWN`)
and `disabled_valid` (`true`/`false`). This is a read-only projection from the
separately discovered, protocol-confirmed occupied bypass point at `XXXX + 0080`.
Both source kinds/extensions must match the verified ranges. Status coverage alone,
matching names, or an address calculation alone cannot confirm the pair. Disabled
validity is independent: the main state may be valid while disabled is unknown,
or disabled may be valid while the main state is unknown. The bypass's original
name/state/validity remain accessible under `reporting_area_bypasses/YYYY` and the
existing JSON point topic.

`security_areas/XXXX` additionally publishes `area=1` and `status_label`:
0530=`disarmed`, 0531=`armed_home`, 0532=`armed_away`, 0533=`alarm`,
0535=`ready_home`, 0536=`ready_away`. Unverified bit meanings at 0534/0537 use
`status_label=UNKNOWN`. These labels describe the bit's protocol meaning; they do
not rename the panel point, summarize the entire area's mode, or infer multi-area
semantics. During invalidation, metadata may also be `UNKNOWN` until rediscovery.

Scalar values are change-only, with the same reconnect replay and generation
invalidation as JSON. The retained inventory adds `scalarPoints`: bounded,
validated numeric address/protocol-group pairs without names or states. This
extends the existing cleanup journal to cover all scalar fields, including a
superseded namespace at the same numeric address. Reset/process restart/partial
scans invalidate such stale scalar values; they do not delete topics. Only the
unchanged authoritative occupancy gate permits zero-byte cleanup. Journal entries
remain until all JSON/scalar tombstones and the final inventory are acknowledged.
Old schema-1 inventories without `scalarPoints` remain readable.

## F18 ACK diagnostics

Normal confirmation ACKs are routine traffic and produce no warning. NAKs,
unsupported control functions and embedded 0x11 errors still use native warning
diagnostics. Error diagnostics contain only the error code and device byte; they
do not resolve an ambiguous query/control transaction or change retry behavior.

## F19 publication log levels

Individual successful MQTT publications log at `debug`; genuine failures remain
errors. Connection changes, controls and scan/gate transitions remain at `info`.
`Native scan:` logs once per phase/generation with counts only. Completed cyclic
traffic does not repeat info summaries. The [hardware checklist](HARDWARE-CHECKLIST.md)
contains count-only diagnostic commands.

## F21 typed record routing (sole path after AP12)

Validated records are routed individually through the typed decoder. Occupancy,
name, time, identification, query and error records do not produce raw `INVALID`
or `Unknown Message Type` logs. Unknown types, malformed records and unsupported
namespaces remain diagnosed without dumping names or state bytes. Mixed/split
cyclic blocks update only their actual covered addresses. AP12 removes the former
legacy regex classifier and static-offset translation; no regex event can override
verified cyclic alarm state.

## F22 explicit panel errors versus unanswered name queries

The pinned reference `record.rs::FehlerCode` calls 0x19 `NichtBelegt` (not occupied)
and 0x18 `FunktionNichtMoeglich` (function not possible). Its helper groups both as
`is_not_occupied`, and complex runtime advances a name request on either bare error.
That convenience is not proof that an occupied point disappeared, nor proof of
which query produced an unaddressed error. The core separately handles delayed
command errors (documented on hiplex) for two poll cycles after acknowledgment.
Do not infer a sensor's absence or a broken state value from a name-query error.

Node now counts explicit unaddressed panel errors separately from terminal name
query timeouts. `Native scan:` summaries add `name_errors`, `unattributed_errors`
and `name_timeouts`. An error is attributed only to a live, non-aborted, exclusive
pending text request when the same clean data frame also contains exactly one
matching address/extension/device area record or matching text-query echo. An
attributed negative reply ends that request with additive `nameStatus: "error"`;
scalar `name_status=error` uses existing topics and error codes stay in diagnostics.
It never deletes the occupied point or changes cyclic-state validity. No extra
scalar fields or topics are introduced.

A bare 0x11 carries only device and code. Even an otherwise exclusive pending slot
cannot distinguish a late reply to a preceding query/control, so Node deliberately
does not assign bare errors to addresses. They produce count-only diagnostics such
as `unattributed-panel-error code=19 meaning=NichtBelegt context=pending-text`.
The pending query retains its bounded retry and may later end in `timeout`; those
are unanswered/correlation timeouts, not a claim that no explicit error was seen.
Late, aborted, ACK-embedded, mismatched and mixed spontaneous/unknown error frames
cannot resolve another request. No additional retry of a control is introduced.

## F23 regular traffic during discovery

The Node freshness mechanism is per-address: only accepted 0x24 extension 01/02
blocks refresh an address timestamp, and the existing 60000 ms default expires it.
Names, occupancy, ACKs and other frames keep link liveness active but never refresh
those timestamps. The former legacy INVALID logs could not explain native state
expiry; AP12 removes that classifier entirely. A long
scan can therefore be live while every point becomes invalid if regular blocks
stop arriving (or arrive in an unsupported namespace). Later regular blocks restore
validity event by event without another scan.

The pinned Rust reference has the same separation: `Core::apply_block_status`
updates `sensor_seen` only for cyclic status, while `on_tick` expires configured
sensors against its shorter `SERIAL_DEADLINE_MS` (three observed 3 s polls).
`note_alive` on other frames is not sensor freshness. `Runtime::feed/advance_scan`
can replace each ready SEND_NORM with another query; it has no explicit reservation
for a regular poll between fast replies. Its comment estimates roughly 6.5 seconds
per queried address, not a guaranteed response deadline or a guarantee of fresh
state throughout a scan. Node does not copy its implicit scheduling assumptions.

An event-driven panel model reproduces the failure: when each query slot returns
text and withholds cyclic blocks, the old greedy selection keeps the link live but
all seeded states expire at the unchanged freshness deadline. That is consistent
with an all-invalid scan completion followed by later valid exports. It does not
prove why this particular panel withheld/did not deliver accepted regular blocks;
the new cadence diagnostics are needed to distinguish that from namespace or
coverage gaps on hardware.

The transmit coordinator now reserves the next genuine SEND_NORM as ACK-only after
every discovery query. A status-frame ACK is not a substitute for this reserved
poll. Timeouts and acquisition progress still advance on these polls without
transmitting another query. With healthy polls, bounded replies/retries and no
unbounded stream of controls, neither side can monopolize the available slots:
ready discovery uses at most alternate polls and regular traffic always receives
an opportunity. Controls retain their existing immediate send, arbitration and
no-additional-retry semantics. No status query, extra wire timer, longer freshness
timeout, occupancy-derived state or stale-valid override is introduced. The panel
must actually return fresh cyclic blocks; a missing stream still expires safely.

`Native traffic:` is a count-only diagnostic, at most once per 30 seconds per
generation. It is info during acquisition, including a single trailing update,
and debug after completion with no trailing summary timer (see F25 below).
It reports input/output accepted regular-block counts, last ages, most recent and
maximum gaps, selected ACK/query poll counts, and valid/total point counts. It has
no names, addresses or bit values. Generation changes reset these counters. The
bounded diagnostic timer performs no panel I/O and is cleared on reset/shutdown.
No MQTT topic/field contract is changed by these diagnostics.

Anonymous TCP and serial panel-model tests run long naming scans with a 3.2 s poll
and 100 ms synthetic reply delay, withholding status in query slots and returning
it in ACK-only slots. They cover state changes during naming, reproduced expiry
under the former selection policy, genuine fresh recovery, restart/disconnect,
bounded progression, diagnostics rate limiting and no timer leaks. The single-ACK reservation was insufficient on hardware; the adaptive gate
below supersedes that selection policy. The user subsequently verified a full F23
run and recovery; this does not establish universal panel timing. Reserving regular slots can lengthen naming; protecting truthful state
validity takes precedence over maximizing query throughput.


## F24 acquisition completion and conservative deletion

`Discovery::advance` now treats a successful collection differently from proof of
address-space completeness. An outstanding occupancy attempt must receive both
nonempty, well-formed, supported-device 0x71 and 0x72 namespaces, with no accumulated
occupancy conflict, and then four seconds of quiet after its last accepted block.
That suffices to advance to names. Accepted split or duplicate blocks extend the
quiet window; the per-attempt collection deadline is capped at twelve seconds so
a never-quiet stream cannot stall the bounded scan indefinitely. Missing,
unsupported or conflicting responses retain up to three attempts. Exhaustion still
preserves the partial occupied inventory and performs bounded naming. No particular
base, response length, count or installation-specific layout is a completion rule.

This follows the reference's distinction imperfectly but conservatively:
`core/discovery.rs::belegt_complete` detects presence of both namespaces (not full
coverage); complex runtime queues every occupied text query after that condition.
The hiplex path additionally waits four seconds after its last input block. Node
uses an explicit quiet collection window for complex too, to collect split blocks,
and adds an absolute collection cap. This is an acquisition scheduling rule, not
an inferred complex400 protocol terminator. `scanComplete` still means bounded
acquisition/naming finished, possibly partial; `occupancyAuthoritative` still comes
from the unchanged conservative F16 coverage proof. MQTT fields/topics, the
journal and the no-deletion-after-partial rule are unchanged.

The known 0x80 reporting/bypass address offset proves a status relationship, not
identity of names, 0x0C area metadata or all supported point semantics. The reference
stores names by individual address and queries every occupied address; it supplies
no universal text/metadata alias guarantee. Node therefore keeps separate name
requests for reporting areas, bypass points and every other occupied point, even
when their names happen to match. No name-based deduplication or speculative
metadata reuse is introduced. The safe speedup removes redundant successful
occupancy retries only. F23's regular slots can still lengthen total naming; actual
freshness and timing must be checked on hardware before tuning that tradeoff.

## Adaptive F23 follow-up: bursts followed by actual full refresh

The original single ACK-only reservation is retained, but it is not sufficient
proof that a real complex400 returned cyclic blocks. A panel can require several
consecutive ACK-only poll opportunities. The new gate is evaluated on the genuine
poll path **before** `nextRequest` can create pending work or increment attempts.
`advance` still runs on every poll, and incoming replies/errors are still processed,
so a paused gate cannot leave a blocked pseudo-request or stop deadline handling.
Controls keep their existing priority and immediate-send semantics.

At most three actual text-query transmissions, including retries, form a burst.
Each query still reserves its usual next ACK-only poll. After the third send, no
further name query is permitted until real accepted cyclic input/output coverage
has been received after the most recent query. Every discovered occupied address
must be covered; a fresh heartbeat or one half of a split block is insufficient.
Per-frame receive-order markers also exclude frames already queued before a query,
even if they are processed afterwards. Arrival time, not delayed processing time,
determines observation age. These markers are internal and add no MQTT fields.

An age guard can end a burst sooner: no new name query is allowed when any required
observation is missing or at least `min(panelTrafficTimeoutMs / 3, 20000)` ms old.
The default budget is 20 seconds against the unchanged 60-second validity limit.
Freshness is never extended, and names/occupancy never refresh state. A complete
regular refresh can end a burst early too, allowing progress when normal status
already flows. Occupancy bootstrap remains available with its existing bounded
attempts. After bootstrap, names wait for real status rather than inventing values.

A namespace with occupied points requires fresh coverage of **all** those points.
A namespace with no discovered points is exempt only if the existing conservative
complete namespace coverage proves it empty (65536 input bits or the supported
640-bit output window, all unoccupied and no conflict). Partial empty occupancy is
not absence proof: that namespace still needs a real accepted regular-stream
observation after the barrier and within the age budget. Unknown namespaces are
not silently omitted. This can deliberately pause a panel that supplies neither
such status nor evidence of emptiness.

The gate sends no extra polls/writes and has no retry/logging timer. While waiting,
normal polls receive ACKs, permitting consecutive free opportunities until the
panel actually returns the required blocks. After a reasonable missing-status
window (at least 60 seconds and the configured freshness limit), event-driven,
rate-limited warnings make the safe pause visible. There is no degraded query retry
that could recreate the demonstrated starvation. Controls remain available.
MQTT reconnect does not reset the batch/barrier. Panel restart or transport/liveness
invalidation resets it with the panel generation; controls require a post-control
refresh before more names. A permanently absent regular stream can leave naming
paused indefinitely, with truthful unknown/invalid states and explicit diagnostics.

`Native gate:` reports only counts/ages: `event=paused/resumed/waiting/refreshed`,
reason, current batch, bursts, full refreshes, required/after-barrier input/output
coverage, missing count, oldest age, age budget and wait duration. Pause/resume are
info, normal early refresh is debug, and prolonged waiting is a rate-limited warning.
No point names, private states, new MQTT topics or payload fields are introduced.

The pinned Rust reference still confirms SEND_NORM as the transmit slot and
separates per-sensor cyclic freshness from link traffic. Its `advance_scan` has no
comparable age/full-coverage gate, so it does not justify treating any fixed number
of free polls as proof of a refresh. The new scheduling guarantee is conditional
on actual accepted blocks, not on assumed hardware response timing. Anonymous TCP
and serial models now require consecutive ACKs and split returns, in addition to
covering missing data, age stops, retries, controls, reset/reconnect and shutdown.

Compared with waiting for a full cycle after every name, batching can amortize that
wait over two or three sends; the age guard or slow split returns can force fewer.
Compared with the prior ineffective alternation, pauses may increase nominal scan
time but prevent name traffic from starving regular state. No actual duration or
hardware success is claimed. The independent F16 deletion gate and separate
reporting/bypass naming remain unchanged.


## F25 quiet completed operation and freshness incidents

Once discovery is complete, ordinary `Native traffic:` summaries use `debug`, not
`info`. The completed path cancels any discovery-time trailing summary timer and
does not create another one. Debug cadence remains rate limited and event driven.
High-level scan/gate progress, real errors and invalidation reasons remain visible;
this does not suppress protocol or MQTT failures.

`Native freshness:` reports a real observed fresh-to-unavailable transition as one
aggregate warning per outage episode, never one warning per point. `affected` is
an episode count of previously fresh addresses; `invalid`, `valid` and `points`
are current inventory counts. Initially unknown/unobserved values do not create an
outage warning. Additional staggered expiry in the same episode does not flood the
log. Rapid separate episodes are rate limited to at most one new warning per
30 seconds, with prolonged unreported loss checked on subsequent events, not by a
new logging timer.

When the current known inventory is fully fresh again, one info line reports
`event=recovered scope=current-inventory`; partial recovery is not reported as full
recovery. Across panel/transport invalidation, recovery waits until occupancy
collection has ended. This describes the current known inventory, not proof that
unreturned points from an older partial scan disappeared. Intentional shutdown
still invalidates state but does not generate a false outage warning. All state
validity remains governed by the original per-address timestamps and generation;
these logging changes add no MQTT field or topic and never prolong validity.

At normal `LOGLEVEL=info`, expect scan/gate transitions, actual outage warnings and
one recovery message, not perpetual completed traffic summaries. Enable debug only
when investigating regular-block timing, and extract the sanitized `gate:`,
`freshness:` and `traffic:` lines along with phase/coverage/error counts. No
hardware verification of this follow-up is claimed.


## AP13 readable projection

Native discovery now always emits the [German readable MQTT tree](READABLE-MQTT.md)
under `<publishTopic>/native/Lesbar` in parallel with the existing technical topics.
No new flag or GMS operation is introduced. Original technical names/values and
controls remain unchanged; inventory includes validated readable-path
cleanup metadata. Name changes at a confirmed same address/group use a journaled
rename transaction; disappearance still requires the existing authoritative
occupancy proof. F23 scheduling is unchanged by AP12; static management and HA
autodiscovery have now been removed under explicit user approval.


## PR #2 follow-ups

[F1–F9 implementation notes](REVIEW-FOLLOWUPS.md) supersede historical assumptions
about startup timeout, global-only deletion and per-frame full snapshot work.
Existing technical/readable leaf contracts remain. Inventory gains optional
`pointProfiles` / `unscopedAddresses` cleanup metadata; contradictory points carry
additive `occupancyConflict: true` and invalid/null state with untrusted names cleared.
No new required environment variables. The internal `_recovery` fallback requires
native-subtree subscribe/publish ACLs and verified broker ordering. A timeout or
denial leaves the existing retained inventory intact. Connected retained publication
and journal failures retry current desired state with capped backoff and epoch guards.
Consumers, including ioBroker, must combine global LWT availability and their broker
connection with native validity/generation; see the F9 pseudocode. Abrupt process
exit cannot self-clear retained values, and broker failure detection is not instant.
