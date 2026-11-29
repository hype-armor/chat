# Independent presence MLS: phase boundaries

Status: proposed plan for #188, after draft PR #210. Presence remains disabled.
[ADR-0053](adr/0053-independent-presence-mls-state.md) defines the candidate design.
No phase completion alone authorizes activation.

## Primary contracts inspected

- `crates/chat-core/src/client.rs`: production `send` rejects presence; shared-ratchet
  helpers have `#[cfg(test)]`. A `Client` snapshot includes its provider and conversations.
- `crates/chat-core/src/mls.rs`: existing OpenMLS operations, identity checks,
  restricted-channel GroupContext extension, capability checks, and immutable marker checks.
  There is no generic presence-purpose API today.
- `crates/chat-core/src/presence_isolation_experiment.rs`: independent clients survive
  a lost presence stream. Provisioning and replacement are unauthenticated test fixtures.
- `crates/chat-core/src/presence_binding.rs`: exact-roster replacement validation and
  proposed local fence. It supplies neither first-use authority nor persistence.
- `docs/presence-replacement-persistence-blocker.md`: authority, recovery, registry,
  rollback assumptions, retention, and check-to-use gaps.
- `docs/experimental-presence-transport.md` and `docs/presence-transport-review.md`:
  current experimental routes, metadata disclosure, generation reads, and revocation limits.

## Phase 0: design and negative boundaries — this branch

Deliver this ADR and test plan only. Do not change Rust, protobuf, WASM, web
runtime, server routes, migrations, deployment, or feature flags. Keep PR #210's
production helper removal intact. Review the exact scope before implementation.

Completion: verify links, changed-file scope, and whitespace. Obtain independent
design review. Record unresolved findings; do not describe this phase as implemented isolation.

## Phase 1: implementable offline/core proof — separate follow-up

[Increment A](presence-typed-context-proof.md) adds a test-only typed context.
It does not complete this phase; the increment lists its remaining acceptance gaps.

### Allowed changes

Limit implementation to `chat-core` internal MLS purpose handling, a dedicated
presence context type, and native unit tests. Preserve the existing ciphersuite
and OpenMLS operations. Reuse the private extension/capability mechanism with a
distinct versioned presence value; preserve the existing restricted-channel value.

The dedicated type owns its own provider and conversation state. It exposes no
chat `send`, generic `Envelope` receive, or ordinary `Client` snapshot import.
A private candidate state must remain unusable until supplied binding checks pass.
Test fixtures can supply authority and consent snapshots. Name them as fixtures,
not a production authority. Do not create a public API that accepts an arbitrary
caller boolean such as `authorized: true` as sufficient authorization.

The proof can serialize only its isolated state for native restart tests. This
is not chat backup support or a production persistence implementation. Do not
relax ratchet limits or remove shared-ratchet failure regression tests.

### Exact completion tests

1. **Distinct state:** assert different direct and child IDs. Creating, sending,
   receiving, and replacing a child leaves the ordinary chat snapshot bytes unchanged.
2. **Purpose:** round-trip the presence marker through real Welcome and restore.
   Reject absent, unsupported, channel-purpose, or changed-purpose markers.
   Preserve ordinary and restricted-channel marker tests. Reject incompatible
   KeyPackages with no unmarked fallback, including KeyPackages that only
   advertise support for the restricted-channel extension type.
3. **Cross-context rejection:** feed a presence Welcome to the ordinary client;
   assert rejection and an unchanged chat snapshot. Reject ordinary/channel
   Welcomes in the presence type. Cross-feed snapshots and ciphertext; assert
   rejection without fallback or chat-state changes.
4. **Loss and reordering:** use 1 sender and 2 recipient devices with real OpenMLS.
   Hold a chat message, emit 1002 presence messages, and deliver only the latest
   to one recipient. Assert the failed child decrypt cannot prevent either device
   from decrypting the delayed and subsequent chat messages, before and after restore.
   Also delay chat behind 6 presence messages to cover out-of-order loss separately.
5. **Recovery mechanics:** after the failed child, create a fresh child under an
   explicit fixture-authorized newer replacement. Assert presence decrypts there;
   old-child traffic stays rejected and delayed/subsequent chat still decrypts.
