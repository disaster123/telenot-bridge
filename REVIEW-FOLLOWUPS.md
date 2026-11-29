# PR #2 follow-ups F1–F9

These are implementation notes and self-checks, not an independent review or a
claim that the original review findings have been independently verified/resolved.
Starting commit: `dbf09b4`. Existing PR #2 stays open; no merge. Tests use anonymous
synthetic data/public reference vectors, never private hardware captures or names.

## F1 / F8

Retained command deliveries are rejected before every MQTT message listener and at
both command entry paths. Publishers must use nonretained commands: MQTT 3.1.1 may
forward a newly published retained message to an existing subscriber with retain=0,
so the bridge cannot detect all publisher-side misuse. Existing supported commands,
including ARM_NIGHT and RESET, keep their behavior. Clear any old retained command
manually using the exact reviewed command topic; do not publish command tombstones
as part of automatic migration.

Framing/checksum success is transport activity, not proof of supported panel
communication. Only supported link control/address combinations and well-formed
supported records renew native and MQTT liveness. A supported record in an otherwise
well-formed mixed frame suffices; malformed record sequences are rejected atomically.
Unknown/unsupported-only records are diagnosed/ACKed where appropriate but do not
renew availability. Genuine polls/ACKs remain link evidence; only cyclic input/output
coverage renews per-address state. No scheduler/control priority change.

Validation: full Jest 252 tests/28 suites, lint, diff check for this package.

## F2 / F4: retained recovery and connected retries

No timer or SUBACK means that an inventory is empty. A clean, read-only MQTT 5
connection uses the main connection's endpoint, transport and credentials with a
separate client ID. It subscribes at QoS 1 to the exact native inventory. A
retained QoS 1 value plus the subscription grant proves the current journal.
ioBroker can explicitly return an empty retained payload for a missing value.
The normal ioBroker path publishes no probe and closes the reader after recovery.
Neither the temporary reader nor its retries subscribe to commands.

