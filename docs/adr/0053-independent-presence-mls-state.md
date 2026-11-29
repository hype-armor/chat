# ADR-0053: Independent MLS state for disposable presence

- **Status:** Proposed; offline proof only, not activation approval
- **Date:** 2026-11-29
- **Related:** ADR-0002, ADR-0022, ADR-0034, ADR-0051; #188, #186, draft PR #210

## Context

Latest-only presence loses MLS generations. On the ordinary chat ratchet, this
can prevent later chat decryption. Increasing ratchet limits does not solve loss.
PR #210 removes production shared-ratchet helpers. Its separate-client experiment
proves isolation mechanics, not authorized provisioning or replacement.

## Options considered

1. Share the chat ratchet or increase its limits. Reject: loss still affects chat.
2. Add another cryptographic protocol. Reject: outside scope and review requirements.
3. Use independent OpenMLS state. Propose: reuse existing MLS operations and the
   authenticated private GroupContext marker pattern, with a distinct purpose.

## Decision

Presence must remain disabled. Develop an offline/core proof before integration.
Use the existing OpenMLS implementation and ciphersuite. Do not add cryptography,
routes, transport integration, UI, or release flags in this slice.

### State and purpose isolation

A presence context must own its own OpenMLS provider, conversation map, ratchets,
and snapshot domain. It must not borrow the ordinary `Client` provider or store.
Different conversation IDs in one shared client are insufficient: its snapshot
can include both contexts and enter chat backup or device sync.

The direct conversation and presence child must have distinct IDs. Each replacement
must use a fresh child ID. A versioned `Presence` purpose must be authenticated
in MLS GroupContext, checked at join and restore, and immutable across commits.
Reuse the marker/capability mechanism in `mls.rs`; do not reinterpret the existing
restricted-channel `[1]` marker as presence. Preserve existing channel semantics.
Unsupported purpose or KeyPackage capability must fail closed, without unmarked fallback.
An advertised GroupContext extension type does not prove support for its presence
payload. Require distinct presence-purpose capability evidence; channel support alone
is insufficient. Phase 1 can use fixture-issued presence KeyPackages only.

Purpose identifies a context; it does not authorize a join, an audience, or a grant.
The ordinary chat path must reject presence-purpose Welcomes before registering
state. The presence path must reject ordinary and restricted-channel contexts.
Neither path can fall back to the other on parse, decrypt, or restore failure.
An isolated presence API must accept only validated presence payloads, not text,
attachments, chat `Envelope`s, or durable send operations.

### Provisioning and exact roster

Each child belongs to one directional scope: authenticated sender account/device,
recipient account, and explicitly selected direct conversation. Consent and
replacement generations are separate values. Reverse-direction sharing requires
its own grant and child. Group membership never implies consent.

Only that current sender device can propose provisioning or replacement for its
scope. A recipient must independently establish the current grant, direct-chat
association, device authorization, and replacement authority. A server roster,
outer envelope, marker, or binding payload alone cannot establish these facts.

The authenticated child binding must carry the direct ID, child ID, recipient,
consent generation, replacement generation, and canonical exact MLS device roster.
Its sender identity must come from MLS authentication. Require equality between:

- The binding roster, without duplicate or malformed identities.
- The actual joined MLS roster.
- The independently authorized current devices for these 2 accounts in the selected direct conversation.

Require both the proposing sender and accepting recipient device in that roster.
Every identity is the existing 32-byte account-plus-device identity. Another
account, omitted device, additional device, or stale device invalidates the plan.
Each device validates independently; account identity alone is insufficient.
A roster change pauses send and accepted receive under the old authorization.
Require a freshly authorized child ID and generation; do not reauthorize the
changed child in place or use automatic device sync.

This exact-roster rule follows `presence::binding::accept_replacement`. It does
not upgrade `valid_event`, whose two-account check alone does not enforce equality.
No surviving device, missing compatible KeyPackage, or uncertain association means unknown.

### Replacement and consent

A lost or unusable child must not be repaired by consuming chat generations.
Stop use and show unknown. Replacement requires a new child, current consent,
exact current roster, and a strictly newer replacement generation in the same scope.
Consent generation alone cannot order replacements. Regrant cannot revive an old child.

Retain used child IDs and replacement fences across revocation and recovery.
Reject A-to-B-to-A ID reuse, stale generations, and stale authority results.
Capacity exhaustion fails closed; do not evict fences to permit progress.
An empty fence cannot establish first use. #186 must establish that authority.

Before use, atomically commit the isolated MLS snapshot and proposed fence.
Revalidate account, device, consent, roster, and authority after asynchronous work,
under the owning mutation lock. An aborted or ambiguous commit invalidates the
in-memory candidate. KeyPackage consumption also needs crash-safe join recovery.
A marker or successful native join does not satisfy these requirements.

### Lifetime and exclusion

Short leases expire to unknown, never proof of offline. Missing polls, suspend,
connection loss, failed authority reads, failed decryption, or lost child state
also mean unknown. Clear the affected device lease; other independently current
device leases can still contribute to account aggregation. Never reuse cached
leases as authority. Sign-out and account switch immediately fence pending work.

Presence payloads, ciphertext leases, bindings, child keys, and snapshots must
stay outside history, search, export, chat backup, DeviceSync, push, and the
durable queue. Local security fences are not history and must survive required
revocations. Restored chat backups cannot restore consent or usable presence.
A future isolated local store needs atomic writes, lifecycle fencing, and a
reviewed cleanup policy. No such production store is implemented by this ADR.

## Consequences

Loss in a presence child cannot advance the chat ratchet. Presence can remain
unknown until an authorized replacement succeeds; availability is not guaranteed.
Additional child IDs, device relationships, and timing expose metadata to the
server. Existing experimental polling and registry disclosures still apply.
No parent-wide announcement, child directory, or ordinary chat transport is proposed.

#186 blocks authenticated first use, durable replacement authority, revocation and
recovery fencing, check-to-use ordering, and safe join persistence/retry. The
experimental registry is internal, not a complete authorization boundary.
Its rollback protection assumes an honest durable server without database rollback.
Independent privacy and security review must assess metadata, retention, deletion,
and recovery before any production integration or activation.

## Validation

Follow [the phase boundaries and completion tests](../presence-independent-mls-phases.md).
Offline tests can establish type separation, MLS purpose checks, loss isolation,
and fail-closed validation against supplied authority snapshots. They cannot
establish that those snapshots are current or authorize production use.
