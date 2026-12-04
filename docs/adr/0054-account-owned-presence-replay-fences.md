# ADR-0054: Account-owned presence replay fences across device recovery

- **Status:** Proposed; documentation only, design review required
- **Date:** 2026-11-29
- **Deciders:** Owner approval pending; initial independent design review complete
- **Related:** ADR-0019, ADR-0022, ADR-0051; issues #186 and #188; draft PR #211

## Context

The experimental replacement registry retains replay history after device deletion.
Its device-scoped keys cannot transfer ownership, reuse fences, or limits to a recovered device.
Consent-generation stamps fix revoke/regrant within a scope, not surviving-account recovery.

Legacy history does not retain its sender account. When its device disappears, the
current database can lack the evidence needed to normalize ownership safely.
Presence remains disabled, and the registry has no active routes.

## Options considered

1. **Account-owned ledger with empty-only transition.** Retain stable ownership and
   account-wide denial sets. Reuse the existing globally empty cutover boundary.
2. **Complete mapped normalization.** Retain all legacy evidence and derive account
   ownership only from a complete authoritative mapping. Unknown ownership blocks transition.
3. **Conservative global orphan fences.** Apply unknown-owner group denials and capacity
   charges globally. This changes availability and retention policy; it does not prove ownership.
4. **New devices start empty or guess ownership.** Reject. Both approaches can erase
   surviving-account replay protection or allocation charges.

## Proposed decision

No decision is accepted yet. Recommend option 1 for the first implementation.
Specify option 2 as a separately reviewed future transition, not an automatic fallback.

Use account-owned group and operation denial sets, account-global replacement allocation,
retained device publisher slots, and account-wide lifetime budgets.
Bind current results to consent and both endpoint membership epochs.
Recovery retains fences and consent, but invalidates earlier contexts and device operations.
An atomic empty-only transition initializes account anchors and version markers; missing state
never proves first use. Stop-sharing at exhausted consent requires permanent outgoing denial,
without resetting counters or preventing account recovery.

The detailed [protocol and SQL transition proposal](../presence-account-registry-transition.md)
defines ownership, quotas, retry semantics, locking, normalization, deletion, and validation targets.
Its limits are proposals for review, not approved product policy.

## Consequences

The proposed design aims to prevent device churn from resetting replay or allocation state.
This outcome requires review and implementation. An internal ledger still cannot prove
MLS eligibility, first-use authorization, or safe client recovery.

Unknown legacy ownership blocks transition. Nonempty normalization requires a new reviewed
function; the current empty-only function must not silently change its contract.
Account-wide linkage and retained history require privacy and deletion review.
Database rollback and a malicious server remain outside the protection boundary.

No migration, runtime hook, route, flag, telemetry, or activation accompanies this ADR.
Initial independent review supported empty-only cutover as the proposed direction.
Implementation must wait for approval of the final protocol, lock graph, retention
and capacity policy, and transition.

## Validation

After design approval, use synthetic fixtures and disposable PostgreSQL to test both
ignored recovery regressions, account-wide reuse and limits, concurrent lifecycle changes,
empty-only cutover, crash recovery, scoped deletion, and numeric exhaustion. Test mapped
normalization and orphan rejection separately if that later transition receives approval.

Keep internal consistency tests separate from end-to-end authorization and security review.
No Cargo build or database test is required or claimed for this documentation-only draft.
