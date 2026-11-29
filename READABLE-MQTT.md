# AP13 readable MQTT projection

Native discovery also provides a German, names-first view under
`<publishTopic>/native/Lesbar`. It is always enabled with native discovery: there
is no environment/config flag. AP12 makes native discovery unconditional and
removes static management and HA autodiscovery. Technical native JSON/scalar topics,
controls and discovery scheduling retain their behavior. See [migration](AP12-MIGRATION.md).
The view uses the existing inventory/current-state source and scalar publication
queue; it sends no GMS queries and introduces no control subscription.

## Tree and identity

All leaves are retained QoS1 UTF-8 `ON`, `OFF` or `UNKNOWN`, never JSON-wrapped.
Inputs/outputs use their final panel name directly as the state leaf. Reporting
areas use a named folder containing `Zustand` and independently valid `Gesperrt`.
There is no state object that is also a parent folder.

Examples below are anonymous and synthetic:

```text
<publishTopic>/native/Lesbar/
  Meldegruppen/Kontakt_Küche__0007             OFF
  Ausgänge/Licht__0510                         ON
  Meldebereiche/Bereich__0570/Zustand           OFF
  Meldebereiche/Bereich__0570/Gesperrt          UNKNOWN
  Meldebereiche/Sperrstatus/Sperre__05F1        UNKNOWN
  Sicherungsbereiche/Bereich_1/Intern_scharf__0531  OFF
  Sicherungsbereiche/Test_Zone__0001/Unscharf__0530  ON
  Unbenannt/Meldegruppen/Leerer_Text__0003       OFF
  Unbenannt/Meldegruppen/Text_Timeout__0004      UNKNOWN
  Unbenannt/Meldegruppen/Textfehler__0005        OFF
```

German group labels are deliberate: `Meldegruppen` maps only protocol inputs,
`Meldebereiche` only reporting-area status, `Ausgänge` only ordinary supported
outputs. A coherent protocol pair at `reporting address + 0x80` uses the reporting
area's `Gesperrt` leaf when the area has a journaled readable path. If the pair is
uncertain or the area has no readable path, the bypass keeps its own leaf under
`Meldebereiche/Sperrstatus` when its name outcome supports a readable path. The
same rule applies to the corresponding `Unbenannt` groups. Pairing uses protocol
addresses and namespace evidence, so the original texts can differ. `Gesperrt`
keeps validity independent of `Zustand`. Original bypass metadata and state stay
available in the technical topics. Unknown or expired coverage produces `UNKNOWN`.

The fallback area-1 folder is `Sicherungsbereiche/Bereich_1`. After occupancy
collection closes and the discovered verified area-1 status points have final
name outcomes, a panel name can replace it. At least two supported, correlated
known responses must agree, and every other known response from those points must
carry the same decoded name before sanitization. Blank, timeout and error
outcomes provide no name evidence. Missing, unresolved or ambiguous evidence
uses `Bereich_1`. A confirmed name forms a sanitized folder with the fixed
area-1 identity suffix `__0001`. The two example security paths above illustrate
the fallback and named layouts for the same area.

The verified security labels are 0530 `Unscharf`, 0531 `Intern_scharf`,
0532 `Extern_scharf`, 0533 `Alarm`, 0535 `Intern_bereit` and 0536 `Extern_bereit`.
Each label keeps its protocol address suffix. Unverified bits 0534/0537 and other
system status remain available in technical native topics.

A pending/unknown name creates no provisional path. A known final name can appear
as soon as its correlated reply arrives. Final blank, timeout and explicit error
outcomes have different stable labels under `Unbenannt`, retaining their protocol
group. A timed-out name can still have a valid OFF/ON state. Confirmed security
labels can appear immediately under the area-1 fallback folder. Original names
remain unchanged in technical JSON and scalar name fields.

## Deterministic segments

