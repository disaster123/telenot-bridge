# F20 complex400 follow-up hardware checklist

Status: **not performed by the implementation agent**. The earlier user-reported
successful native scan is installation-specific evidence, not verification of the
new scalar projection or authoritative coverage. All boxes below remain unchecked.
Keep legacy/static management active; AP12 removal is not authorized yet.

Use the current `feature/native-discovery` build with `NATIVE_DISCOVERY=true` and
`USE_JSON_PAYLOAD=true`. Keep the existing `DISCOVER` and HA flag settings. Record
the bridge commit and panel model/software version without panel serial/identifiers.
No private names, capture files, inventory exports or sensitive states belong in Git.
The automated follow-up regressions use anonymized synthetic data.

## Local checks

- [ ] Let the bounded scan finish. Check JSON `native/discovery`: phase, attempts,
  `scanComplete`, `occupancyAuthoritative`, and `coverage.returned/accepted`. Keep
  `scanComplete` separate from `native/status.stateSync`. Compare counts with this
  installation's previous observation locally; do not assume any particular
  input/output count, block count, point count or elapsed scan duration is universal.
- [ ] Verify the inventory's occupied points remain present when names are blank
  or timed out. An unnamed point may correctly report `state=OFF, valid=true`.
  For scalars this means `name=UNKNOWN`, a separate `name_status`, and valid state.
  Duplicate names must have different address topics and unchanged original names.
- [ ] In ioBroker's MQTT adapter, inspect at least one input, reporting area,
  bypass point, security status point and output when available. Confirm primitive
  strings, not JSON strings/objects: `ON`, `OFF`, `UNKNOWN`, `true`, `false`.
  A name beginning with a quote/bracket/brace must remain literal text if the
  installation has one; do not rename a panel point just to exercise this case.
  The JSON point topics and legacy payloads must still work in parallel.
- [ ] Physically change a known input and restore it. Confirm the scalar and JSON
  point state follow the latest cyclic status with the same active-low polarity.
  Check that unrelated unchanged scalar fields are not repeatedly published.
  In ioBroker, gate state with `valid=true`; never coerce `UNKNOWN` to OFF.
- [ ] For an available reporting area at 0570–05EF, verify its own `state/valid`
  and the separate occupied bypass at address +0080. Change the bypass using the
  panel's existing procedure if appropriate and verify `disabled/disabled_valid`
  follows that point. Confirm the bypass remains separately accessible under
  `reporting_area_bypasses/YYYY` and JSON, even when its name differs. A missing
  occupied bypass must give `disabled=UNKNOWN, disabled_valid=false` despite
  cyclic coverage at that address. Independent missing-coverage cases that cannot
  be produced on hardware remain covered by automated tests, not marked verified.
- [ ] Check area-1 status points under `security_areas/0530` through `0537` as
  available. Preserve their panel names. Only 0530/31/32/33/35/36 have confirmed
  protocol labels; 0534/37 must have `status_label=UNKNOWN`. These are bit addresses,
  not separate areas. Other status points belong to `system_status` or the
  reporting/bypass groups. No multi-area semantics should be inferred.
- [ ] Check available output status under `outputs`, without introducing any
  automatic output control. Verify existing alarm/control topics and virtual
  night mode still behave as before alongside legacy mapping.

## Recovery checks

- [ ] Disconnect MQTT while leaving panel traffic running, change an input locally,
  then reconnect MQTT. Verify the latest JSON and scalar values replay; no additional
  GMS scan or generation change should be caused by MQTT reconnect alone. An
  unchanged valid value may legitimately replay on a new MQTT connection.
- [ ] Disconnect/reconnect the configured serial/TCP transport, or observe the
  configured panel-traffic timeout. Confirm a `Native scan invalidated:` reason,
  new generation, JSON null/invalid states and scalar `UNKNOWN/false` validity.
  Both reporting state and disabled validity must invalidate. Names may temporarily
  be `UNKNOWN` until rediscovery. On resumed traffic, confirm the quiet window,
  bounded rescan and recovery to fresh values on the same address-based topics.
- [ ] Restart the panel when it is appropriate to do so. Confirm restart invalidation,
  fresh cyclic coverage, names and state recovery; old pending replies must not
  supply names for different addresses. GMS has no transaction ID, so an identical
  very late reply to a new request for the same address remains indistinguishable.
- [ ] Restart the bridge process with retained MQTT data present. Check prior scalar
  validity becomes false until current-generation coverage exists. Verify the
  inventory retains the numeric address/group cleanup journal across the restart.
