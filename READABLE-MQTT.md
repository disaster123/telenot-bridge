# AP13 readable MQTT projection

Native discovery also provides a German, names-first view under
`<publishTopic>/native/Lesbar`. It is always enabled with native discovery: there
is no new environment/config flag. Technical native JSON/scalar topics, static
management, HA flags, controls and discovery scheduling retain their behavior.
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
  Meldebereiche/Sperrstatus/Sperre__05F0        UNKNOWN
  Sicherungsbereiche/Bereich_1/Intern_scharf__0531  OFF
  Unbenannt/Meldegruppen/Leerer_Text__0003       OFF
  Unbenannt/Meldegruppen/Text_Timeout__0004      UNKNOWN
  Unbenannt/Meldegruppen/Textfehler__0005        OFF
```

German group labels are deliberate: `Meldegruppen` maps only protocol inputs,
`Meldebereiche` only reporting-area status, `Ausgänge` only ordinary supported
outputs. The bypass point remains independent under `Meldebereiche/Sperrstatus`;
reporting-area `Gesperrt` reuses the existing confirmed +0080 bypass projection.
Names do not decide grouping or pairing. Its validity is independent of `Zustand`.
Unknown/stale coverage produces `UNKNOWN`, never a fabricated OFF.

`Sicherungsbereiche/Bereich_1` is the verified area identity, not an inferred panel
name. Only confirmed bit meanings appear: 0530 `Unscharf`, 0531 `Intern_scharf`,
0532 `Extern_scharf`, 0533 `Alarm`, 0535 `Intern_bereit`, 0536 `Extern_bereit`.
They are separate status-bit leaves with address suffixes, not multiple areas.
Unverified bits 0534/0537 and other system status remain available in technical
native topics; the readable projection does not invent human status labels.

A pending/unknown name creates no provisional path. A known final name can appear
as soon as its correlated reply arrives. Final blank, timeout and explicit error
outcomes have different stable labels under `Unbenannt`, retaining their protocol
group. A timed-out name can still have a valid OFF/ON state. Confirmed security
labels need no text query outcome and therefore can appear immediately without
creating transient name paths. Original names remain unchanged in technical JSON
and scalar name fields.

## Deterministic segments

Every name segment always ends with `__XXXX` (uppercase four-digit address). This
is names-first, deterministic across scan order/restarts and avoids topic churn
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
