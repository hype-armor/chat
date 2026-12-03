# Private group genesis: ID-width and compatibility inventory

Status: read-only source inventory at `1d4bc41`; implementation not approved.
Related: [ADR-0052](adr/0052-private-group-genesis.md), #182.

This inventory records observed constraints and required checks. It does not
claim exhaustive compatibility. No build or runtime check supports this draft.
Only documentation changes. Keep all current feature defaults and guards.

## Source inventory

| Surface | Observed constraint | Required follow-up before implementation |
| --- | --- | --- |
| `crates/chat-core/src/mls.rs` | Ordinary creation uses `MlsGroup::new`; restricted creation adds its private extension. `join_checked` compares the staged inner group ID with the expected ID on isolated storage. | Confirm the pinned OpenMLS explicit-ID creation API. Generate the committed ID before creation. Preserve isolated Welcome validation and single-use KeyPackages. Verify against the inner group ID on join and load. |
| `crates/chat-core/src/client.rs` | Snapshot version 1 stores MLS provider state and conversation IDs. It has no genesis opening. | Define encrypted opening ownership, snapshot versioning, restore verification, and failure semantics. Never derive kind from snapshot ID length alone. |
| `crates/chat-core/src/wasm.rs` | `send_group_topic`, `send_group_topic_request`, `send_group_topic_attestation`, and `send_deletion` require 16-byte conversation IDs. | Review only conversation-ID checks for 16/32-byte coexistence. Keep message, account, device, hash, and ordering-identity widths unchanged. |
| `crates/chat-core/src/presence.rs` | Presence binding requires a 16-byte conversation ID. | Specify supported ID widths and test both. Do not change account/device widths. Coordinate with active presence work before code edits. |
| `crates/chat-core/src/restricted_channel_binding.rs` | `parent_id` and `channel_id` must each have length 16. | Support a 32-byte parent without weakening exact parent/child binding. Review child ID policy separately. |
| `crates/chat-core/src/wasm.rs` restricted-channel paths | Channel info uses `valid_restricted_channel_info`. Other binding helpers cross the WASM boundary. | Trace all called validators and generated declarations. Test a new parent with its existing child format. |
| `proto/chat/v1/content.proto` | `GroupInfo` has only `name` and `admins`. | Select a versioned optional opening field or a separate encrypted body. Verify genuine old protobuf/WASM readers tolerate it. |
| `web/src/core/engine.ts` | `createGroup()` calls ordinary `startConversation`. `groupTopicContext()` uses the 3-account guard. Local group metadata is advisory. | Add explicit creation intent only after approval. Obtain verified kind from the core. Preserve lifecycle and transport fences. Audit topic display and receive gates, not only editor visibility. |
| `crates/chat-server/src/delivery.rs` | Envelope conversation IDs accept nonempty values up to `MAX_ID_BYTES = 64`. | A 32-byte ID passes this structural bound. This is not evidence that all relay, epoch, database, or API paths support it. Audit those paths separately. |
| `crates/chat-server/src/calls.rs` | Call binding hashes include the conversation-ID length. | Check 16/32-byte call flows and authorization. Do not infer runtime compatibility from this hash encoding. |
| Restricted-channel tests | Existing fixtures commonly use 16-byte parent and child IDs. | Add mixed-width cases. Preserve wrong-parent, wrong-child, membership, and revocation rejection. |
| `docs/testing-topic-legacy-wasm.md` | Compatibility requires independently built old/current packages and provenance manifests. | Extend the genuine compatibility check. A current disabled-feature worker is not an old-client test. |

## Privacy and compatibility distinctions

A public prefix exposes kind directly to the relay. The private commitment does
not publish the opening or kind, but if only deliberate groups get 32-byte IDs,
the width reveals those group creations to the relay. Equal widths for all new
conversation kinds could mitigate that signal, but change compatibility for new
direct and self chats too. Assess and approve that scope before implementation.

