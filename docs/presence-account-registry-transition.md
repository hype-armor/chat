# Presence account registry: recovery and SQL transition proposal

**Status: Draft for design review. Not implemented or approved for activation.**

Historical design context: `1ce32c8` and draft PR #211. Related: #186, #188, ADR-0051.
The code observations below describe that design context. Review the current
lifecycle paths and lock dependencies before any implementation.

This document proposes internal database invariants for surviving-account recovery.
It does not define end-to-end presence authorization. Presence must remain disabled.
No migration, route, recovery hook, or live inventory collector accompanies this proposal.

## 1. Historical behavior and unresolved recovery scenarios

`0022_experimental_presence_replacement.sql` keys scopes by sender device, recipient,
and direct conversation. History survives device deletion, but ownership does not.
`0024_presence_replacement_consent_stamp.sql` binds new results and retries to consent.
It does not transfer group reuse fences or allocation limits to a replacement device.

The 2 ignored synthetic tests in `presence_replacement/security_regressions.rs` cover
these unresolved design scenarios. This draft does not report a new test result:

- `recovery_device_must_not_reactivate_retired_group`: a new device attempts to reuse A after A-to-B replacement.
- `device_churn_must_not_reset_allocation_limit`: a new device attempts to obtain another scope budget.

Account consent already uses a retained account-wide version in `presence_versions`.
`backup::restore` preserves that version and the selected audience. It deletes old
devices and their leases, then registers a new device for the same account.
The consent version is not a replacement sequence or a device-membership epoch.

The test prototype uses account-owned group and operation sets. It proves useful
model properties, but uses synthetic identities, one global mutex, and authorization stubs.
Its audience generations are per recipient, not account-global replacement generations.
Do not promote its SQL functions directly into production.

## 2. Recommendation and implementation boundary

Use an account-owned replay ledger with device-scoped active results. Preserve all
fences across device removal and surviving-account recovery. Use account-wide budgets.

Keep the existing empty-only cutover as the first supported deployment boundary.
Design normalization separately; never silently discard nonempty legacy history.
A complete mapped inventory can support a reviewed normalization transaction.
An inventory with unknown sender ownership cannot support exact normalization today.

The next implementation, after review, should expose internal functions only.
It must not add routes, enable flags, inspect live deployments, or register clients.
Only synthetic fixtures may supply migration inventories during development.

## 3. Exact ownership and proposed relational contract

The stable owner is `accounts.account_id`. It is not a username, device ID,
recovery secret, bearer token, recipient, conversation ID, or client-provided account claim.

Resolve the owner from the authenticated current device inside the transaction.
An initial lookup can identify candidate locks, but cannot authorize the operation.
After locking, recheck the device token and exact account association.
A deleted or changed association fails authorization.

The following table shapes describe constraints, not executable migrations:

| Proposed relation | Key | Required retained fields |
| --- | --- | --- |
| Account authority | owner account | membership epoch, replacement high-water mark, readiness, lifetime counts |
| Logical scope | owner, recipient, direct ID | retained scope identity; never delete on device churn |
| Publisher slot | owner, recipient, direct ID, sender device | latest replacement generation and active group; authorizing consent and both membership epochs |
| Used groups | owner, group bytes | immutable denial record; no device foreign key |
| Used operation IDs | owner, operation UUID | immutable denial record, including imported legacy UUIDs |
| Version-2 operation | owner, operation UUID | exact request, authenticated device, both epochs, consent, expected slot generation, result generation and group |
| Legacy provenance | full original history key | proved owner and unchanged original fields; no retry authority |
| Transition state | singleton | mode and completion state for the fenced legacy inventory |

All compound foreign keys must include `owner`. A row cannot reference another
account's scope, slot, operation, or group through an incomplete foreign key.
Group and direct IDs keep the existing 1-to-256-byte bounds. Do not reinterpret bytes.
Generations and epochs use positive bounded `BIGINT`, at most `9007199254740991`.
An empty high-water mark can be 0. A readiness state is never inferred from missing rows.
A publisher slot can retain a positive generation with no active result. Do not copy the
legacy constraint that equates generation 0 with a null active group. Invalidation clears
active authority, never the retained generation.

