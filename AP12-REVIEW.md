# AP12 validation and critical self-check

This is the implementation agent's **self-review**, not an independent senior
review. The user will arrange a fresh separate review after implementation. No
PR or merge is requested/performed. Starting point: `b735f2e` on
`feature/native-discovery`. This is the historical AP12 validation snapshot;
subsequent PR #2 work and current results are in [F1–F9 follow-ups](REVIEW-FOLLOWUPS.md).

## Checked invariants

- Inspected all previous config keys, environment consumers, entry point,
  Docker/Compose and workflows. Runtime imports now use only `src/config.mjs`.
  Root `.env` is evaluated before consumers, with supplied environment precedence;
  absent `.env` is allowed. No generated/mounted config, static locations or runtime
  feature flags remain. General integer fallbacks, exact boolean JSON semantics,
  topic defaults, serial priority and TCP settings are preserved. The optional old
  command prefix and traffic timeout JS settings have named environment replacements.
- Typed FT1.2 records are the sole state source. The existing length/checksum
  validator, receive sequence/timestamps, per-address freshness/generation,
  serial/TCP queues, transmit arbitration and controls remain. Removed regex event
  parsing cannot overwrite current alarm state. Recognized responses never enter a
  raw message-discovery logger; malformed/unknown diagnostics remain.
- Verified the general alarm reader consults current store timestamps, rather than
  a cached static aggregate, both on explicit publication and before reconnect
  replay. Only area-1 0530–0533 bits apply, with alarm priority and exclusive arm
  mode. Missing/expired/conflicting coverage clears the retained value using a
  stable zero-byte payload (deduplicated), not disarmed. Panel reset cancels the
  exact old alarm topic before queuing unknown; delayed callback/reconnect tests
  prove stale arm values cannot be replayed as fresh. Virtual night is preserved.
- Supported command strings and byte encoder are preserved. Every transport write
  remains coordinated. The dormant MQTT fallback delegates to the same existing
  CommandHandler instead of a nonexistent service method. No new commands,
  mutating retries, address guesses or auto-switch behavior were introduced.
- F23's hardware-verified gate, occupancy/name acquisition, F16 deletion proof,
  technical JSON/scalars, AP13 sanitizer/identity and retained rename journal were
  not rewritten. Existing tests still cover split blocks, ambiguity, generation
  reset, stale callbacks, journal recovery, partial scans and bounded queues.
- Deleted static/HA publication and config paths completely, including root
  location duplicates, examples, HA dashboard/module, discovery log transport,
  unused legacy queues/formatter and command-extension API. No automatic cleanup
  of old static/HA retained topics was added. Manual cleanup is exact-topic and
  separately documented; native cleanup stays scoped and conservative.
- Dependency changes only remove unused direct packages/move lint-only code to
  development. No lockfile dependency version was upgraded. Serial native-binding
  install scripts remain enabled in the production Docker build; only the dev
  Husky prepare hook is omitted in its dependency stage. Explicit source copies
  and the context allowlist exclude old config, env files, logs and captures.
- Reviewed diff/source searches for old imports, sensor maps/positions/inversions,
  removed discovery flags and HA code. Removed flag names appear only in negative
  regression tests/documentation. CI no longer renames configuration directories.
  No private names, credentials, captures, inventories or installation files added.

## Automated validation

- Full Jest: **250 tests / 28 suites** on Node **22.23.5** (CI/image major version)
  and Node **20.19.2** (workspace default). `npm test -- --runInBand`.
- `npm run lint` and `git diff --check` pass.
- Fresh isolated production install from committed `yarn.lock` succeeds. Launched
  actual `npm start` with only anonymous root `.env`, production dependencies and
  synthetic local MQTT/TCP servers, with no `src/config`. Verified completed native
  acquisition, JSON/scalar/readable state in JSON-payload mode, general alarm,
  online/offline, one byte-exact ARM_NIGHT internal-arm transmission and graceful
  SIGTERM exit. Supplied obsolete native=false and HA/discover=true flags had no
  effect; no static/HA publication occurred. This is software smoke, not hardware.