The private commitment avoids adding an MLS extension capability for provenance.
This does not establish old-client support. Old clients may reject widths in
presence, deletion, topic, or restricted-channel paths. Unknown application
fields and IDs need independent tests. Keep the #203 restricted-channel
capability requirement intact.

Do not claim that a hash commitment proves an honest creator. A malicious creator
can intentionally select group genesis. The protected case is an existing
random-ID direct chat that someone later tries to relabel.

## Required acceptance matrix

### Genesis and verification

- Create a real 2-account group, join both devices, restart both, then edit and
  recover a topic after all existing transport gates pass.
- Verify the exact inner MLS ID. Change only the outer envelope ID and require
  rejection without KeyPackage consumption or partially persisted join state.
- Supply valid-looking names/admins to an ordinary direct chat. Keep topic
  controls, sending, incoming topic application, and recovery unavailable.
- Supply a foreign opening, changed secret, changed kind, unknown version,
  malformed length, or oversized payload. Keep provenance unknown or reject
  the malformed input under the selected parsing policy.
- Test a deliberate malicious group-classified genesis separately. Document
  that genesis verification is expected to succeed; it does not certify intent.
- Reject a later marker or declaration that tries to relabel an existing direct
  chat. Do not use an observed extension-transition rule as genesis evidence.
- Test an arbitrary 32-byte ID with no valid opening. Length grants no authority.
  Verify it cannot fall back to legacy eligibility at 3 accounts after join,
  import, or restore.

### Membership and lifecycle

- Use multiple devices on 2 accounts; require exactly 2 distinct accounts.
- Test `2 → 3 → 2 → 1 → 2`. Preserve genesis, disable at 1, and recheck every
  current membership and transport fence before restoring eligibility.
- Keep self, request, inactive, removed-device, and restricted-child contexts
  ineligible, including misleading group metadata and copied verified flags.
- Receive older-epoch topic traffic after a member leaves. Preserve current
  exact-device acceptance checks and existing topic-state ordering rules.
- Test pending commits, proposals, queued edits, backlog failure, socket change,
  and account switch. Provenance must not bypass existing fences.

### Opening durability and recovery

- Remove the creator, restart a retained responder, then join a new device.
  Recover its opening from the responder, verify it, then recover the topic.
- Add an own device and restore an encrypted snapshot or backup. Reverify the
  opening against the restored MLS group, not a saved eligibility boolean.
- Lose the opening on every retained device. Keep topics unavailable without
  inventing provenance, clearing ordinary history, or generating a replacement.
- Crash at each opening/MLS/app-state persistence boundary. Restart with either
  verified matching state or unknown provenance, never a partially trusted flag.
- Test replay, duplicates, conflicting invalid openings, unavailable responders,
  and bounded retries. Missing data must not become a clear or verified kind.

### Legacy and cross-feature behavior

- Preserve the current 3-account legacy policy, including ordinary membership
  transitions. Existing 2-account groups gain no inferred provenance.
- Use genuine pre-change KeyPackages and separately built old WASM. Test Welcome
  join, ignored opening metadata, later messages, restart, and MLS ratchet progress.
- Exercise old/current combinations for creation, existing member, and late join.
  Specify expected chat and topic behavior for each combination. Test that topic
  traffic before opening verification cannot advance topic ordering, and that
  bounded recovery can obtain current state after verification.
- Test presence, deletion, topic recovery, calls, and restricted-channel binding
  with 16-byte legacy and 32-byte new parent IDs. Keep unrelated ID widths fixed.
- Inspect relay/API/database assumptions, encrypted storage keys, backup codecs,
  search, quoted replies, attachments, and device sync for hidden width assumptions.
- Assert no opening or explicit kind enters relay metadata, push, logs, or URLs.
  Assess the acknowledged length-based format inference separately.

## Review status

Initial independent review found the premise plausible. It identified blocking
privacy, legacy classification, mixed-client, and opening-durability decisions.
The ADR lists these open decisions. The draft does not authorize implementation,
build, push, merge, or deployment.