6. **Binding:** reject wrong authenticated sender/device, recipient, direct ID,
   child ID, grant generation, replacement generation, and same direct/child ID.
   Reject duplicate, missing, additional, malformed, removed, or third-account
   leaves. Check equality of supplied authorized, binding, and actual MLS rosters.
7. **Replay and revocation:** reject stale replacements, A-to-B-to-A reuse,
   revoke-then-regrant replay, malformed/missing established fences, and capacity
   exhaustion. First-use fixtures must be explicit; empty local state is not authority.
8. **Unknown:** expiry, lost child, failed decrypt, missing grant, failed supplied
   authority lookup, and lifecycle invalidation prevent publication of that lease.
   They never emit offline or republish a cached lease as current authority.
9. **Snapshot exclusion:** restore the ordinary chat snapshot in a fresh client;
   assert no child ID, child keys, or presence events are available. The dedicated
   proof exposes no history, push, queue, backup, or generic chat-message output.
10. **Post-join roster changes:** exercise real MLS Add and Remove commits against
    a bound child. Reject presence send and accepted receive under its old
    authorization, even after restore. Require a fresh child and authorization.
    Check that these outcomes leave ordinary chat state unchanged.
11. **Failed candidates remain private:** after each rejected binding, attempt
    send, receive/publication, and serialize/restore. The candidate must never
    become usable. Assert that the established fence and active child are unchanged.

Run fast formatting and focused native tests before broader checks. Do not build
in the current low-disk environment. A later implementation must report actual
commands, results, and unrun checks. Native exclusion tests do not prove web or
server exclusion. Request an independent diff review before concluding the slice.

### Explicit non-goals

No WASM exports, worker store, consent UI, HTTP calls, routes, join delivery,
registry integration, account recovery, push changes, server activation, or live tests.
Do not use ordinary chat KeyPackage state for child joins in the proof.
Production KeyPackage publication, claim routing, and crash recovery remain unresolved.

## Phase 2: #186 authority and persistence prerequisites

This phase needs a separate reviewed protocol and implementation scope.

| Invariant | Required work; phase 1 cannot prove it |
| --- | --- |
| Authenticated first use | Bind sender device, recipient, selected direct conversation, current grant, and initial child to an authority. |
| Replacement ordering | Serialize concurrent replacements; retain generations and all used IDs across revocation and regrant. |
| Current device authorization | Bind exact current MLS devices to the selected direct conversation; reject stale or unrelated directory results. |
| Recovery and device changes | Preserve fences across linked/restored devices and surviving-account recovery; never silently re-enable revoked consent. |
| Durable use boundary | Commit candidate MLS state and fence atomically; recover consumed KeyPackages and lost responses without duplicate unsafe joins. |
| Current authority at use | Define check-to-use ordering, stale response rejection, partition behavior, and lifecycle revalidation. |
| Retention and capacity | Review deletion, privacy, storage limits, and fail-closed exhaustion; no silent fence eviction. |

The existing internal registry does not verify the supplied direct conversation's
membership, uniqueness, or authenticated first use. Online checks alone do not
solve check-to-use races. Server rollback and malicious-server protection are
not provided. Explicitly retain these assumptions in all review claims.

Completion requires real transaction, concurrent replacement, crash, abort,
revocation/regrant, stale response, and recovery tests. A restored server database
must be documented as outside the registry guarantee, not presented as protected.
If #186 remains unresolved, phase 1 stays an offline proof and phase 3 cannot proceed.

## Phase 3: disabled integration, then separate activation review

Only after phase 2 review, propose a bounded integration scope. Reuse existing
experimental transport where its reviewed guarantees suffice; this plan authorizes
no new route. Resolve provisioning delivery without ordinary chat history, durable
queues, backup, DeviceSync, or push. Do not silently reuse channel invitation paths.

Add isolated worker persistence, lifecycle fencing, and exact KeyPackage ownership.
Test aborted transactions, crash recovery, account switch, sign-out, revoked
devices, stale callbacks, restore, clock changes, lease aggregation, and expiry.
Test actual queue/history/backup/search/export/push exclusion across web and server.
Use disposable database services and multiple replicas for transport race tests.

Before activation, require explicit revocable per-recipient consent, metadata
disclosure, bounded abuse limits, old-client behavior, and independent privacy
and security review. A lost child remains unknown until authorized recovery.
Do not infer offline from expiry, polling gaps, disconnect, or suspension.
Release configuration must keep presence off until a separate activation decision.