Account authority and denial rows must not reference devices with deletion cascades.
Sender and recipient account deletion have distinct handling, described below.
Membership epochs are internal counters derived from existing lifecycle transactions.
They require no client tracking or additional live directory queries.

### Account-wide budgets proposed for review

Use these explicit first-version limits, not dynamically allocated per-device budgets:

- At most 1,024 lifetime logical scopes per owner, across all recipients and direct IDs.
- At most 1,024 lifetime publisher slots per owner, including removed devices.
- At most 1,024 retained used groups per owner, across every device and scope.
- At most 1,024 lifetime replacement operations per owner.
- At most 100 currently selected recipients, as in the existing consent store.

These are deliberately stricter than legacy per-device/per-scope limits. They are
proposed availability policy, not an already accepted product limit.
A device change cannot reset any count. Deduplication must not invent free operations.
An exact current retry consumes no additional capacity. A new committed replacement
consumes 1 operation and 1 unused group, plus any new scope and publisher slot.

Never evict denial records to make room. Capacity exhaustion rejects new replacements.
Revocation, device removal, and recovery must still work when replacement capacity is full.
A permanently fenced presence account can retain consent but cannot publish usable contexts.
Global storage budgets also need review; per-account limits do not bound account creation.

## 4. Replacement generations, retry, and validation

The server allocates each new replacement generation from the owner's high-water mark:

```text
new_generation = owner.high_water_mark + 1
```

The request includes the expected current generation of its publisher slot.
A new slot expects 0. The caller cannot select a lower generation or reset the account counter.
Unrelated slots can create sequence gaps; a current slot need not equal the account high-water mark.
Allocation and result publication commit in one transaction. An aborted allocation changes nothing.
At the numeric limit, fresh allocation fails closed. It must not wrap or reseed.
Classify exact retries before applying fresh-allocation capacity and high-water
checks. A current retry consumes neither capacity nor a generation. It must still
pass readiness, authentication, current grant, endpoint epoch, and slot checks.

Before a fresh replacement, check current device authentication, exact grant generation,
both account membership epochs, expected slot generation, and every account-wide budget.
Reject a group found anywhere in that owner's used-group set. This includes another
recipient, direct conversation, device, or earlier grant. Other accounts use independent sets.
A group ID is not proof of membership or authorization, even when it is globally unique by convention.

Operation UUIDs have account-wide scope. Reusing an ID for another request is a conflict.
An exact version-2 retry succeeds only when all of these facts still match:

1. The authenticated sender device and owner match the committed operation.
2. Recipient, direct ID, expected slot generation, requested group, and consent match.
3. Both current membership epochs equal the recorded epochs.
4. That publisher slot still names the operation's exact result generation and group.
5. The authorizing grant is still current.

A later replacement in another slot does not supersede this slot. A later replacement
in this slot, revoke/regrant, or membership change prevents the old retry from succeeding.
An ambiguous response permits only an exact retry or an authoritative read. Never retry
as an unconditional write. No successful response can recall bytes already delivered.

Validation checks the full publisher-slot tuple, current device eligibility, consent,
and both membership epochs. It is a database point-in-time result only.
It does not prove MLS membership, authorize a later send, or solve client check-to-use races.

## 5. Recovery, enrollment, removal, and lock order

The future implementation must use one ordering in every participating writer:

1. Lock involved `accounts` rows in account-ID order.
2. Lock relevant current devices in device-ID order; recheck authentication and ownership.
3. Lock relevant link-request rows in stable key order, for enrollment or its invalidation.
4. Lock account consent-version rows in account-ID order, when the operation changes consent.
5. Lock grants in sender/recipient order, when the operation uses or changes grants.
6. Lock involved account-authority rows in account-ID order.
7. Lock logical scope, publisher slot, and operation rows in stable key order.

Only the reviewed transition and atomic new-account registration can initialize ready authority.
Existing-account operations must not insert missing ready authority, even under an account lock.
Readiness checks cannot turn an absent row into proof of an empty legacy inventory.
Use account locks to serialize budget allocation; do not count then insert without a lock.
Do not acquire an account lock after holding a device lock.

