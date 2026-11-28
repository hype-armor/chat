# Encrypted group topics: opt-in sending

ADR-0051 permits an experimental send and receive path for accepted private
chat groups. An isolated web build can opt in with
`VITE_EXPERIMENTAL_GROUP_TOPICS=true`. The default build does not send, apply,
or display topics. An opted-in worker queues a normal MLS-encrypted envelope,
with no push notification. It persists the MLS ratchet and queued edit in the
same encrypted storage batch before it sends the update. A sender only displays
the edit as the current topic after relay acceptance and a second durable write. The editor reports local queue acceptance, not
delivery to every member. An observed membership or epoch change can invalidate a queued edit.
The worker does not retry queued topics on a different socket. Before it enables
posting on a new socket, it waits for a Pong after the relay's initial backlog
and for the preceding deliveries to finish storage. A failed initial backlog
read closes the relay session. Topic sends also require the authenticated
socket to advertise conditional application sends. The relay compares the
existing envelope epoch and recipient list with its recorded epoch and exact
current member devices, excluding only the device sending the request. The
check and queue writes serialize with membership changes. On conflict the
worker keeps its last accepted topic and asks for a new edit after group
changes synchronize. It never falls back to an unconditional send. An exact-roster
send cannot evict queued messages or commits. If any destination queue is full,
the relay rejects the whole send. Ordinary subset sends keep their existing semantics.

The condition is generic transport metadata, not a topic body, author, clock,
or snapshot identifier. The relay can infer likely topic traffic while this
feature is the only caller of that condition. A new initial Welcome records its
epoch for conditional sends. Groups without a recorded epoch must wait for a later authenticated
membership commit. All relay writers sharing the database must run the new
locking protocol before opt-in clients rely on it. Upgrade older opt-in clients
as well: their existing topic sends do not request this check.

