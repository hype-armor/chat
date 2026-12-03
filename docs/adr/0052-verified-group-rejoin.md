# ADR-0052: Verify an ordinary group rejoin in person

- **Status:** Proposed
- **Date:** 2026-12-03
- **Related:** [#217](https://github.com/hype-armor/chat/issues/217), ADR-0016, ADR-0020, ADR-0022, ADR-0035

## Context

A device keeps local history after an MLS commit removes it. Its inactive MLS snapshot cannot authenticate the lineage of a later Welcome with the same group ID. The relay membership table controls delivery, not group authenticity. The existing client defers new traffic for a group the device left; this keeps other conversations usable, but does not restore membership.

## Options considered

1. **Explicit verification.** A trusted current member and the returning user verify the exact invitation in person. The returning user authorizes binding the existing history to that candidate.
2. **Automatic recovery authority.** Pin a recovery authority before removal. This needs policies for custody, handover, compatibility and legacy devices. It cannot help already-removed devices that lack a pin.

## Decision

Use explicit verification for an ordinary group. Both people recognize and trust each other outside Chat and scan directly from the participating devices. QR records bind bytes; they do not authenticate people. Do not send codes through Chat, accept forwarded screenshots, or use a short matching number. A user must explicitly authorize the rejoin.

The returning worker generates a 32-byte random request nonce. The request expires after 10 minutes and does not survive a restart. The issuer claims one exact device from the existing key directory, matches its MLS identity and public signing-key fingerprint, and sends one Add and one Welcome through the existing combined transport. An approval requires an accepted response for that request on the same socket and a locally persisted commit. A pending proposal prevents this Add because OpenMLS could otherwise consume a removal not reflected in the relay roster. A relay epoch hash or an uncertain send does not authorize an approval.

The approval includes the exact original group, both device identities and key fingerprints, exact request, KeyPackage hash, Add and Welcome IDs and hashes, post-Add epoch and expiry. Its 320-byte fixed-width body has a 32-byte SHA-256 digest over the prefix `hype-armor/chat ordinary-rejoin verification v1` (with a trailing NUL) and the body. SHA-256 uses the canonical Prost envelope for each envelope hash, not mutable WebSocket framing bytes.

On receipt, check the exact approved Welcome. The client must have authenticated prior removal on this same device. The pinned OpenMLS implementation sets persisted `Inactive` when a staged commit records self-removal; the client also checks the device leaf is absent and refuses active, missing, pending or restricted state. Any dependency change must review this invariant. A detached client checks the single Welcome secret and corresponding non-last-resort KeyPackage, authenticated group ID, epoch, restriction marker and Welcome sender before installing anything. Reject by discarding the copy; never stage a candidate on the live provider.

Commit the replacement MLS and app snapshot in one encrypted local transaction. Keep existing history records and do not resend pre-rejoin ciphertext. Bind an ordinary group attachment to the displayed rejoin generation before the UI prepares media and to the MLS epoch before the worker prepares the file. Ask the user to review and retry if either changes before local acceptance. Do not restore saved admin powers or read them from linked-device sync during bootstrap. Bootstrap group metadata from the invitation's authenticated verifier, including a roster with no admins, then apply ordinary group rules. A returning device does not inherit its saved role or assume that a sibling leaf survived its absence. An existing device retains its role if its account stayed in the roster. Updated devices require an explicit grant from a current admin for a new or returning member. The optional encrypted `GroupInfo.granted_admin` field distinguishes that action from a rename or a cached list. The receiver accepts an explicit grant only at its current authenticated MLS epoch. An older grant cannot cross a removal and later Add. If an epoch change interrupts an explicit grant, an admin can send it again from group details. An older client can still manage existing roles, but must update to make an explicit grant. An established group stays a group when its last admin or all but two accounts leave. Publish and ACK afterward. Retain one latest acceptance record per group for that device, outside backup and sync. The exact delivery ID and hash allow ACK after restart or lost ACK. Defer traffic from before the join or ahead of the current epoch without treating an unauthenticated header as acceptance proof.

A second worker must not overwrite the snapshot after ACK. On browsers with Web Locks, every current app tab uses the same existing lifetime storage lock. A second tab waits without opening the database or queuing commands. The lock releases when the first worker ends. Browsers without Web Locks can use ordinary chat but cannot verify a rejoin. Users must close tabs from older builds that do not participate in the lock. Keep the ordinary departure containment, first join, restricted-channel and relay boundaries.

## Consequences

This is a user-authorized rebind, not independent evidence of cryptographic lineage or global freshness. It requires both devices and a current member the returning user trusts. Unverified, expired or invalid requests leave history read-only. The relay can withhold traffic; there is no backlog or fairness guarantee. A failed local transaction changes neither history nor group state. The returning user can retry the exact approved invitation in the same tab before expiry, without a second Add. A settled Add whose verification was lost can leave an unused leaf; do not repeat the Add or remove a device automatically. The user can use a new conversation if verification cannot complete.

## Validation

Use only synthetic accounts. Test exact KeyPackage binding, prior removal, detached provider isolation, unchanged history, exact replay, outbox fencing, IndexedDB abort/restart, unrelated delivery and original containment. Test the issuing worker on explicit accept and ambiguous send, and verify browser QR and session isolation before publication. Check that a cached admin list from a different member cannot revive a role, but an explicit grant can. Check attachment preparation across rejoin. The protocol uses no new dependency and does not change the relay.