In the historical design review, `backup::restore` locked the account before old devices.
Enrollment completion locked the link request before `create_device` locked the account.
Do not assume these observations describe the current lock graph. A partial rollout is unsafe.
Audit current `backup::restore`, `auth::create_device`, device linking, device removal,
account deletion, `presence::set_grant`, and all new registry functions together.
Approval and completion must record and recheck membership epochs.
Recovery must invalidate pending approvals from an older epoch, including previously approved links.
The future link-request schema must retain the approval's account membership epoch.
Completion must check it after account/device locks and before registering the device.
Only then can completion advance the epoch for its own newly admitted device.
If global budgets are added, their serialization lock must precede account locks everywhere.
Require a complete lock dependency graph before implementation, including existing
backup and rate-limit locks, implicit foreign-key locks, and cascade deletes.
Changing one helper does not establish the ordering.

A sender or recipient device roster change advances that account's membership epoch
in the same transaction as the device change. Recovery advances it once for the complete
old-device deletion and new-device creation, not once per deleted device.
Consent and replay ledgers remain retained. Old device leases disappear through existing cascades.
Publisher slots need no peer-wide rewrite: their recorded epochs no longer match.

Both endpoints' epochs matter. Recipient recovery must invalidate contexts that still
include the recipient's retired devices, even when the sender's account did not change.
Recipient validation must find its transition- or registration-created authority anchor.
It must not create ready authority for an existing recipient. Missing state fails closed,
including when a related slot survives.

At epoch exhaustion, permanently fence that account's presence authority. Recovery and
revocation must remain possible; do not reject account recovery merely to preserve presence.
A blocked readiness state makes all related validation fail without resetting any fence.

Consent exhaustion also needs a new explicit denial path. The historical `presence::set_grant`
implementation rejected changes when the consent version reached its maximum. This proposal must not
inherit that restriction for a stop-sharing request. Under the account-first lock order,
a stop that cannot advance consent must permanently deny all outgoing presence for that owner.
In one transaction, mark its authority permanently denied, remove its outgoing grants and
leases, and clear its active publisher results. Retain every counter and replay record.
This conservative fallback stops all selected recipients, not only the requested recipient.
It requires no counter increment and cannot be undone by regrant, device churn, or recovery.

Every future publish, poll, generation, consent, replacement, and validation path must consult
the permanent-denial state before returning positive authority or presence. A missing denial
check blocks integration. Clients must treat denied or unavailable authority as unknown and
must not reuse cached positive consent. Bytes already authorized cannot be recalled.
Permanent denial is not represented by an incremented or wrapped consent generation.
It still permits device recovery, ordinary chat, and account deletion. It never permits new
presence contexts for that surviving account. Review this availability trade-off before implementation.

If replacement commits before recovery, recovery invalidates its epochs. If recovery commits
first, the old device fails authentication. A grant revocation similarly precedes or follows
the locked authorization point. A response can arrive after its authority becomes stale.
Clients must therefore keep lifecycle fences and establish current authority independently.

## 6. Legacy ownership: what the database can and cannot establish

For a legacy scope, join `sender_device` to the current `devices` table. A surviving
row supplies its current account association. Under the historical immutable-association
invariant, that association can establish the legacy owner. Verify that invariant in review.

A deleted device has no such association. The legacy tables retain its UUID, not its account.
The recipient, direct ID, group bytes, consent generation, and current audience cannot
recover the sender account unambiguously. Multiple accounts can have the same numeric generations.
Recovery credentials prove the surviving account, not ownership of an arbitrary old device UUID.
A caller-supplied mapping, username match, or recipient guess is not sufficient evidence.

Do not collect extra historical mappings from live clients to fill this gap.
Do not infer that an unmapped device belonged to a deleted account. Its account might survive.
Do not assign orphan history to the first recovered account that asks for it.

### Options compared