- [ ] Confirm a partial/non-authoritative scan emits no zero-byte retained deletion
  for either JSON or scalars. Removed or superseded scalar points may remain as
  explicit unknown/invalid values. Do not lower the deletion gate to test cleanup
  on hardware: interruption-safe JSON/scalar cleanup is tested synthetically, and
  real authoritative extent still needs independent proof.

## Concise diagnostics to collect

Use `LOGLEVEL=info` for normal operation. Expect `Native scan:` phase/count summaries
and `Native scan invalidated:` reasons. Normal ACKs must not warn. Individual MQTT
success lines belong only at debug; real errors and native NAK/error warnings
remain visible. Phase summaries must not repeat on every normal status frame.

For one coverage investigation, restart using the existing deployment with
`LOGLEVEL=debug` and the same native opt-in. For example, when launching Node
directly (with the existing configuration and other environment variables):

```sh
LOGLEVEL=debug NATIVE_DISCOVERY=true npm start 2>&1 | rg --line-buffered 'Native (coverage block:|scan:|scan invalidated:|traffic:)'
```

To extract existing log files, use the source logger's `src/logs/combined.log`:

```sh
rg 'Native (coverage block:|scan:|scan invalidated:|traffic:)' src/logs/combined.log
rg 'Native discovery: (nak|panel-error|unsupported-|inconsistent-|overlapping-|ambiguous-|unmatched-)' src/logs/combined.log
```

For the sample Compose service, set `LOGLEVEL=debug` in its actual environment,
recreate the service using the existing deployment procedure, then filter:

```sh
docker compose logs --no-color telenot | rg 'Native (coverage block:|scan:|scan invalidated:|traffic:)'
```

Confirm the deployment passes `NATIVE_DISCOVERY` through to the container (or has
`NativeDiscovery` enabled in its existing config). Merely setting a shell variable
that Compose does not forward does not enable it inside the container. Return to
`LOGLEVEL=info` afterwards. Debug logs elsewhere may contain raw frames, names or
states; share only reviewed filtered output, never a complete debug file.

The minimum coverage evidence is every `Native coverage block:` header from one
scan's attempts: generation, attempt, device, extension, base, byte count, inclusive
end and acceptance. Also include the count-only phase summaries and the `coverage`
object from JSON `native/discovery`. These contain no names, occupancy/state byte
values or identifiers. Counts alone cannot distinguish gaps and overlapping blocks.
Headers establish returned ranges, not a universal protocol ceiling; independent
panel/firmware evidence of complete extent is still required to change the gate.

Report pass/fail/pending for the checks, anonymized symptoms, bridge commit and
sanitized diagnostics. Mark unavailable hardware scenarios pending rather than
claiming verification. Do not export/commit the panel's names or captured telegrams.


## Pending F21–F23 retest additions

- [ ] Keep static management enabled and verify recognized native responses no
  longer produce legacy raw INVALID/Unknown Message Type logs, while genuine
  malformed/unknown record diagnostics remain visible.
- [ ] Compare `Native traffic:` input/output ages and maximum gaps with the existing
  configured freshness deadline throughout naming. Expect regular ACK-only poll
  opportunities between queries, actual accepted regular blocks and valid state
  updates during the scan. A reserved poll alone must not mark stale state valid.
- [ ] Physically change and restore an input during naming and compare JSON/scalars.
  Repeat MQTT reconnect and transport/panel restart checks during naming. Confirm
  safe unknown/invalid states on missing coverage and fresh recovery afterwards.
- [ ] Compare count-only `name_errors`, `unattributed_errors` and `name_timeouts` at
  scan completion. Bare 0x11 errors must not be guessed into an address; a name
  correlation timeout may coexist with explicit unaddressed panel errors. Keep
  occupied points and independently valid OFF/ON state regardless of name result.

These follow-up hardware checks have not been performed by the implementation agent.


## Pending F24 acquisition retest and exact commands

- [ ] Verify a well-formed supported input/output occupancy response plus quiet can
  advance to names after one attempt. Retries remain expected for missing/conflicting
  responses or a stream that does not become quiet. Do not require any particular
  block lengths/counts or assume that acquisition success makes deletion authoritative.
- [ ] Keep the conservative coverage gate: the same observed partial address ranges
  should still yield `occupancyAuthoritative=false`. Confirm no retained JSON/scalar
  tombstones are emitted by that partial scan and all occupied points remain present.
- [ ] Compare initial/naming/completion `valid` counts with `Native traffic:` regular
  block ages/gaps throughout the scan. Collect counts even if scan time increases;
  zero valid states must not be hidden by a longer timeout or fabricated freshness.
- [ ] Confirm reporting-area and bypass names remain independently acquired, and
  existing JSON/scalar topics/field counts and static management remain compatible.

