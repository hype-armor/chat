# ADR-0022: Backup, restore and member device sync

- **Status:** Accepted (refines ADR-0010)
- **Date:** 2026-10-29
- **Deciders:** project owner, Claude
- **Related requirements:** FR-MSG-13, FR-ID-3, FR-ID-6, FR-ID-9

## Context
Since ADR-0021 there is no phone number to recover an account with, and
browsers can evict storage. ADR-0010 chose an encrypted backup under a
user-held recovery key but left two questions open: what to back up, and
how a restored device gets back into its conversations.

MLS makes the second hard. Restoring an old copy of a device's group state
is unsafe and usually useless:
- groups move to new epochs after the snapshot;
- the server deletes envelopes once a device acks them;
- reusing old key material undermines forward secrecy.

## Options considered
1. **Back up the full device state (MLS included) often.** Fragile: any
   envelope acked after the last upload leaves the restored state behind
   its groups, and the groups break.
2. **Back up history and metadata; restore as a new device that members
   re-add.** Works with MLS as designed: a new member gets a welcome to the
   current epoch.
3. **MLS external commits** (the restored device joins from published
   GroupInfo). Needs a GroupInfo per group kept current on the server.
   It is a later optimisation of option 2.

## Decision
Option 2.

**Recovery key.** 128 random bits shown once as 26 base32 characters in
groups (`ABCD-EFGH-…`), instead of the word list ADR-0010 mentioned. From
it, HKDF-SHA256 (WebCrypto) derives:
- an *encryption key* (AES-256-GCM) for the backup;
- an *auth secret*. The server stores only SHA-256 of the auth secret, to
  check restores.

**Backup contents.** The device's view of the account, encrypted and
gzip-compressed on the device:
- conversations and their messages;
- names, usernames, group names and admins;
- blocks and safety-number verifications.

It never includes MLS state, device keys or tokens.

**Backup schedule.** Uploaded after changes (debounced), at most every 10
minutes, and on demand. The server keeps the latest per account, in the
blob store (100 MB cap; see the addendum).

**Restore.** On a new browser, the user enters username and recovery key.
The client proves the auth secret, and the server then:
- deletes the account's other devices, since the user lost them or is
  taking the account back;
- registers this one as a fresh device;
- returns the backup.

The client decrypts it and shows the history, while its conversations wait
to be rejoined.

**Rejoining: members keep every member's devices.** Every device compares,
for each group it is in, each member account's devices on the server
(`POST /v1/devices/of`; any account id, since ids are learned only from groups or username lookups, which return devices anyway, and a restored account's new device is in no conversation yet) with that account's leaves:
- it adds missing devices and removes deleted ones;
- per account, the account's own lowest leaf acts if it has one in the
  group; otherwise the group's lowest-leaf member acts;
- checks run on connect and every 10 minutes.

So a restored device is added back by its contacts. The same mechanism
removes a deleted account's leftover leaves, and adds a contact's new linked
device even when that contact's other devices are offline. Peers'
safety-number warnings (ADR-0020) flag every such addition, which is how a
server injecting devices would show.

### Directory snapshot safety (2026-11-08)

Device-directory responses describe the accounts requested at that time. An
omitted account means deleted only when that account was explicitly queried.
A conversation or member that arrives while a request is pending must not be
treated as a deleted account or device.

Capture the account/session epoch and ordered MLS membership before the first
directory request, including the request for this account's devices. Recheck the
snapshot under the mutation lock before staging a membership commit and after
asynchronous work that can allow membership changes. Discard stale plans and
schedule a coalesced fresh synchronization. Keep directory network requests
outside the mutation lock. Preserve additions before removals and the existing
authorized membership-mirroring transaction (ADR-0035).

## Consequences
- **Gap:** messages that arrive between the last backup and the rejoin are
  not delivered to the restored device. Those that arrived before its old
  devices were deleted are in nobody's backup.
- **Recovery key = account:** whoever has the recovery key and the username
  can take over the account. The key is shown once, never sent to the
  server, and the user is told to store it offline.
- **Losing the key:** losing both the devices and the key loses the account,
  by design (ADR-0010).
- **Server load:** the server learns nothing new: it already knows group
  membership (ADR-0017). Restores are rate-limited per IP and per account.

## Validation
- **End to end:** set up a backup, wipe the browser, restore by username
  and recovery key. History is back; a contact's app re-adds the device;
  messages flow both ways.
- **Server tests:** restore needs the right proof; it deletes the old
  devices; it is rate-limited.

## Addendum (2026-10-30): backups in the blob store (Phase 2 item 9)
- **Storage:**
  - backups now live in the blob store (ADR-0023) as
    `backups/{account}/{id}`, streamed through the server like attachments;
  - the `backups` row keeps the auth hash and names the current object;
  - the cap is 100 MB, the same as an attachment.
- **Replacement:** each upload is a new object. The old one is deleted only
  after the row points at the new one, so an interrupted upload never
  damages the last good backup.
- **Deletion:** a new recovery key, turning backups off, and deleting the
  account all delete the object.
- **Migration:** at startup, backups still in PostgreSQL are copied out and
  their column cleared (migration 0010). A later migration drops the
  column.
- **Tests:**
  - a 30 MB backup round trip;
  - replacement leaves one object;
  - the object is gone after a key change, after turning backups off and
    after deleting the account;
  - backups left in PostgreSQL move to the blob store.

## Addendum (2026-12-04): save first and protect existing backups

This section supersedes the removal of a snapshot on key registration described above.
Ordinary setup cannot replace an existing verifier or snapshot, including when an
older client sends a registration request. All writing relays need this guard to
protect existing backups. Turning off backup and account deletion are unchanged.
Account backup status does not grant a device the ability to upload or prove
that a recorded snapshot can be restored.

The worker shows a newly generated key before it registers anything. After the
user confirms saving it, the worker stores an encrypted local intent with the
account, device and verifier only. It uses a distinct fresh-setup route. An
interrupted attempt can resume only after the user re-enters the same saved key.
Resume never sends registration. If there is no registration, the user must
start fresh and save a new key. An earlier create can still commit after a
status read reports no registration. Keep each confirmed verifier until one
setup completes; do not discard an older verifier when starting again. If the
local intent limit is reached, stop rather than discarding an unresolved key.
The current schema matches the verifier but
cannot distinguish historical rows if a legacy caller recreates the identical
verifier after deletion. The new setup flow never recreates that verifier.

The first upload has its own write route and matches the current registration.
The relay rechecks device authorization and that neither snapshot field is set
before it attaches the new object. If an upload reply is lost and a snapshot
exists, the device cannot prove which attempt published it. It preserves the
snapshot and stays inactive. There is no blind retry or fallback to an older
replacement route. The worker activates only after a confirmed first upload
and an atomic local commit of the key and active state. The same transaction
clears the intents. New setup requires the existing lifetime Web Lock. This does
not change established backup uploads or ordinary chat without that lock.
Restore with a matching key but no recorded downloadable object must fail before
it revokes any device. A recorded object is not proof that storage can serve or
that the client can decrypt it. Legacy replacement upload still does not bind a
stale device's ciphertext to its local key. That ordering and deliberate atomic
replacement require separate work (#267).