A recipient must opt in too. The worker verifies the authenticated MLS sender
against its current device membership. A message from a retained epoch can
apply only while that exact device is still a current member. No sender or
epoch from outer metadata grants authority. Topic state is device-local; a
new member or device can fetch the current topic if another member has it.
The experiment requires at least 3 distinct accounts in the authenticated MLS
roster. The normal group UI also accepts 2-account groups; the topic editor
cannot use that UI classification to distinguish them from direct chats.
Do not lift this guard using editable metadata. A new authenticated MLS kind
would require a compatibility and migration decision (#182). Topics apply to
parent groups, not their restricted channels.
Editing requires an online connection. Only 1 topic per group can wait in the
outbox, and each device can author at most 32 updates per observed epoch. This
bounds the skipped MLS generations if queued updates are canceled.

Do not enable this experiment by default or deploy it as a complete group feature.

### Browser storage ownership

An opt-in build allows one active Chat tab per origin and browser storage
partition. Its worker acquires an exclusive Web Lock before opening shared
IndexedDB or connecting. Waiting tabs show a message and reject commands.
When the browser releases the lock, a waiting tab starts a fresh engine from
storage. The opt-in build cannot start without worker Web Locks. Default builds
do not participate.

Before switching builds, close all Chat tabs and installed windows for that
origin, including older tabs. The lock cannot protect against nonparticipating
builds. Prefer a separate origin for experiments.

CI runs the real-relay browser check in a separate opt-in build. To repeat it
from `web` with a disposable `DATABASE_URL`, run:

```sh
VITE_EXPERIMENTAL_GROUP_TOPICS=true pnpm exec vite build --outDir dist-group-topics
E2E_SERVER=1 E2E_GROUP_TOPICS=1 pnpm exec playwright test e2e/group-topic-send.spec.ts
```

The browser tests check sending, clearing, same-context tab handoff, and late
member recovery of a clear without topic events or prior messages in history. To test waiting, handoff, and reload
without a relay, run `pnpm exec playwright test -c playwright.topic-tabs.config.ts`
from `web`.

Older clients ignore the unknown body. They must still persist the advanced MLS
ratchet after decryption, or later messages can fail. They do not display or
apply topic updates. `engine-group-topic-mls.test.ts` checks that a worker with
the feature disabled consumes and discards topic state. If the storage batch fails, the worker
closes the socket without acknowledging the event and blocks retry in the same
engine. A fresh engine can replay the ciphertext from the last saved ratchet,
acknowledge it after persistence, and decrypt a later message. These tests do
not exercise an older client or prove crash safety across all storage failure
points. Do not enable
sending until client compatibility, state recovery, and the remaining
integration have been reviewed.

## Updates

A topic update is an MLS-encrypted group application message. Its body contains
`text` and a positive safe-integer Lamport `clock`. Empty text clears the topic.
The UTF-8 encoding of text is limited to 512 bytes. An author chooses one more
than the highest accepted clock in that group. A client must refuse to create an
update if that increment would exceed `Number.MAX_SAFE_INTEGER`.

Any authenticated group member at the message's MLS epoch may author an
update. This is advisory group behavior, not moderation. The receiver must derive
account and device from the authenticated MLS sender, verify membership at the
message epoch, and bind the update to that group. It must not trust identities
in the body or unauthenticated envelope. The pure reducer assumes the caller
has performed those checks; it performs no authentication itself.

Updates compare by clock, then authenticated account ID, authenticated device ID,
and text, in ascending JavaScript string order. The maximum wins. The final text
comparison gives deterministic results even if a device equivocates at one
clock. A clear is an ordinary update, not an absence of state. Persist its
clock and identity so old messages cannot restore a cleared topic. Different
arrival orders converge if participants receive the same valid updates. A member
can choose an extreme clock and prevent later edits; this design does not defend
against malicious members. Epoch changes do not reset the clock.

## New members and snapshots

New members do not receive old history by default. When the topic is unknown,
**Fetch current topic** requests an MLS-encrypted attestation from one current
device. If it does not respond in 15 seconds, the user can ask the next device.
Per group epoch, one device can make at most 4 requests and send at most 8
attestations. The budgets persist locally; a restarted worker must start a fresh
request. Socket and membership changes invalidate outstanding requests. Old MLS
epochs and delayed requests do not trigger replies. The worker discards a queued
attestation before transport if it expires, the requester becomes blocked, or a
newer topic supersedes it.
Both controls use the exact-roster send condition and the durable outbox.
A response and its ratchet changes persist before transport. The receiving
worker persists the ratchet and accepted winner before publishing or acknowledging.

The attester supplies its current accepted state and ordering values. Forwarding
is not proof of original authorship or proof that no newer topic exists.
Attestations merge by the live-update ordering and cannot replace a newer local
winner. A malicious current member can lie or claim an extreme clock. An offline
member, unknown state, or a lost snapshot can leave recovery incomplete. The UI
continues to show unknown rather than an empty topic.

### Current-state recovery wire format

`Content.group_topic_request` and `Content.group_topic_attestation` are encrypted
MLS application bodies. They add no relay or envelope metadata. A request carries
a fresh 16-byte `request_id` and the intended responder's 32-byte MLS device
identity. The encrypted request ID is independent of the relay-visible envelope
message ID. The authenticated MLS sender supplies the requester identity.

An attestation echoes `request_id`, names the 32-byte requesting device as
`recipient_device`, and requires one `GroupTopicState`. That state preserves the
winning text, clock, and original 16-byte account and device ordering values.
The original author can be a removed member. The authenticated `EventView.sender`
remains the attester; the original author fields are only claims. This protocol
adds no proof of original authorship and no new cryptographic primitive.

An unknown topic produces no attestation. An absent state is invalid. An explicit
clear requires a present state with empty text, a positive safe-integer clock,
and both original ordering identities. The codec limits text to 512 UTF-8 bytes.
It rejects invalid identity widths, invalid timestamps, and reply metadata on
recovery controls. WASM returns structurally validated recovery fields with a
separate event kind. A recovery control is not a quote target or history message.

The worker must match each response to a pending request in the same authenticated
conversation. It must verify the intended recipient, selected responder, current
membership, request lifetime, and lifecycle/epoch fences before acceptance. The
request ID and intended responder permit bounded matching; they do not enforce
budgets, freshness, or authorization themselves. Retries and responder selection
belong in the worker. All group members can decrypt these fields; the recipient
field does not provide confidentiality from other members. No prior revisions
or history lists are included.

No topic content, topic-specific type flag, author, clock, or snapshot fields
are sent in plaintext. The relay sees the generic conditional-send requirement
and existing envelope metadata. This work adds no channel membership policy
or stronger moderation.