Every point name segment ends with `__XXXX` (uppercase four-digit address).
The named security folder uses its fixed area identity suffix `__0001`. These
suffixes make paths deterministic across scan order and restarts and avoid churn
when a second duplicate name appears. Different addresses never merge, including
names that sanitize identically. Names that differ only in discarded punctuation
can keep the same path at the same address; technical name fields preserve the
original distinction.

Names normalize to Unicode NFC. Unsafe runs, including whitespace, become one
underscore; leading/trailing underscores and hyphens are removed. The alphabet
is conservative Unicode lowercase/uppercase letters and decimal digits plus `_`
and `-`. German umlauts/ß, Greek and Cyrillic case letters survive; emoji, format
characters and characters outside that inspected controller alphabet do not.
There are no dots, slashes, NUL/control characters or MQTT wildcards in a segment.
The base is clipped to 96 UTF-8 bytes without splitting code points; its address
suffix adds six ASCII bytes. An empty sanitized known name uses `Name__XXXX`,
which is different from a panel returning blank text.

Primary sources inspected in temporary checkouts:
[ioBroker MQTT common.ts](https://github.com/ioBroker/ioBroker.mqtt/blob/f5b93e65f0c4639e199b44ad0070aaf5625e9692/src/lib/common.ts)
(`convertTopic2id` converts separators and whitespace) and
[js-controller tools.ts](https://github.com/ioBroker/ioBroker.js-controller/blob/2c0b0f1f34a3f2d7974c95c123b51b1eccb432a5/packages/common-db/src/lib/common/tools.ts)
(`FORBIDDEN_CHARS`). The projection uses a stricter subset rather than depending
on an adapter option to fix dots. Adapter-specific prefix rewrites and custom
ioBroker configuration still require local verification; hardware tests remain
pending. No dependencies are added.

## Retained lifecycle, renames and availability

The existing scoped schema-1 native inventory gains optional `readablePoints`
journal metadata for the numeric address, protocol group, final outcome and
bounded canonical token. A named security path also records its validated
`areaFolder` segment. The journal contains no dynamic state or arbitrary deletion topic.
Older inventories without this field remain readable. Validation requires the
exact complex400 scope, allowed protocol namespaces, exact address suffixes,
canonical safe tokens and confirmed security labels. All deletion topics are
reconstructed below the owned `native/Lesbar` subtree; retained input cannot name
a technical or unrelated topic for deletion.

New paths are published only after their inventory journal has been acknowledged
at QoS1. During journal recovery, no new readable paths are allocated. Recovery uses a
QoS1 subscription/probe barrier, not an assumed one-second absence timeout. See
[F2/F4 broker guarantees](REVIEW-FOLLOWUPS.md). The publisher keeps a reference to the existing current-state
source, not a second value history; after a delayed ACK it renders the latest
observations and their actual validity. Existing paths continue to coalesce updates
through the same MQTT queue and deduplicate unchanged payloads.

When an occupied address in the **same protocol group** has a confirmed final new
name/outcome, its obsolete readable paths become `UNKNOWN`. A rename can be cleaned
up even during partial occupancy, because this is not evidence that an address
disappeared. The transaction first acknowledges the inventory journal containing
old and new paths, then acknowledges the replacement leaf/leaves, then clears only
the exact obsolete readable leaves using zero-byte retained messages. The final
inventory removes retired path records only after those acknowledgments. A change
back to an earlier name, reset or MQTT epoch change aborts obsolete cleanup work.
Interrupted transactions retain all needed cleanup knowledge for a new process.
The same transaction retires a journaled standalone bypass leaf once the paired
readable replacement is acknowledged. The exact retained bypass leaf is cleared
while the paired and technical topics remain available. ioBroker may keep empty
objects for cleared paths and may need local reference updates.

An area-1 folder migration also uses the journal and replacement ACKs. Each
retained clear targets a specific verified status leaf in the obsolete folder.
While name discovery is unresolved, previously named leaves stay journaled so
the bridge can recover them after interruption. Cleanup uses exact topics only.
Older bridge versions cannot reconstruct named-folder paths from `areaFolder`.

A missing address, or a change to a different protocol namespace, is **not** a
same-point name change. Its old readable leaves stay `UNKNOWN` and journaled until
a completed collection explicitly proves that historical namespace/address empty,
without conflict. Global authority is stronger proof, not a requirement to retire
an individually proven-empty path. Unobserved addresses remain protected. See
[F3/F6 proof rules](REVIEW-FOLLOWUPS.md). Pending name
acquisition alone never clears an older path. Scalar technical topics remain
subject to their existing conservative cleanup rule. Exact-topic queue cancellation
prevents delayed old values from resurfacing and preserves unrelated prefix-sharing
publications. Reconnect restarts unfinished cleanup with the current connection
epoch; it does not initiate GMS rediscovery.

Panel reset, transport/liveness invalidation and retained-journal recovery replace
known old readable values with `UNKNOWN` until current observations and final names
permit new values. A new final timeout/error/blank path is distinct from a pending
query and can still show a valid OFF/ON value. A reporting area's `Gesperrt` is
UNKNOWN independently when its occupied paired bypass is missing or stale.

The global existing `<publishTopic>/status` retained `online`/`offline` topic and
MQTT LWT still determine bridge availability. An abrupt process/network failure
cannot atomically change every retained leaf to UNKNOWN: a retained ON/OFF is not
a live claim while global availability is offline (or the consumer's broker
connection is lost). `native/status.live` alone is insufficient after a process
crash because that JSON document can itself be retained. After restart the journal
allows old leaves to be invalidated before recovery. No new will topic or control
path is introduced.

This projection owns `native/Lesbar`; do not put unrelated publishers there.
Generated segments are safe for the inspected ioBroker ID conversion, but the
configured base prefix and any custom adapter rewrites remain the operator's
responsibility. MQTT retained deletion also does not guarantee deletion of an
ioBroker object already created by an adapter: local adapter settings may preserve
such an object without a retained broker value. No ioBroker database or object
management is performed by the bridge.

The readable journal is capped at 131072 paths; the shared retained publication
map is capped at 650000 entries, allowing technical and readable fields together.
If journal capacity is exhausted, a diagnostic is emitted and no unjournaled new
readable path is published; technical native data remains available. Missing-point
history is not guessed away to free space. The existing retained-inventory size
limit and broker packet limits also apply. No config flag disables/opts into this
projection, no dependencies or storage service are added, and no discovery,
transmit-scheduling changes. The later AP12 migration is documented separately.

## Pending hardware checks

The implementation is tested with anonymous synthetic points and mocked broker
callbacks, including JSON-payload mode, but the new readable projection has not
been verified on the user's ioBroker/hardware installation. The prior user-verified
F23 scheduling and working recovery are not changed or re-claimed as new tests.
See [the hardware checklist](HARDWARE-CHECKLIST.md) for the AP13 local checks. Do not
commit or share private names, captures or inventory/journal dumps from the panel.

Before a broker reconnect replays readable values, a cache-only hook re-renders
those values from the current store timestamps. This also handles a suspended
event loop whose expiry callback has not run yet: an expired ON is replaced by
UNKNOWN before replay, without duplicate writes or a GMS request. Existing selected
tombstones for retired paths are preserved. Technical replay behavior and the
hardware-verified F23 scheduler are unchanged.


For consumers, the [F9 availability rule](REVIEW-FOLLOWUPS.md#f9-consumer-availability-and-iobroker-requirements)
requires global LWT/broker connectivity AND individual native validity/generation.
ioBroker needs a script/automation or equivalent rule to expose an effective value;
browsable raw ON/OFF leaves alone are not a combined liveness guarantee. Zustand
and Gesperrt retain independent validity. An abruptly stopped process cannot clear
its retained leaves, and a retained native live document cannot substitute for LWT.
Subsequent F3/F6/F7 changes keep readable paths/values stable while adding scoped
absence proof, conflict masking and dirty-state work; unobserved paths remain protected.
