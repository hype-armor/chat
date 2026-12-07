# ADR-0019: Linked devices

- **Status:** Accepted
- **Date:** 2026-10-29
- **Deciders:** project owner, Claude
- **Related requirements:** FR-ID-2, FR-ID-3, FR-ID-4, FR-MSG-13

## Context
An account may have several devices (browsers, installed PWAs; up to
`MAX_DEVICES_PER_ACCOUNT`), each a separate MLS member with its own keys
(FR-ID-2, FR-ID-3). Verifying the phone number again on a new browser
already registers another device for the same account. Nothing yet:

- lets a user add a device without another SMS (cost, and SMS is the
  weakest part of sign-up);
- puts a new device into the account's existing conversations, or puts a
  user's other devices into new conversations;
- shows messages sent from one's other devices as one's own;
- lets a user see and remove devices (FR-ID-4).

## Options considered
1. **Signal-style provisioning.** The new device shows a QR code with an
   ephemeral public key. The old device sends it the account's secrets
   encrypted to that key, through a server relay. Needs an HPKE channel
   beside MLS and a second encrypted format for synced state.
2. **Server-approved link plus MLS for everything else.** The QR code holds
   a one-time link code. The old device approves it, the server registers
   the new device for that account, and the account's devices then talk
   over MLS like any members. Synced state travels in an MLS group made of
   the account's own devices.
3. **SMS only.** No QR code; every device verifies the number. Simple, but
   it costs an SMS per device, and SIM-swap attackers get a device just as
   easily.

## Decision
Option 2.

**Linking.**
1. The new device asks the server for a link code: 128 random bits. The
   server stores only its SHA-256, and the code expires after 10 minutes.
2. The new device shows the code as a QR code and as text for typing.
3. A signed-in device scans or types the code. The user confirms "This
   device will receive all your new messages", and the device approves the
   code with its token.
4. The new device polls with the code. Once the code is approved, the
   server creates the device under that account and returns its token, as
   phone verification does. A code can be used once.
5. Cancelling and completing the same code take the same database row lock.
   If cancellation wins, it changes the row key from the 32-byte code hash
   to that hash with a one-byte prefix. Even an older relay that already
   started waiting for the row cannot complete it. The marker keeps the
   original expiry and does not require a schema change.
   If completion wins, the new device finishes signing in if it received
   its token. Cancellation never removes a registered device. A missing or
   expired offer does not prove cancellation. Show the unknown outcome and
   let the user choose whether to check and cancel a pending offer, or leave.
   Without a confirmed outcome or the local token, the user can explicitly leave once
   the local completion request settles. Leaving does not cancel the link.
   The app directs the user to Linked devices on the approving device.
   The browser saves the linked identity and credentials in one transaction
   before uploading key packages. It can retry a failed local save without
   registering another device. An unconfirmed key upload warning cannot be
   dismissed manually. Clear it only after confirming key availability and
   saving the updated local state.

**Membership.** Every device keeps its account's devices (`GET
/v1/devices`) in each of the account's conversations:
- It adds own devices missing from a group, and removes own devices that
  no longer exist.
- New conversations include the creator's other devices from the start.
- Only one device acts per group: the account's device with the lowest
  leaf index in that group. That keeps devices from racing each other and
  wasting key packages.
- Other members accept these commits whatever their group role, because
  they only add or remove devices of the committer's own account.

**Self-sync.** The account's devices share a hidden *self* conversation
(an MLS group of only those devices). It carries `DeviceSync` messages:
- display name;
- contact names and phone numbers;
- each conversation's name and admin list.

A new device learns these when it joins. Messages a user sends from one
device reach their other devices through the conversation's MLS group like
anyone else's, and show as "me".

**Leaving.** Leaving a group from one device makes the account's other
devices propose their own removal too.

**Removing a device.** `POST /v1/devices/remove`, for another device of
the same account:
- the server deletes that device with its token, queue, key packages and
  memberships;
- the remaining devices then commit its removal from every group.

Until those commits land, the server drops deleted devices from a send's
recipients instead of refusing the send (ADR-0017 still refuses existing
non-members).

### Rejected credentials and local data (2026-11-30)

A socket close and `401 invalid token` do not identify why the token is
missing. They do not prove device removal or account deletion. On rejection,
the client closes the unauthenticated socket, stops requests with that token,
and keeps local keys, messages, and account state. It shows a sign-in failure
and offers an explicit retry. Restart also tries the saved credential again.
Only a successful authenticated retry resumes network work. A transient error
uses the normal reconnect policy unless a previous rejection is unresolved.

The server still revokes a removed device and stops its network access. The
current protocol gives that device no separate, reliable removal or deletion
reason. Therefore the client does not automatically erase its local data for
either case. A successful explicit account-deletion response on this device
retains the existing local-clear policy; an uncertain response does not.
Backup restore on a separate browser is an existing recovery option only when a
backup and recovery key exist. It revokes the other devices and restores only
the last backup (ADR-0022). It does not preserve newer local-only messages.

This policy does not solve cross-tab storage races. Confirmed destructive clears
still need the session-aware atomic fence in #206. Snapshot writer ownership
and revision checks remain #220. No storage migration is introduced here.

## Consequences
- The server decides which devices belong to an account. A malicious
  server could add a device to someone's account and read their future
  messages. That is the general key-directory trust problem; safety
  numbers and key-change warnings (FR-ID-5/6, roadmap item 9) are the
  defence. They will cover device additions too.
- Approving a code is powerful. Social engineering ("scan this QR code")
  links the attacker's device, so the approval screen states the
  consequence plainly, and the device list shows every device with the
  day it was added.
- No message history moves to a new device. Encrypted backup (ADR-0010)
  covers history later.
- Each group gets up to `MAX_DEVICES_PER_ACCOUNT` leaves per member; the
  50-person limit counts accounts, not devices.

## Validation
End-to-end test: link a second browser by typing the code. It receives
messages from a contact in an existing conversation, and sees messages
sent from the first browser as its own. Removing it from the first
browser stops delivery to it.
