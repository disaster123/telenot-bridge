# complex400 deployment and hardware checklist

The implementation agent has not run hardware tests. The user reports a complete
F23 run with 147 valid points (65 inputs / 82 outputs), 119 known / 24 blank /
4 timeout names, a 19m19s scan, maximum regular-block gap 22.505 s, and working
recovery/state tests. Prior scans established this installation's returned occupancy
ranges and known/blank/timeout name outcomes; they do not prove universal scan bounds
or authoritative deletion. AP13's actual ioBroker appearance and the AP12 cutover
below remain pending. F23 scheduling is unchanged in AP12.

Use the current `feature/native-discovery` build. Native discovery is unconditional;
no discovery/HA flag or static configuration mount is needed. Preserve the existing
broker/topics, transport, JSON setting and credentials. Record the commit and panel
model/software version without serial numbers. Never commit/share private names,
state captures, inventory/journal dumps or full debug logs.

## Pending AP12 deployment checks

- [ ] Back up working old `.env`, Compose/config and image/commit privately. Migrate
  static-topic, legacy-payload, HA-entity and ioBroker/automation dependencies before
  production cutover, following [AP12 migration](AP12-MIGRATION.md).
- [ ] Remove the `./src/config:/app/src/config:ro` mount. Keep `env_file: .env`, the
  existing host by-id mapping to `/dev/ttyTelenot`, and `group_add: "20"` if it is the
  working device group. Confirm `SERIAL_TTY_PATH=/dev/ttyTelenot`. TCP installations
  keep the existing host/port and leave serial path empty, with no device mapping.
- [ ] Run `docker compose config --quiet`, build and start the checked-out branch.
  Confirm no `src/config` file/generation is needed. If using Node, run `npm start`
  with root `.env`; explicitly supplied environment values must take precedence.
- [ ] Confirm no old static/HA publications or discovery-file logs recur. Obsolete
  flags may be absent or left behind with no warning/effect. Old retained static/HA
  topics remain untouched; do not interpret their old retained values as live.
- [ ] Confirm technical JSON, address-based scalars and readable topics still match.
  Check all current occupied points locally, including valid unnamed/timeouts.
- [ ] Verify general `STATETOPIC` from area-1 bits: disarmed/home/away/triggered,
  virtual night and normal restore. Existing commands remain DISARM, ARM_HOME,
  ARM_AWAY, ARM_NIGHT, RESET; verify through the existing operator procedure.
  No output-control actions or guessed additional areas are introduced.
- [ ] With missing/stale/inconsistent area-1 coverage, expect an empty retained
  alarm value (zero bytes), never a fabricated disarmed. Ensure consumers handle
  empty/absent as unknown. Historical event text must not override cyclic state.
- [ ] Verify global `<publishTopic>/status` goes offline on transport loss, liveness
  timeout and graceful shutdown/LWT. On MQTT-only reconnect, general alarm replay
  must reflect actual freshness, with no transient replay of an expired arm state.
- [ ] Verify clean restart and transport replug/reconnect (including container
  device mapping if applicable), and controls during acquisition. No second writer,
  extra mutating retry or timer leak should appear. Only real cyclic coverage makes
  individual state valid again. MQTT reconnect alone must not reset the scan/gate.

## Native state, names and coverage

- [ ] Let acquisition finish; inspect `native/discovery` phase, attempts,
  `scanComplete`, `occupancyAuthoritative`, `coverage.returned/accepted`. Compare
  `native/status.stateSync` separately. Do not assume 147 points, 544 input bits,
  480 output bits or this installation's ranges/duration apply universally.
- [ ] Blank, timed-out and explicitly errored names remain occupied points. Locally
  compare technical `name_status` with JSON `nameStatus`. Literal scalar name
  `UNKNOWN` is distinct from the sentinel through that status field. Duplicate
  names stay distinct by address; do not merge based on name.
- [ ] Change and restore a known input. Confirm active-low JSON, scalar and readable
  values update from the same cyclic data; unchanged fields should stay quiet.
  Missing per-address coverage must expire even while other blocks/ACKs continue.
- [ ] At an occupied reporting area 0570–05EF, compare `state/valid` and independent
  `disabled/disabled_valid` from its separately occupied +0080 bypass. Check the
  bypass remains separately accessible. A missing/stale bypass yields UNKNOWN
  independently of a fresh reporting area; do not infer pairing from equal names.
