# Test-only typed presence context: increment A

Status: offline proof source, not a protocol or completed phase 1.
Related: #188, #186, ADR-0053, and
[the complete phase plan](presence-independent-mls-phases.md).

## Implemented source boundary

`crates/chat-core/src/presence_context_proof.rs` is a private child module of
`mls.rs`, compiled only with `#[cfg(test)]`. Production `Client`, WASM, server,
routes, feature flags, and runtime behavior remain unchanged.

- `Candidate` owns a fresh fixture `Device`, provider, and MLS group. Its API
  has no presence send, receive, or usable-context snapshot operation.
- Only exact `FixtureAuthorization` roster validation produces `PresenceContext`.
  This fixture is not an authenticated binding or online authority. It supplies
  the directional sender device, recipient account, direct ID, child ID, grant,
  replacement generation, and exact current device roster.
- The context accepts only `PresenceEvent`, not chat content or `Envelope`.
  Send and receive recheck purpose and the exact actual MLS roster. A received
  membership change that breaks authorization invalidates further use.
- Snapshots have a separate byte prefix and contain only the proof provider,
  identity, child, and fixture. Restore requires an equal current fixture and
  reruns purpose and roster validation. Snapshots contain keys and are not a
  production persistence or backup format.
- A distinct test-only MLS GroupContext extension carries the proof profile.
  Fixture KeyPackages advertise its distinct extension type. Ordinary channel
  capability alone is rejected. No unmarked presence fallback exists.

Fresh fixture signing keys under fixture identities do not establish production
credential provisioning. The proof does not borrow ordinary chat KeyPackages,
providers, or snapshots. Its extension identifier and bytes are not a reserved
production protocol assignment.

## Native tests added

1. Two recipient devices lose the first 1001 of 1002 presence messages. Failed
   child decrypts and child restore leave ordinary chat snapshots unchanged.
   Both restored chat clients decrypt the held and subsequent chat messages.
2. Presence and chat snapshot cross-import fails. Wrong child IDs and ciphertext
   from another proof child fail. Actual chat and presence application ciphertext
   cross-feed fails; chat state stays unchanged and valid chat still decrypts.
   Restored recipients decrypt fresh events, and restored senders produce decryptable
   events. Replay fails. Unmarked and restricted-channel Welcomes cannot produce
   a proof candidate.
3. Malformed, duplicate, missing, extra, and third-account roster entries fail.
   Wrong sender, recipient, child, equal direct/child IDs, and zero generations
   cannot authorize candidates. Different current fixtures reject snapshot restore.
4. Channel-only KeyPackages cannot create a proof child.
5. Real MLS Add and Remove commits invalidate the exact old roster. Both sender
   use and recipient publication fail, including snapshot restore afterward.

These are test definitions, not a claim that the tests passed. Compilation and
execution must wait for the coordinated disk budget. Only formatting and
whitespace checks run during this increment.

## Precise remaining acceptance gaps

This increment does not complete the full phase 1 plan:

- Production ordinary `Client` ingress still has no presence-purpose rejection.
  The offline proof marker is not a production purpose profile. No test claims
  that an ordinary client rejects its marked Welcome without state mutation.
- Full purpose immutability needs authenticated extension-change commit tests.
  Unknown profile versions and all malformed purpose encodings need negative tests.
- No authenticated child binding, replacement fence, first-use authority, grant
  revocation service, or replacement operation exists in this type. Nonzero
  generations are fixture fields, not monotonicity or rollback protection.
- A new current grant invalidates restore, but there is no live consent update
  mechanism. Fixture equality is not an authority freshness or check-to-use proof.
- The separate 6-message reordering test, fixture-authorized replacement after
  loss, and complete failed-candidate/active-fence preservation matrix remain.
- Unknown-state aggregation, lifecycle invalidation, authority failure, expiry
  publication, and clock behavior need their own tests and integration.
- Native snapshot separation cannot prove web/server history, queue, push,
  DeviceSync, export, or backup exclusion. No production persistence exists.
- #186 still blocks durable authority, exact current-device provenance, crash-safe
  joins, recovery, revocation/regrant replay fences, and check-to-use ordering.

No production activation, build, push, or merge is authorized by this proof.