From the existing Node deployment and its existing connection configuration, run:

```sh
LOGLEVEL=debug NATIVE_DISCOVERY=true USE_JSON_PAYLOAD=true npm start 2>&1 | rg --line-buffered 'Native (coverage block:|scan:|scan invalidated:|traffic:|discovery: (unattributed-panel-error|panel-error|nak))|Unknown native record:|Invalid native records:|Unsupported native'
```

Or extract precisely those sanitized lines from the file logger after one scan:

```sh
rg 'Native (coverage block:|scan:|scan invalidated:|traffic:|discovery: (unattributed-panel-error|panel-error|nak))|Unknown native record:|Invalid native records:|Unsupported native' src/logs/combined.log
```

With the example Compose service already configured to forward the native/JSON
flags and `LOGLEVEL=debug`, the corresponding extraction is:

```sh
docker compose logs --no-color telenot | rg 'Native (coverage block:|scan:|scan invalidated:|traffic:|discovery: (unattributed-panel-error|panel-error|nak))|Unknown native record:|Invalid native records:|Unsupported native'
```

Read only retained aggregate diagnostics (using an existing MQTT client, with
BROKER and the topic prefix replaced for this installation), for example:

```sh
mosquitto_sub -h BROKER -t 'telenot/alarm/native/discovery' -t 'telenot/alarm/native/status' -v -C 2
```

For state changes, inspect the chosen point's existing JSON and scalar topics
locally in ioBroker; do not share those private values/names or an inventory dump.
Return to `LOGLEVEL=info` after the investigation. Send the bridge commit,
anonymized pass/fail/pending results and filtered counts/headers. These F21–F24
hardware retests remain pending; AP12 removal remains unauthorized.

## Pending adaptive F23 hardware retest

- [ ] Keep the same JSON/scalar/static setup and confirm all MQTT contracts remain
  unchanged. Verify occupancy bootstrap remains bounded and its deletion authority
  is not relaxed by the scheduler.
- [ ] During names, inspect `Native gate:`: bursts contain at most three actual
  name transmissions (retries count). The default age budget is 20000 ms. Fewer
  sends are expected if the age guard stops a burst earlier.
- [ ] Confirm `event=paused` leads to consecutive ACK-only poll opportunities until
  actual accepted regular input/output coverage returns. `event=resumed` requires
  all occupied points after the latest query, including split blocks; one heartbeat
  or an isolated ACK is not proof. Check ordinary `Native traffic:` ages and valid
  counts as well as gate coverage counts.
- [ ] Change/restore an input during naming and compare existing JSON and scalar
  state. No occupancy/name frame should refresh its validity timestamp.
- [ ] If regular traffic remains absent, verify no additional name attempts/pending
  requests are consumed, a prolonged gate-wait warning appears, stale states expire
  truthfully, and existing controls still work. Safe pause is an expected outcome,
  not permission to increase freshness or force degraded queries.
- [ ] Repeat MQTT reconnect during a partially used burst: it must not reset its
  send count or barrier. Panel restart/transport reconnect must invalidate states
  and reset the gate with the generation, then allow bounded occupancy bootstrap.

Include `gate:` in the existing filtered diagnostic command, for example:

```sh
LOGLEVEL=debug NATIVE_DISCOVERY=true USE_JSON_PAYLOAD=true npm start 2>&1 | rg --line-buffered 'Native (gate:|traffic:|coverage block:|scan:|scan invalidated:|discovery: (unattributed-panel-error|panel-error|nak))|Unknown native record:|Invalid native records:'
```

These adaptive scheduler hardware checks remain pending. Share filtered count/age
headers only, not raw captures, names, states or a full inventory. Do not infer an
actual scan duration from the synthetic tests or remove static management (AP12).


## Pending F25 logging checks and final filtered commands

- [ ] After completion, return to `LOGLEVEL=info` and confirm normal regular traffic
  does not generate periodic `Native traffic:` info messages. Enable debug briefly
  to inspect those same cadence counts when needed.
- [ ] During a genuine missing-coverage event, confirm a single aggregate
  `Native freshness: event=stale` warning, not one warning per address. Startup
  unknowns must not warn as though observed fresh values expired.
- [ ] Restore regular blocks. Partial coverage must not log full recovery; a fully
  fresh current inventory should produce one info `event=recovered` line. Rapid
  repeated/staggered losses must not flood warnings. Intentional shutdown should
  remain quiet while preserving existing state invalidation.
- [ ] Repeat name-scan, control, MQTT reconnect and panel/transport restart tests
  with the adaptive gate. Check the gate never exceeds three sends without real
  refresh, enforces the age budget, and stays visibly/safely paused if status never
  returns. Do not increase freshness or remove the gate to claim a fast scan.

