# ADR-0052: Private group genesis for topic eligibility

- **Status:** Proposed; not approved for implementation
- **Date:** 2026-11-29
- **Deciders:** Greg; independent design review pending
- **Related:** #182, #203, ADR-0051, ADR-0016

## Context

Every conversation uses MLS, including direct and self chats. Current topic
eligibility requires at least 3 distinct authenticated accounts. Names and admin
lists in `GroupInfo` are advisory. They cannot distinguish a deliberate
2-account group from a direct chat with edited metadata.

Greg selected **new groups only**. Existing conversations retain their existing
policy. This proposal provides no inferred migration, conversion, or replacement
flow. Existing 2-account groups do not gain topics through this design.

The restricted-channel private GroupContext extension authenticates a current
marker. Current clients reject observed changes. This alone does not prove
creation-time classification to a late member. An earlier client could have
accepted a marker change before that member joined. Old KeyPackages also lack
that custom extension capability.

The design must not expose additional conversation-kind metadata to the relay
without agreement. Neither server labels nor outer envelope IDs establish kind.

## Options considered

1. **Private 32-byte commitment in the MLS group ID.** Bind classification at
   creation. Distribute its opening only inside encrypted conversation traffic.
   Late members can verify the opening without a historical transcript.
   This requires an ID-width audit and cryptographic design review.
2. **Public kind prefix in the MLS group ID.** Keep classification immutable and
   directly readable. This is simpler but tells the relay the conversation kind.
   It requires explicit privacy agreement. No such agreement exists.
3. **Private GroupContext extension alone.** The authenticated current context
   does not establish immutable genesis. Reject this as sufficient provenance.
4. **Authenticated application declaration alone.** This proves who declared a
   kind, not that the kind bound the original conversation. Reject it.
5. **Historical genesis transcript.** This needs authenticated continuity,
   retention, transport, and late-join verification. Defer this larger route.

## Proposed decision

Prefer option 1 for review. Do not implement it until the unresolved decisions
below receive approval. No feature defaults, eligibility guards, or code change
with this ADR.

### Candidate commitment

Use a reviewed SHA-256 commitment with an exact, domain-separated encoding:

`group_id = SHA256(domain || encoded_version || encoded_kind || random_secret)`

This formula is schematic, not a wire specification. The final specification
must define every byte, field length, accepted value, and domain separator.
Use a cryptographic random secret of at least 32 bytes. Retain the complete
32-byte digest as the MLS group ID. Do not substitute a 16-byte truncation.
Keep the opening private to conversation members. Do not add a public prefix,
server kind field, or visible opening. A 32-byte ID still reveals a format cohort
relative to existing 16-byte IDs. If only deliberate groups get 32-byte IDs,
the relay can infer that those creations are groups. The hash hides the
opening, not that deployment policy. Normalizing the width for new direct,
self, and group conversations could prevent this direct distinction, but is a
separate compatibility change. Do not select it implicitly.

Creation must select the group kind before MLS initialization. Direct and self
creation must not call the deliberate-group creation path. Restricted-channel
classification remains separate and cannot become parent-group provenance.

The cryptographic review must assess commitment binding and hiding. This
proposal is not permission to introduce an unreviewed cryptographic primitive.

### Meaning and adversarial limits

The opening proves that the immutable ID bound the declared kind at genesis.
It does not prove unanimous intent, honest membership, admin authority, or a
human action in an unmodified client.

A malicious creator can deliberately create a group-classified conversation
with only 2 accounts. That is intentional group genesis, not retrospective
reclassification. The application cannot cryptographically prove the creator's
private intentions. The policy must not claim otherwise.

An existing random-ID direct chat cannot gain group provenance merely through
`GroupInfo`, an application declaration, or a new GroupContext marker. Producing
a valid group opening for that fixed ID must require breaking the reviewed
commitment assumption. An adversary who constructs an ID deliberately at
creation is a different case.

### Verification and authority

Verification must use the authenticated **inner MLS group ID** from the staged
Welcome or loaded MLS group. Never use only a UI identifier, outer envelope ID,
claimed sender, name, admin list, or restored boolean.