| Option | Feasible guarantee | Cost and deployment boundary |
| --- | --- | --- |
| Existing empty-only cutover | Complete fresh start with no legacy fences to transfer | Recommended first implementation; any legacy row blocks it |
| Fully mapped normalization | Preserve account ownership and all denial facts from complete legacy inventory | Needs a new reviewed transition function, lifecycle fencing, budgets, and provenance checks |
| Orphan quarantine plus per-account admission | No exact ownership guarantee | Unsafe if unrelated-looking orphan history actually belongs to the admitted surviving account |
| Global conservative orphan fences | Reject orphan groups for every account and charge unknown history against every possible owner | Can preserve selected negative checks, but causes global denial and cannot recover exact ownership; separate policy required |
| New device starts empty | None across recovery | Reject; reproduces both ignored regressions |
| Delete old rows or reassign them by guess | Removes or invents authority | Reject |

Until an independently reviewed ownership source exists, any unmapped legacy scope or
history row blocks global account-registry transition. Account-local success cannot prove
that unknown history belongs elsewhere. Retain the frozen or disabled inventory for review.
Do not silently switch to global conservative fences as a fallback.

## 7. Transition and initialization contracts

### Recommended empty-only transition

A schema migration can install inert tables, but must not initialize authority or select
a new mode during ordinary startup. The future reviewed transition uses this atomic sequence:

1. Fence and drain all legacy registry, account creation/deletion, and device lifecycle writers across replicas.
2. Lock the transition state, legacy tables, accounts, devices, and relevant consent tables under the exclusive maintenance order.
3. Require both legacy tables to be globally empty, including generation-0 scopes and any orphan history.
4. Require the target ledger to be empty and the durable mode to remain legacy-disabled. Reject partial or conflicting target state.
5. Create an authority anchor for every existing account: membership epoch 1, high-water mark 0, lifetime counts 0, and internal readiness ready.
6. Mark each account as initialized for registry version 2 in the same transaction. This marker is not consent or activation.
7. Preserve existing consent versions and selected grants unchanged. Create no active result, retry authority, or fabricated consent stamp.
8. Call the unchanged `presence_freeze_empty_legacy()` and record the version-2 mode and completion marker in the same transaction.
9. Verify that every existing account has exactly 1 matching marker and anchor, and that every new replay relation remains empty. Commit once.

Initializing an anchor for an account does not select recipients or authorize first use.
It supplies an unambiguous epoch and empty ledger only because the complete legacy inventory
was proved empty. Grant authorization and end-to-end first-use validation remain separate.
The transaction uses existing database identities, not client uploads or new live discovery.
Its additional per-account storage needs quota and privacy review before implementation.

Every later account creation must create its version-2 marker and empty authority anchor
in the same transaction as the account. Old account-creation binaries must be fenced before
mode transition. Account recovery must find the surviving account's existing marker and anchor;
it must never call the new-account initializer or reset a ledger.

In version-2 mode, a missing marker, missing anchor, mismatched version, partial target relation,
or inconsistent readiness is an integrity failure. Deny registry use; never repair it by
assuming first use. No runtime insert-on-missing path is permitted. Lifecycle operations that
must proceed despite missing authority must first establish a persistent denial on the existing
account row, not recreate a ready empty ledger. The implementation must review this integrity-denial path
and ensure registry reads fail closed until it is durable.

A transition retry can verify an exact already-committed completion, but must not seed anchors again.
An ambiguous result requires a durable mode read. If the transaction aborted, the prior mode,
guard state, and inventory remain intact. A missing completion record never authorizes version-2 use.
After successful transition, no fallback to the legacy writer or earlier binary is permitted.

### Fully mapped normalization alternative

This is an alternative future transition, not permission to bypass `0023` today.
The current `presence_freeze_empty_legacy()` must retain its empty-only contract.
A nonempty transition requires a separately reviewed function and deployment gate.

Before transition, all presence registry writers and device/account lifecycle writers
must be fenced across replicas. Drain existing transactions before taking transition locks;
a timeout or uncertain writer fence aborts transition. Ordinary chat availability must not depend on enabling presence.
The implementation must specify this maintenance gate; this document does not implement one.

The future transaction must perform these steps:

1. Lock the transition/guard state, legacy tables, and source ownership tables under a reviewed exclusive maintenance order.
2. Confirm that the writer fence is effective; verify the complete scopes and history inventory, including orphans.
3. Require exactly 1 proved owner for every source scope and history row. A missing or contradictory mapping aborts.
4. Check source constraints, foreign keys, active-result/history consistency, byte bounds, and generation bounds. An unexplained inconsistency aborts.
5. Copy every original scope/history row into immutable legacy provenance with its proved owner and original key.
6. Build owner-wide used-group sets from every historical group. Deduplicate denial bytes, but retain every provenance row.
7. Build owner-wide used-operation-ID denial sets. Legacy duplicate UUIDs across scopes are denial entries, never ambiguous retry records.
8. Create retained logical scopes and publisher slots from their original keys. Clear every active result, including stamped current results.
9. Seed each account high-water mark with the maximum legacy scope and history generation for that owner. Never renumber old results.
10. Preserve null consent stamps as unknown provenance. Do not issue version-2 retry authority for any legacy operation.
11. Create version-2 initialization markers and authority anchors for every existing account under the fenced current device snapshot; retain consent and selected grants unchanged.
12. Reconcile source row counts and original keys, denial sets, high-water marks, and lifetime counts before marking transition complete.
13. Atomically freeze legacy writes and record the new mode. Retain the original source tables read-only.

For an account with multiple source scopes, counters can overlap. The maximum supplies
only a new ordering floor; it does not establish an order between earlier source operations.
Imported history remains original provenance, not newly authenticated account-global operations.
A legacy UUID or group repeated in different scopes must deny future reuse everywhere for that owner.

The lifetime operation count includes every imported history row, not merely distinct UUIDs.
Logical scopes count distinct owner/recipient/direct tuples. Publisher slots count distinct
original owner/recipient/direct/device tuples, including generation-0 scopes and retired devices.
Used groups count distinct bytes per owner. Retain all imported denial facts even above proposed caps.

An account over any budget cannot create new replacements. It must not lose history,
receive a reset counter, or gain capacity through recovery. Exact policy for admitting an
over-budget account must receive review; the default is blocked readiness, not truncation.
A maximum high-water mark similarly leaves that account fenced for new replacements.

A failed, interrupted, or ambiguous transition must not select a mode from client caches.
Check the durable transition record before any registry use. If commit succeeded, only the
new mode can write; if it did not, presence remains disabled and the old inventory remains intact.
Never rerun a successful normalization against already transformed state.

### SQL review sketches

These sketches are documentation, not deployment commands. Evaluate them only against
synthetic fixtures after review. Do not execute them against a live inventory.

An ownership inventory must include scopes with no history and history with no surviving device:

```sql
WITH source_devices AS (
    SELECT sender_device FROM presence_replacement_scopes
    UNION
    SELECT sender_device FROM presence_replacement_history
)
SELECT count(*) AS unknown_owner_devices
FROM source_devices s
LEFT JOIN devices d ON d.device_id = s.sender_device
LEFT JOIN accounts a ON a.account_id = d.account_id
WHERE a.account_id IS NULL;
```

A zero result proves only that the current join is complete. Historical immutability,
source consistency, writer fencing, and the other normalization checks remain required.
The query must not become a new live telemetry or inventory-upload path.

Proposed negative constraints include these account-scoped keys:

```sql
-- Conceptual constraints on proposed tables; not an executable migration.
PRIMARY KEY (owner, group_id)       -- used_groups: no cross-scope reuse
PRIMARY KEY (owner, operation)      -- used_operation_ids: no cross-scope retry ambiguity
PRIMARY KEY (owner, recipient, direct_id)
                                  -- logical_scope: no new budget per device
PRIMARY KEY (owner, recipient, direct_id, sender_device)
                                  -- publisher_slot: exact authenticated sender
CHECK (high_water_mark BETWEEN 0 AND 9007199254740991)
CHECK (membership_epoch BETWEEN 1 AND 9007199254740991)
```

The future transaction must lock the account before allocating from its high-water mark.
Unique constraints supplement that lock; they do not serialize all budget counts by themselves.
A retry reads the immutable operation before attempting a new allocation.
Unknown sender ownership blocks normalization. With ownership established, a null legacy
consent stamp can remain as historical provenance for denial records, never as retry authority.

## 8. Deletion, retention, metadata, and rollback