- Compose example and workflow YAML parsed with PyYAML; checked env_file, by-id to
  `/dev/ttyTelenot`, numeric string GID20, no config/source mount or overriding
  environment block. **Docker/Podman are unavailable**: real `docker compose config`,
  image build/container startup, Alpine binding/permissions and device mapping
  remain pending. Do not describe YAML parsing as Docker validation.
- Remote CI results remain unverified here; local tests are not a CI claim.

## Test migration ledger

Baseline `b735f2e`: **336 tests / 30 suites**. Added config suite, removed HA/formatter/
legacy-queue suites, and adapted the following. Final: **250 / 28**. Lower totals
reflect removed behavior; no coverage percentage claim is made.

| File / behavior | Before | After | Reason / preserved regression |
| --- | ---: | ---: | --- |
| HomeAssistantDiscovery | 13 | 0 | Entire HA module/schema/retry behavior explicitly removed |
| Format | 1 | 0 | Color formatting used only by removed legacy state logging |
| LatestWorkQueue | 1 | 0 | Legacy-only work queue deleted; 10000-update coalescing/final-value regression now exercises real native MQTT queue |
| SocketHandler | 52 | 7 | Removed regex classification, static offsets/events, legacy diagnostics/discovery and static-ready flag tests. Typed framing, corruption, mixed records, unsupported namespaces, overflow/backpressure, transport failure and shutdown remain here or native protocol/transport suites |
| StateManager | 25 | 3 | Removed static inversion, positions, name/HA JSON and static aggregate tests. Source-driven alarm publication, empty unknown, pre-replay freshness and publication errors replace them; actual verified-bit/expiry/night/reset behavior remains in NativeState/NativeLifecycle |
| TelenotService | 27 | 25 | Only two static decodeHex tests removed; initialization, command encoding/checksum, failures and shutdown adapted to coordinator/native closure |
| CommandHandler | 26 | 20 | Six tests unique to unused addCommand extension removed; supported commands, virtual-night mapping and execution failures retained |
| Logger | 12 | 11 | Legacy formatter test removed; obsolete discovery transport test replaced by silent discover-to-info compatibility and no transport check |
| MqttHandler | 27 | 29 | Static publication race rewritten against typed alarm source; added stale/reset alarm replay and 10000-update native coalescing; subscription/epoch/cancellation/availability regressions preserved |
| Config (new) | 0 | 3 | Defaults/obsolete flags, all environment values/types and early .env/precedence independent of cwd |

NativeLifecycle keeps eight tests: the removed parallel static-map test is replaced
with all verified alarm modes, contradictory/stale coverage and recovery. The
opt-in-disabled test now proves unconditional native startup despite obsolete false
flags; mixed-record tests use actual typed current state. NativeTransport no longer
sets a native flag/removes static config; its TCP/serial timing/control/restart
regressions remain unchanged. Serial tests drop only their unused inter-byte-parser
mock, not transport cases. All other test counts remain unchanged.

## Remaining risks / separate verification

- AP13 actual ioBroker tree appearance is pending. Consumer dependencies on removed
  static/HA topics and historical diagnostics must migrate before production
  cutover. Old retained topics/adapter objects do not disappear by themselves.
- Empty/absent general alarm state is now the explicit unknown signal. Consumers
  that previously held the last known arm state must handle it correctly and honor
  global availability/LWT plus per-point validity. Broker/process outage cannot
  atomically invalidate every retained leaf.
- F16 authoritative extent is not proven by the user's returned 544/480 coverage
  or repeated identical responses. Missing-point deletion remains conservative;
  retained missing/renamed metadata can accumulate within existing bounded limits.
- GMS has no transaction ID. Extremely late identical replies to a new request
  cannot be distinguished absolutely. Existing correlation, quiet generations and
  bounded retries are retained; bare error codes never prove point disappearance.
- Only confirmed complex namespace/area-1 semantics apply. No guessed multi-area
  alarm computation or output controls. F23's reported 22.505 s gap is installation-
  specific, not a timing guarantee for other firmware/panels. Discovery may safely
  pause if the required real cyclic coverage never returns.
- Real Docker build/Alpine native serial loading, host GID/device permissions,
  AP12 hardware cutover and remote CI remain pending. The user-reported F23 hardware
  success is accepted prior evidence; it is not claimed as a new agent test.