Verify an opening after MLS authentication and before granting eligibility.
Reject unknown versions, malformed lengths, unsupported kinds, and mismatched
commitments. Bound parsing and message sizes. Do not consume a KeyPackage or
persist a partially accepted MLS join merely because invalid outer metadata
selected the wrong conversation. Preserve the existing isolated Welcome check.

The core must expose verified classification, rather than trust a worker or UI
assertion. Snapshot restore must revalidate the opening against the restored MLS
ID. A cached verification result alone is not sufficient authority.

### Opening distribution and recovery

The opening must reach every invited device through encrypted traffic. A
candidate is a versioned optional field in `GroupInfo`; its name/admin fields
remain advisory. This carrier is not yet selected. Do not put the opening in
unencrypted Welcome transport metadata or server directory records.

Retain the opening in encrypted local state. Forward it to later members and
new devices through authenticated conversation traffic. Any retained member
with the opening can forward it. The creator need not remain a member or stay
online. Verify every recovered opening independently of its forwarding author.

Choose and test an explicit bounded request/response or proactive distribution
rule. Missing or invalid openings mean **unknown**, not direct or verified group.
Ordinary chat can remain available under its existing policy. Topics stay
unavailable until verification succeeds. If all retained devices lose the
opening, do not reconstruct it from metadata or silently generate a replacement.

Backup, account-device synchronization, and history restore must either preserve
the encrypted opening or leave provenance unknown until verified recovery.
Never restore topic eligibility from an unauthenticated copied flag. Before
implementation, define which participating devices must durably retain the
opening and when they can answer a recovery request. Test creator departure,
restart of a retained responder, then a fresh device join, in that order.

### Eligibility and legacy policy

For new provenance-capable groups, topic eligibility requires verified group
kind and at least 2 distinct authenticated current MLS accounts. Multiple
devices of 1 account do not satisfy this rule. Preserve current membership,
socket, exact-roster, pending-commit, pending-proposal, and delivery fences.

Self chats, requests, inactive conversations, restricted channels, and removed
local devices stay ineligible. Display names and admin metadata grant nothing.
Transitions from 2 to 3 and back to 2 retain genesis. A transition to 1 account
disables topics without changing genesis. Returning to 2 can restore eligibility
only after the existing membership and transport gates pass.

Legacy conversations keep the current 3-account experimental rule. Do not
reinterpret every 32-byte ID as a verified group. No existing ID gains provenance
through an opening migration, metadata heuristic, or membership transition.
The implementation must distinguish legacy policy from unknown new-format
provenance without making the relay a classification authority.

## Consequences

A private opening can establish immutable kind for late members. It avoids a
new custom MLS extension requirement solely for provenance. It does not prove
that all old clients support 32-byte IDs or the new application field.

The change affects more than topic controls. Presence, deletion, restricted
channels, restore, and old-client interoperability need review. See the
[compatibility inventory](../group-genesis-compatibility.md).

## Unresolved decisions and review gates

1. Approve a cryptographic construction and exact commitment encoding.
2. Choose a width policy that does not make group kind visible, or explicitly
   accept the disclosure. A public prefix also requires explicit agreement.
3. Select the encrypted opening carrier, recovery protocol, and durability rule.
4. Define unknown-format versus legacy classification on join, import, and
   restore. A new unknown conversation must fail closed even at 3 accounts.
5. Define when old members can join or remain, what features work for them,
   and what happens to topic traffic before opening verification. Do not advance
   topic ordering from unaccepted traffic; use bounded recovery after verification.
6. Approve the minimum ID-width changes across existing features.
7. Independently review the final protocol. Initial review found the premise
   plausible but did not approve implementation.

Greg has resolved the legacy product choice: new groups only. The remaining
gates are protocol and compatibility decisions, not permission to expand scope.

## Validation

The [compatibility inventory](../group-genesis-compatibility.md) defines the
required negative, lifecycle, recovery, and genuine old-client checks. No tests
or builds were run for this documentation-only proposal. Implementation and
rollout remain blocked on design approval.