Using the existing deployment and connection configuration, the final Node command
for one pending hardware retest is:

```sh
LOGLEVEL=debug NATIVE_DISCOVERY=true USE_JSON_PAYLOAD=true npm start 2>&1 | rg --line-buffered 'Native (gate:|freshness:|traffic:|coverage block:|scan:|scan invalidated:|discovery: (unattributed-panel-error|panel-error|nak))|Unknown native record:|Invalid native records:'
```

For an existing file log:

```sh
rg 'Native (gate:|freshness:|traffic:|coverage block:|scan:|scan invalidated:|discovery: (unattributed-panel-error|panel-error|nak))|Unknown native record:|Invalid native records:' src/logs/combined.log
```

For the sample Compose service after its environment has been set to debug:

```sh
docker compose logs --no-color telenot | rg 'Native (gate:|freshness:|traffic:|coverage block:|scan:|scan invalidated:|discovery: (unattributed-panel-error|panel-error|nak))|Unknown native record:|Invalid native records:'
```

Share only reviewed filtered count/age/error headers and anonymized pass/fail/pending
results. Recheck the existing aggregate MQTT diagnostics and chosen point values
locally in ioBroker; do not share or commit private names, states or raw captures.
Actual panel performance and scan duration remain pending, and static management
remains enabled (no AP12 removal).

## Pending AP13 readable-tree checks

AP13 has not been tested on the user's hardware/ioBroker installation by the
implementation agent. Existing F23 scheduling/recovery remain unchanged; AP12
static-management removal is still outside scope. There is no new .env flag:
use the existing `NATIVE_DISCOVERY=true` deployment and existing HA/DISCOVER flags.

- [ ] In ioBroker, browse `<publishTopic>/native/Lesbar`. Confirm names-first German
  groups and direct ON/OFF/UNKNOWN state leaves, with no JSON parsing script needed.
  Verify original technical JSON/scalar topics and static consumers still work.
- [ ] Check duplicate display names remain separate via their always-present address
  suffixes. Compare a Unicode/space/punctuation name locally with its documented
  sanitized segment; original name fields remain unchanged in technical topics.
- [ ] During name acquisition, pending/unknown names must not create temporary paths.
  Final blank, timeout and error names use distinct `Unbenannt` outcomes. Confirm a
  timed-out name can still have a valid OFF state rather than being discarded.
- [ ] For a reporting area, check its named folder's `Zustand` and `Gesperrt` against
  technical values and the separately occupied paired bypass. Check independent
  missing/stale validity, never guessed pairing based on equal names.
- [ ] Under `Sicherungsbereiche/Bereich_1`, verify only confirmed bit meanings have
  readable labels. Unverified 0534/0537/other system status remain technical-only;
  a panel display name must not become a guessed area identity.
- [ ] Change/restore an input locally during normal operation. The readable leaf must
  follow the same observed value and become UNKNOWN on missing/expired coverage.
  Check that unchanged leaves are not periodically republished except reconnect.
- [ ] If a panel name changes naturally or through the operator's existing panel
  configuration process, let the existing lifecycle acquire the new name. AP13
  adds no rename polling/rescan trigger. Check the replacement is retained before
  the old readable leaves clear, even with partial occupancy. Missing addresses
  must remain UNKNOWN/journaled rather than being deleted without authority.
- [ ] Restart/reconnect during acquisition or rename cleanup. Verify existing paths
  invalidate through the journal, the transaction can resume after interruption,
  old values do not replay as falsely current, and technical/unrelated topics are
  not cleared. Check the existing global availability/LWT behavior as well.
- [ ] At `LOGLEVEL=info`, ensure normal completed operation stays quiet. If debugging,
  readable topic names can appear in MQTT debug messages; do not share an unfiltered
  log, readable topic listing, inventory or journal. Share anonymized outcomes only.

For local browsing, subscribe to the **private** readable subtree in an existing
MQTT client (replace BROKER/prefix and use the existing authentication setup):

```sh
mosquitto_sub -h BROKER -t 'telenot/alarm/native/Lesbar/#' -v
```

Do not share that output because the topics contain panel names. Existing safe
count-only diagnostics can still be extracted separately:

```sh
rg 'Native (gate:|freshness:|traffic:|coverage block:|scan:|scan invalidated:|discovery: (unattributed-panel-error|panel-error|nak))|Unknown native record:|Invalid native records:' src/logs/combined.log
```

MQTT tombstones remove retained broker values, but an ioBroker adapter can keep
previously created objects. Verify adapter behavior locally; the bridge does not
manage ioBroker's database or introduce writable controls.