- [ ] Only confirmed area-1 labels 0530/31/32/33/35/36 have meanings. Bits 0534/37
  remain unverified; other system status is technical-only where documented.
  No multi-area semantics are implied. Outputs remain read-only state points.
- [ ] Repeat MQTT-only outage/reconnect, panel restart and serial/TCP reconnect.
  Check generation invalidation and no replay of falsely valid old state. During
  broker outage state changes still follow the wire and do not block ACKs.
- [ ] During names, retain the hardware-verified adaptive gate: at most three actual
  text sends including retries per burst, followed by real fresh required coverage.
  Split blocks must all be accounted for. If status stops, discovery visibly pauses
  without consuming attempts or starving controls. Do not extend freshness to hide it.
- [ ] At info level, normal completed traffic stays quiet; real fresh-to-stale events
  produce one count-only warning and recovery one info summary, without point floods.

## Minimal F16 raw debug evidence

Collect every `Native coverage block:` header for a complete scan's attempts:
generation, attempt, device, extension, block base, byte length, inclusive end,
accepted/rejected. Include count-only scan summaries and the coverage range summary
from `native/discovery`, reviewed locally. Do not include names, identifiers or
occupancy/state byte values. Multiple blocks and gaps/overlap matter; counts alone
are insufficient. These headers prove returned coverage for that scan, not a
universal protocol ceiling. Independent panel/firmware proof of complete extent
is still required to relax the conservative deletion gate. Partial acquisition
must never delete unobserved/conflicting technical/readable points. After F3, an
explicitly proven-empty historical namespace/address may retire after collection
completes, with journal/epoch guards; verify no current counterpart is cleared.

## Pending AP13 ioBroker appearance

- [ ] Browse `<publishTopic>/native/Lesbar`: names-first German Meldegruppen,
  Meldebereiche, Sicherungsbereiche, Ausgänge and final Unbenannt groups, with
  direct ON/OFF/UNKNOWN leaves (no JSON script required). Check original names
  remain unchanged in technical fields.
- [ ] Duplicate/sanitization-colliding names remain separate via always-present
  `__XXXX` suffixes. Check Unicode, whitespace/punctuation and segment lengths
  against [the documented sanitizer](READABLE-MQTT.md), using existing local names.
- [ ] Pending names create no transient readable paths. Final blank, timeout and
  explicit error outcomes use distinct stable Unbenannt paths; a timeout can still
  have valid OFF state. Security labels use only confirmed area-1 identity/meanings.
- [ ] Reporting area folders have independently valid `Zustand` and `Gesperrt`.
  The separate bypass leaf remains accessible. No state leaf is also a parent folder.
- [ ] If a name naturally changes, let the existing lifecycle acquire it: replacement
  leaves/journal are retained before old readable paths clear. No rename polling
  was added. Missing addresses remain UNKNOWN/journaled without deletion authority.
- [ ] Reconnect/restart during acquisition/rename cleanup. Confirm interrupted
  journal work resumes and old ON/OFF cannot resurrect through delayed callbacks.
  ioBroker may preserve objects after broker tombstones; manage those locally.
- [ ] Honor global LWT/availability and local broker connectivity. After abrupt
  loss a retained leaf is not a live claim; readable UNKNOWN recovery is separate.

## Exact diagnostic commands

Use the existing private `.env`/broker authentication. Temporarily set
`LOGLEVEL=debug` for needed headers; return to info afterwards. Do not share full
stdout, readable topic listings or MQTT debug output: topic names are private.

Node, with no discovery flag:

```sh
LOGLEVEL=debug npm start 2>&1 | rg --line-buffered 'Native (gate:|freshness:|traffic:|coverage block:|scan:|scan invalidated:|discovery: (unattributed-panel-error|panel-error|nak))|Unknown native record:|Invalid native records:|Unsupported native'
```

For an existing Node log:

```sh
rg 'Native (gate:|freshness:|traffic:|coverage block:|scan:|scan invalidated:|discovery: (unattributed-panel-error|panel-error|nak))|Unknown native record:|Invalid native records:|Unsupported native' src/logs/combined.log
```

Compose: set `LOGLEVEL=debug` in the actual `.env` used by `env_file`, recreate using
`docker compose up -d --build telenot`, then:

```sh
docker compose logs --no-color telenot | rg 'Native (gate:|freshness:|traffic:|coverage block:|scan:|scan invalidated:|discovery: (unattributed-panel-error|panel-error|nak))|Unknown native record:|Invalid native records:|Unsupported native'
```

For **private local** readable browsing (replace broker/prefix/authentication):