ioBroker's direct server forwarding can exclude the publishing client. The
`onchange` setting controls that forwarding path. Exact
retained subscriptions schedule delivery after SUBACK, and a cold topic lookup
can take longer than another topic's lookup. A live cross-client probe alone
therefore cannot establish an empty ioBroker inventory. These paths were checked
against [ioBroker MQTT 9.3.0 forwarding](https://github.com/ioBroker/ioBroker.mqtt/blob/0ba5bd64d0b0ee252038555d59be3db89bf2043c/src/lib/MQTTServer.ts#L588-L602),
[exact subscription replay](https://github.com/ioBroker/ioBroker.mqtt/blob/0ba5bd64d0b0ee252038555d59be3db89bf2043c/src/lib/MQTTServer.ts#L3073-L3118)
and [QoS and retain handling](https://github.com/ioBroker/ioBroker.mqtt/blob/0ba5bd64d0b0ee252038555d59be3db89bf2043c/src/lib/MQTTServer.ts#L1161-L1186).
Enable the adapter setting **Publish states on subscribe** (`publishOnSubscribe`).
Inventory and the optional probe must be outside ignored and binary topic rules.
Keep **Publish messages without "retain" flag** off for the main MQTT 3.1.1
command connection so retained command replays stay identifiable. Recovery uses
MQTT 5 on the separate reader and requires a QoS 1 grant. ioBroker MQTT
8.1.5 and 9.3.0 were tested. Releases without MQTT 5 support cannot open this
reader. An instance name such
as `mqtt.5` does not identify the installed adapter release.

When no retained inventory arrives, a fallback for ordered brokers uses only the
existing `native/_recovery` topic. The main client writes a retained baseline,
then a different nonretained value. The reader must get that second value live
after subscribing to inventory and see the original retained baseline on a new
probe subscription. The protocol checks the corresponding QoS 1 grants, PUBACKs,
retain flags and probe subscription identifiers. A broker that stores the live
probe as the retained value still needs an explicit inventory reply. The bridge
clears the fallback probe value after successful recovery. Brokers may keep a
probe object or a client record after the value or connection is gone.

The fallback depends on the broker queuing retained inventory before forwarding
later live traffic to the reader. This behavior was verified on Mosquitto 2.0.21.
See [Mosquitto's retained enqueue and SUBACK](https://github.com/eclipse-mosquitto/mosquitto/blob/v2.0.21/src/handle_subscribe.c#L198-L238).
The readback challenge checks retention semantics; MQTT does not guarantee
cross-topic enqueue order. Alternate brokers and plugins need the same ordering
verified. An unsupported reader protocol, denied QoS grant, missing retained
evidence or timeout leaves the journal paused. Attempts are bounded to ten
seconds. A malformed journal blocks that epoch; a new connection validates it
again. No empty-broker decision relies on elapsed time alone.

Every reconnect blocks inventory replay until re-recovery; local prior cleanup
knowledge is preserved and merged with validated broker metadata. Stale epoch/nonce
callbacks cannot complete recovery. The same acknowledged inventory covers new
JSON addresses and their namespaces, scalar profiles and readable paths. A
reconnect discards queued point replay for that connection. The recovered journal
can authorize existing paths, while a fresh broker needs a new inventory ACK.
The bridge samples current values and freshness when an identity becomes durable.
Ordinary updates to a durable path do not write the journal. A single transaction
owns inventory writes and rechecks the current proof before deleting any leaves.
It pauses writes to retiring identities before clearing them. If a superseding
scan makes a retiring path current again, it must be journaled again before writes.

The MQTT cache distinguishes desired versions from acknowledged versions. Failed
retained publications retry the **current** desired value while still connected,
with 1/2/4/8/16/30-second capped backoff and one shared timer, not one per point.
Regular submissions during backoff update the desired value without moving the
deadline. The retry scheduler sends the latest value when due.
Exact cancellation/reset/epoch changes discard obsolete retries. Journal/cleanup
failures also retry from the latest journal/source with capped backoff; no old
transaction is blindly replayed. Transaction journal writes and tombstones stay
out of generic retries and reconnect replay. After recovery, the current journal
is written even if its contents are unchanged, since the broker may be fresh.
Structural changes during backoff update the desired journal and proof without
advancing the retry deadline. A new panel generation or MQTT epoch resets it.
Shutdown cancels timers and pending callbacks. A packet already accepted by the
broker cannot be recalled; the acknowledged journal preserves recovery knowledge.

ioBroker sends inbound PUBACK before its asynchronous storage operation. The
bridge still requires that ACK before first writing any newly journaled paths.
This protocol acknowledgment does not prove that ioBroker has committed the
journal to disk, so broker-side crashes or storage failures can still lose
accepted data. See [ioBroker inbound QoS 1](https://github.com/ioBroker/ioBroker.mqtt/blob/0ba5bd64d0b0ee252038555d59be3db89bf2043c/src/lib/MQTTServer.ts#L2792-L2818).

## F3 / F6: scoped absence proof and contradictions

A completed bounded occupancy collection can now retire a historical **namespace/
address** explicitly observed unoccupied, even when global theoretical coverage is
incomplete. Unobserved addresses, unsupported evidence, and sticky conflicting
addresses are never absence proof. Current overlap stays discoverable as invalid,
with no guessed namespace alias. Global `occupancyAuthoritative` remains the honest
full-coverage metadata; known installation ranges are not hardcoded. F16's universal
extent question is only mitigated for individually observed addresses, not solved.

The schema-1 inventory adds optional validated `pointProfiles` (address/ext) and
`unscopedAddresses` cleanup metadata, alongside existing scalar/readable journals.
Historical scalar/readable groups prove their own protocol namespace only. On
restore, validated journal addresses without a current point receive an invalid
JSON state, including cleanup entries and profile-only addresses. Their journal
records remain subject to the normal absence proof. Old
inventories lacking JSON namespace metadata are treated conservatively: a shared
JSON address inside the supported output window needs input AND output absence
proof; outside it only the supported input namespace can apply. A still-current
counterpart at the same numeric address always protects the shared JSON topic,
while an explicitly empty historical namespace may retire only its own scalar/
readable paths. No name-based mapping. Journal ACK, live proof version/collection,
revision, store generation and MQTT epoch guard each cleanup transaction. Failed
tombstones preserve all needed metadata for retry/restart. A new collection aborts
old absence work even before a coalesced snapshot observes it.

Contradictions within a scan are sticky per namespace/address; later identical
records cannot erase them. Occupied points remain present with additive
`occupancyConflict: true`, null/untrusted name/area/MB/raw metadata, unsupported
name status and unknown/invalid state. Fresh cyclic data alone cannot override the
conflict. Paired bypass projection and the general verified area-1 alarm honor the
same uncertainty. Conflicted/overlapping points are not queried for names and do
not create permanent false-missing state barriers in the adaptive name gate;
remaining safe points still require genuine fresh cyclic coverage. Only a separate
fresh coherent collection can resolve the conflict (bounded recovery below).

Publisher-only adjacent-point fixtures now declare synthetic point metadata
without implicitly asserting contradictory overlapping one-occupied-byte blocks.
Wire-level proof/conflict tests use actual complete anonymous blocks, covering
positive/negative partial proof, unobserved bits, namespace replacement, ambiguous
old JSON, sticky contradictions, metadata/state masking, alarm suppression,
non-stalling gate and interrupted/reset cleanup.

## F5: bounded acquisition recovery

Only a genuinely missing supported occupancy namespace or a conflicted collection
schedules automatic recovery. Receiving both coherent namespaces is successful
acquisition even with incomplete theoretical address-space coverage; ordinary blank
names or the stable four text timeouts do not trigger rescans. There are at most
two recovery collections after the initial one, scheduled at 30 then 60 seconds
backoff, each with the existing three-attempt maximum (nine occupancy requests per
panel generation in the worst failed case). `attempts` remains the current bounded
collection's counter; count-only recovery diagnostics identify the recovery round.
After exhaustion the safe partial inventory remains and no more automatic requests
are sent until panel/transport generation reset.

Recovery is driven by genuine polls, with no new polling timer. Pending deadlines
and control preemption still progress. Automatic recovery must pass the existing
real-status refresh/age gate; it cannot bypass a paused three-name batch or control
barrier. If cyclic coverage never returns, the safe pause is deliberate and visibly
diagnosed, not an unbounded degraded retry. Controls remain available.

A recovery collects fresh occupancy while retaining active point knowledge and
current cyclic observations. Previous absence proof stops as soon as recovery
begins. After the collection closes, previously occupied points remain active
until the fresh collection explicitly proves their namespace empty. Carried
points supply no new coverage or authority. A new occupied counterpart at the
same numeric address remains quarantined while both namespaces are possible.
Unresolved carried overlap blocks absence proof in both namespaces. A carried
single-namespace conflict blocks absence proof in its own namespace. Both count
as conflicts for bounded recovery and produce count-only diagnostics. A new
collection evaluates fresh evidence before carrying any unresolved ambiguity.
State validity still depends on current cyclic observations and conflict guards.
Confirmed known and blank names can carry within the panel generation. Timeout
and error outcomes get a fresh bounded lookup budget when an occupancy recovery
round finishes. Their journaled readable paths remain eligible for migration once
a replacement is confirmed. A panel or transport reset cancels pending recovery.
MQTT reconnect leaves panel acquisition and the traffic gate running independently.

## F7: structural caching and dirty-state work

The runtime distinguishes discovery/metadata changes from dirty current addresses.
Unchanged polls, ACKs and cyclic renewals still update wire timing/coverage receipts
and expiry deadlines, but do not rebuild inventory or readable plans, rescan all
point freshness or serialize/requeue state. Structural snapshots cache sorted point
metadata and inventory text; occupancy range summaries cache by evidence version.
State changes/expiry render only affected occupied addresses and paired reporting
areas. A bounded valid-address set maintains state-sync accounting; generation and
structural changes rebuild it from the existing store, never fabricated defaults.

The existing single expiry timer no longer scans/reschedules the entire address
store on every unchanged block. A candidate deadline only brings that timer earlier;
its callback still finds the actual next deadline and expires addresses from their
real observation times. Same-bit fresh recovery after a suspended event loop is
marked dirty even if an old expiry callback has not executed. Traffic diagnostics
sample validity at their rate-limited emission time (which can precede coalesced
state work); outage warnings remain visible under rate limiting without scanning
inventory on every normal poll. Exact MQTT cache cancellation now does a direct
lookup instead of walking every cached topic.

Reconnect replay re-samples technical JSON/scalar validity as well as readable
validity from actual store timestamps before replay, handling delayed expiry
callbacks without emitting a falsely current cached ON. This is cache-only work;
it neither republishes an unrecovered inventory nor sends panel requests.

Regression counters run 100 unchanged poll + cyclic cycles and assert **zero**
extra inventory builds, readable planning calls, snapshots, freshness rescans or
publications. Additional tests cover dirty bypass propagation, independent expiry,
same-bit recovery and delayed-expiry reconnect. All TCP/serial adaptive cadence,
queue/generation, retention and diagnostics regressions remain. These are software
work-count tests, not claimed hardware throughput or scan-time improvements.

## F9: consumer availability and ioBroker requirements

All retained point/scalar/readable values are last-reported values. An abrupt
process kill, host outage or severed connection cannot run expiry/invalidation code
inside the stopped bridge. Retained leaves can therefore stay ON/OFF/valid=true;
the broker's existing global `<publishTopic>/status` offline LWT is the availability
signal. It is not instantaneous: it takes effect when the broker detects the lost
session. `native/status.live` and an individual retained valid field alone are not
proof that a process is currently alive. Consumers must also honor their own MQTT
connection state. No new will topic, heartbeat service or polling is introduced.

For the technical JSON contract, a consumer rule can use the following **pseudocode**
(the objects are decoded bridge payloads, not assumed ioBroker object IDs):

```js
function effectivePoint(point, nativeStatus, globalStatus, mqttConnected) {
    const usable = mqttConnected && globalStatus === 'online' &&
        nativeStatus?.live === true && point?.valid === true &&
        point.generation === nativeStatus.generation
    return usable && ['ON', 'OFF'].includes(point.state) ? point.state : 'UNKNOWN'
}
```

An individually valid point can be consumed before global `stateSync`. That
flag combines panel freshness for the discovered inventory with current-epoch
journal recovery and technical publication eligibility. Individual state writes
have their own delivery and retry lifecycle. General
alarm empty/absent state is unknown, never disarmed. Name known/blank/timeout/error
is independent of current state validity. A literal panel name UNKNOWN is identified
through name status, not confused with state uncertainty.

ioBroker's browsable MQTT tree does not by itself implement this combined consumer
rule. Configure an ioBroker script/automation (or equivalent consumer logic) that
recomputes a separate effective value when broker connection, global availability,
point validity/value or native generation changes. Initialize effective values as
UNKNOWN on consumer startup/disconnect. For technical scalar fields, use their
independent `valid` / `disabled_valid` (parse strings explicitly if the adapter has
not converted them) plus the corresponding JSON/native generation where needed.
For readable Zustand use the corresponding point validity; for readable Gesperrt
use the independently paired bypass/disabled validity, not the parent state's
validity. Readable UNKNOWN always stays UNKNOWN. Stable `__XXXX` addresses and
technical inventory identify points; do not merge display-name duplicates or guess
area identity. Use the actual adapter IDs observed locally; this is not a drop-in
script with invented MQTT instance IDs.

Keep the raw MQTT projection read-only. Write computed consumer states locally,
not back into the bridge-owned native subtree or control topics. Retained replay
on a consumer reconnect is still last-reported information; it is not a new panel
observation or event history. LWT/broker failure-detection delays remain an inherent
limit. AP13 actual appearance and this consumer automation need local verification.

## Software validation

The F1–F9 run had 274 tests across 32 suites. After F18–F19, 276 tests across
32 suites passed. F20 passed 277 tests across 32 suites, including TCP and
serial adaptive name-burst tests. `npm run lint` and `git diff --check` passed.
Software smoke tests used ioBroker MQTT 8.1.5 and 9.3.0 server code with the
upstream in-memory adapter simulator and an actual Mosquitto 2.0.21 process.
No real panel or deployed ioBroker installation was used.