Device removal, grant revocation, recipient removal, and recovery never delete owner denial records.
Deleting a recipient can clear active results and its selected grant, but must retain the
surviving sender's group and operation fences. Otherwise the sender could reuse retired contexts.
No recipient foreign-key cascade may remove those denial records or reduce lifetime budgets.

For permanent deletion of the owner account, a future reviewed deletion transaction can
remove only that owner's authority, slots, operations, and denial records after fencing writers.
It must not remove another surviving owner's fences merely because this account was a recipient.
At the historical baseline, registration generated fresh account and device UUIDs in `auth.rs`.
This proposal assumes deleted account UUIDs are never reassigned or recovered. Verify that policy,
including operator restore procedures; random UUID allocation alone does not enforce it.
If account identity can return, deleting its fences is not safe and this deletion option is unavailable.
Unknown-owner legacy rows cannot be deleted through an account-scoped request based on a guess.
Their retention/deletion policy remains a deployment blocker when ownership cannot be established.

This design accepts no new live metadata collection. It uses fields already present in
experimental requests, existing device ownership, and internally derived counters.
Account normalization does make linkage durable after device deletion. Account-wide group and
operation linkage and retention therefore need explicit privacy review before implementation.
Do not add status plaintext, audience broadcast, telemetry, directory discovery, or client inventory uploads.
Synthetic inventory reports must not contain real account/device/conversation identifiers.

The server must be honest and its database must preserve committed state. Server database
rollback can restore old counters, consent, membership epochs, transition state, and reuse capacity.
Neither this ledger nor the proposed epochs detect that rollback. A malicious server can bypass checks.
No recovery, migration, backup, or operator action may claim protection against those threats.
A restored client must reconcile online; local backups and DeviceSync cannot reset server authority.

## 9. Required validation after design approval

No tests in this section were run for this documentation-only proposal.

- Reproduce both ignored regressions using account-owned denial sets and lifetime budgets.
- Reuse A across another device, recipient, direct ID, grant, and recovery; reject every attempt for that owner.
- Confirm different owners do not accidentally share an account-local denial namespace.
- Exhaust scope, publisher-slot, group, and operation budgets; recover devices and confirm no budget resets.
- Race exact retry, fresh replacement, revoke/regrant, device enrollment/removal, and actual backup recovery in both lock orders.
- Recover a recipient account and reject contexts with its earlier membership epoch.
- Test numeric exhaustion.
- At the maximum consent version with an active grant, stop sharing. Verify the
  permanent denial, removal of positive active results, and unchanged counters and
  fences across retry and recovery. Verify ordinary account recovery still works.
- Exhaust replacement capacity and the high-water mark. Only an exact, still-current
  retry may succeed; deny new allocations without changing any record.
- Exhaust consent, membership, and replacement counters together; stop sharing through permanent denial without advancing or resetting counters.
- Test atomic empty-only initialization, later account admission, repeated transition, missing anchors/markers, and stale account-creation binaries.
- Test nonempty sources, including generation-0 scopes and orphan history, and confirm the empty-only function rejects them even if the guard is frozen.
- Crash before transition commit and lose a committed response; establish exactly one durable mode without duplicate initialization. An abort preserves the prior guard state.
- Delete one account and retain every other owner's fences.
- Document the expected failure under restored server state. Do not label it a passing rollback-protection test.

Only after separate approval of mapped normalization:

- Normalize a complete mapped inventory and verify unchanged source keys, retained denial sets, maximum floors, counts, and cleared active state.
- Test overlapping generations, repeated legacy operation UUIDs, and generation-0 scopes without creating retry authority. Verify that null legacy consent stamps remain historical only.
- Reject unknown device ownership, orphan history, contradictory mappings, incomplete inventory, and inconsistent active results without partial import. Reject ambiguous orphan deletion.
- Crash before normalization commit and lose a committed response; establish exactly one durable mode without duplicate import.

An independent reviewer must approve ownership provenance, lock dependencies, quotas, retention,
transition atomicity, and the absence of new live metadata collection before implementation.
End-to-end review must separately cover exact MLS device eligibility, consent UX, first use,
client join crashes, stale authority responses, expiration to unknown, and no history/backup/push.
Passing internal database tests cannot close those authorization and activation blockers.