```sh
mosquitto_sub -h BROKER -t 'telenot/alarm/native/Lesbar/#' -v
```

Share only reviewed filtered count/age/error headers and anonymized pass/fail/pending
results, plus the tested commit. Hardware duration, firmware differences, actual
Docker device permissions and consumer behavior cannot be established by synthetic
unit tests. Manual scoped old retained cleanup is separate and optional; AP12 never
bulk-clears old sensor or HA subtrees.


## Pending PR #2 F1–F9 retest

The counts/timing above are the user-reported pre-follow-up baseline, not agent
verification of this code. Do not hardcode returned 0000–021F / 0500–06DF ranges
as universal extents. Keep the existing environment; no new flags/variables.

- [ ] Restart the bridge against the existing inventory. On ioBroker server mode,
  enable **Publish states on subscribe** and keep the inventory out of ignored and binary
  topic rules. Expect `Native discovery: inventory-recovery-complete: retained inventory restored`
  or `explicit empty inventory` on a fresh instance. Then check the inventory,
  technical points and `Lesbar` paths. Retry after an MQTT reconnect. A repeating
  `inventory-recovery-waiting` message means the bridge has kept the journal paused.
  See [broker behavior and settings](REVIEW-FOLLOWUPS.md#f2--f4-retained-recovery-and-connected-retries).
- [ ] Verify current scalar/JSON/readable states and general alarm recover after a
  transient broker write failure/reconnect. No stale callback, deleted path or old
  generation may reappear. Journal/rename cleanup must survive interruption.
- [ ] Retained command replays on subscription/reconnect must not actuate the panel.
  Use a synthetic broker/test harness for mutating rejection tests; do not create
  a retained DISARM/ARM command on production hardware. Confirm normal nonretained
  night/reset/control payloads through the existing operator procedure.
- [ ] Unknown/malformed/unsupported-only input must not keep the panel online;
  real polls/ACKs still renew semantic link availability but not state freshness.
  Corrupt/unsupported traffic injection remains a synthetic regression unless an
  appropriate isolated transport is available; do not disrupt a live panel.
- [ ] If supported occupancy actually changes, verify only an explicitly empty old
  namespace retires after collection, with journal-first zero-byte cleanup. No
  unobserved address or current JSON counterpart may be cleared. Conflicts must
  remain present but invalid with untrusted names cleared until fresh coherent
  recovery. Split coverage and independent bypass validity remain correct.
- [ ] Missing/conflicted occupancy gets at most two recovery collections (30/60 s
  backoff, at most three attempts each); safe cyclic-refresh/control gating must
  hold. Four stable name timeouts or partial global coverage must not repeat scans.
- [ ] At steady state, unchanged polls/status stay quiet and retain real expiry/
  recovery behavior. No actual CPU/scan-time improvement is claimed from unit tests.
- [ ] Verify the ioBroker consumer rule combining global LWT, adapter connection,
  point validity and generation. Abrupt bridge exit leaves raw retained values;
  effective consumer state must become UNKNOWN after availability loss, including
  independent Zustand/Gesperrt behavior. Account for broker failure-detection delay.

Additional concise recovery/retry diagnostics (review before sharing):

```sh
rg 'Native discovery: (occupancy-recovery|inventory-recovery|retained-inventory|retained-cleanup)|Rejected retained MQTT command delivery|MQTT retained retry failed' src/logs/combined.log
docker compose logs --no-color telenot | rg 'Native discovery: (occupancy-recovery|inventory-recovery|retained-inventory|retained-cleanup)|Rejected retained MQTT command delivery|MQTT retained retry failed'
```

Continue using the existing count/age/coverage grep above. Never share inventory,
nonce traffic, private readable names, state dumps or complete debug logs.

## Readable path migration checks

The user-reported AP12/AP13 export had 147 valid points, 177 readable leaves,
zero mismatches and no legacy topics. Name outcomes were 119 known, 24 blank and
4 timeouts. These figures predate the readable path changes and were not
independently verified in the resumed run.

- [ ] Verify results by protocol address. A confirmed bypass can lose its
  standalone leaf when the reporting area's `Gesperrt` leaf represents it.
  Check independent validity and confirm the technical bypass topics still exist.
- [ ] Verify corroborated name evidence before expecting the named security
  folder. Check the `Bereich_1` fallback for missing or ambiguous evidence.
- [ ] Compare exact retained paths and update local ioBroker references to moved
  leaves. ioBroker may retain empty objects after the broker clears old leaves.
