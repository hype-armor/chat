//! One device's complete client state: identity, conversations, typed
//! content, and snapshots for persistence. Transport-agnostic: callers move
//! the returned [`Envelope`]s over the server, the local network or a mesh.

use std::collections::BTreeMap;

use chat_proto::{
    PROTOCOL_VERSION,
    v1::{Content, ContentType, Envelope, content},
};
use prost::Message;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{
    Error, Result, envelope,
    mls::{Conversation, Device, IDENTITY_LEN, JoinPackage, Provider, Received},
};

const SNAPSHOT_VERSION: u32 = 1;

#[derive(Serialize, Deserialize)]
struct Snapshot {
    version: u32,
    identity: Vec<u8>,
    public_key: Vec<u8>,
    storage: Vec<(Vec<u8>, Vec<u8>)>,
    conversations: Vec<Vec<u8>>,
}

/// MLS checks bound by the verified invitation. The caller verifies the human
/// approval, exact envelope digest and request lifetime before using this.
pub struct RejoinProof {
    pub epoch: u64,
    pub package_hash: [u8; 32],
    pub verifier: [u8; IDENTITY_LEN],
    pub verifier_key_hash: [u8; 32],
}

/// A new conversation; deliver `welcome` to every invited device.
pub struct Started {
    pub conversation_id: Vec<u8>,
    pub welcome: Envelope,
}

/// A staged commit without new members; see [`Client::remove_members`].
pub struct Staged {
    pub commit: Envelope,
    /// SHA-256 of the commit ciphertext (see [`Added::commit_hash`]).
    pub commit_hash: Vec<u8>,
}

fn envelope(
    conversation_id: &[u8],
    epoch: u64,
    content_type: ContentType,
    ciphertext: Vec<u8>,
    message_id: Vec<u8>,
) -> Envelope {
    Envelope {
        version: PROTOCOL_VERSION,
        conversation_id: conversation_id.to_vec(),
        epoch,
        content_type: content_type.into(),
        ciphertext,
        message_id,
    }
}

fn staged(conversation_id: &[u8], epoch: u64, commit: Vec<u8>, commit_id: Vec<u8>) -> Staged {
    Staged {
        commit_hash: Sha256::digest(&commit).to_vec(),
        commit: envelope(
            conversation_id,
            epoch,
            ContentType::Handshake,
            commit,
            commit_id,
        ),
    }
}

/// A staged membership change; see [`Client::add_members`].
pub struct Added {
    pub commit: Envelope,
    pub welcome: Envelope,
    /// SHA-256 of the commit ciphertext, as the server records it for the
    /// epoch it accepts (`POST /v1/groups/epoch`).
    pub commit_hash: Vec<u8>,
}

// Keep the received content inline and preserve the public event API.
// Optional reply metadata makes this variant cross Clippy's size threshold.
#[allow(clippy::large_enum_variant)]
#[derive(Debug, PartialEq)]
pub enum Event {
    Message {
        conversation_id: Vec<u8>,
        sender: Vec<u8>,
        content: Content,
    },
    Joined {
        conversation_id: Vec<u8>,
        restricted_channel: bool,
    },
    EpochChanged {
        conversation_id: Vec<u8>,
        epoch: u64,
    },
    /// A member proposed a change (e.g. leaving) for someone to commit.
    Proposal {
        conversation_id: Vec<u8>,
        sender: Vec<u8>,
    },
    /// Nothing for the user to see (a proposal, or a welcome to a
    /// conversation this device is already in).
    Ignored,
}

pub struct Client {
    device: Device,
    conversations: BTreeMap<Vec<u8>, Conversation>,
}

impl Client {
    pub fn new(device: Device) -> Self {
        Self {
            device,
            conversations: BTreeMap::new(),
        }
    }

    pub fn restore(snapshot: &[u8]) -> Result<Self> {
        let snapshot: Snapshot =
            postcard::from_bytes(snapshot).map_err(|_| Error::Malformed("snapshot"))?;
        if snapshot.version != SNAPSHOT_VERSION {
            return Err(Error::Malformed("unsupported snapshot version"));
        }
        let device = Device::restore(
            Provider::import(snapshot.storage),
            &snapshot.identity,
            &snapshot.public_key,
        )?;
        let mut conversations = BTreeMap::new();
        for id in snapshot.conversations {
            let conv = Conversation::load(&device, &id)?
                .ok_or(Error::Malformed("conversation missing from snapshot"))?;
            conversations.insert(id, conv);
        }
        Ok(Self {
            device,
            conversations,
        })
    }

    /// Everything needed to resume after a restart. Contains private keys:
    /// callers must encrypt it at rest.
    pub fn snapshot(&self) -> Result<Vec<u8>> {
        let snapshot = Snapshot {
            version: SNAPSHOT_VERSION,
            identity: self.device.identity().to_vec(),
            public_key: self.device.public_key().to_vec(),
            storage: self.device.provider().export(),
            conversations: self.conversations.keys().cloned().collect(),
        };
        postcard::to_allocvec(&snapshot).map_err(|_| Error::Malformed("snapshot encoding"))
    }

    pub fn identity(&self) -> &[u8] {
        self.device.identity()
    }

    pub fn key_packages(&self, count: usize) -> Result<Vec<Vec<u8>>> {
        (0..count).map(|_| self.device.key_package()).collect()
    }

    pub fn conversation_ids(&self) -> Vec<Vec<u8>> {
        self.conversations.keys().cloned().collect()
    }

    /// The authenticated local MLS epoch, including after joining an existing group.
    pub fn epoch(&self, conversation_id: &[u8]) -> Result<u64> {
        Ok(self.conversation(conversation_id)?.epoch())
    }

    /// Creates a conversation with the devices whose key packages are given.
    pub fn start_conversation(
        &mut self,
        joins: &[JoinPackage<'_>],
        message_id: Vec<u8>,
    ) -> Result<Started> {
        self.start_classified_conversation(joins, message_id, false)
    }

    pub fn start_restricted_conversation(
        &mut self,
        joins: &[JoinPackage<'_>],
        message_id: Vec<u8>,
    ) -> Result<Started> {
        self.start_classified_conversation(joins, message_id, true)
    }

    fn start_classified_conversation(
        &mut self,
        joins: &[JoinPackage<'_>],
        message_id: Vec<u8>,
        restricted: bool,
    ) -> Result<Started> {
        let mut conv = if restricted {
            Conversation::create_restricted(&self.device, joins)?
        } else {
            Conversation::create(&self.device)?
        };
        let change = conv.add_members(&self.device, joins)?;
        let conversation_id = conv.id();
        let welcome = Envelope {
            version: PROTOCOL_VERSION,
            conversation_id: conversation_id.clone(),
            epoch: conv.epoch(),
            content_type: ContentType::Welcome.into(),
            ciphertext: change.welcome,
            message_id,
        };
        self.conversations.insert(conversation_id.clone(), conv);
        Ok(Started {
            conversation_id,
            welcome,
        })
    }

    /// The identity inside a claimed key package, so the caller can check it
    /// against the device it asked for before staging anything (audit H1).
    pub fn key_package_identity(&self, key_package: &[u8]) -> Result<Vec<u8>> {
        self.device.key_package_identity(key_package)
    }

    pub fn public_signing_key(&self) -> &[u8] {
        self.device.public_key()
    }

    pub fn key_package_signing_key(&self, key_package: &[u8]) -> Result<Vec<u8>> {
        self.device.key_package_signing_key(key_package)
    }

    /// True only for an original, persisted, evicted ordinary MLS group.
    pub fn is_rejoin_source(&self, conversation_id: &[u8]) -> bool {
        self.conversation(conversation_id)
            .is_ok_and(|conversation| conversation.is_rejoin_source(&self.device))
    }

    /// Validate and stage an invitation on a fresh copy of the complete client.
    /// Call only after independent verification and explicit user approval of
    /// this exact Welcome. This does not change or consume keys on `self`.
    pub fn stage_verified_rejoin(
        &self,
        group: &[u8],
        message_id: &[u8],
        welcome: &Envelope,
        proof: &RejoinProof,
    ) -> Result<Self> {
        if !self.is_rejoin_source(group)
            || group.len() != 16
            || message_id.len() != 16
            || welcome.version != PROTOCOL_VERSION
            || welcome.content_type != i32::from(ContentType::Welcome)
            || welcome.conversation_id != group
            || welcome.message_id != message_id
            || welcome.epoch.checked_add(1) != Some(proof.epoch)
        {
            return Err(Error::Malformed("not a verified rejoin delivery"));
        }
        let mut draft = Self::restore(&self.snapshot()?)?;
        let replacement = draft.conversation(group)?.replace_verified_on_detached(
            &draft.device,
            &welcome.ciphertext,
            proof.epoch,
            &proof.package_hash,
            &proof.verifier,
            &proof.verifier_key_hash,
        )?;
        draft.conversations.insert(group.to_vec(), replacement);
        Ok(draft)
    }

    /// Members' identities and signature keys, including this device.
    pub fn member_keys(&self, conversation_id: &[u8]) -> Result<Vec<(Vec<u8>, Vec<u8>)>> {
        Ok(self.conversation(conversation_id)?.member_keys())
    }

    /// Member identities, including this device.
    pub fn members(&self, conversation_id: &[u8]) -> Result<Vec<Vec<u8>>> {
        Ok(self.conversation(conversation_id)?.member_identities())
    }

    /// Stages adding devices to an existing conversation. Send `commit` to
    /// the current members (excluding this device); if the server accepts
    /// it, call [`Self::confirm_commit`] and then deliver `welcome` to the
    /// new devices. On an epoch conflict call [`Self::discard_commit`].
    pub fn add_members(
        &mut self,
        conversation_id: &[u8],
        joins: &[JoinPackage<'_>],
        commit_id: Vec<u8>,
        welcome_id: Vec<u8>,
    ) -> Result<Added> {
        let (device, conv) = self.ready_for_commit(conversation_id)?;
        // Commits are built in the current epoch; the server accepts exactly
        // one commit per epoch.
        let epoch = conv.epoch();
        let change = conv.stage_add_members(device, joins)?;
        Ok(Added {
            commit_hash: Sha256::digest(&change.commit).to_vec(),
            commit: envelope(
                conversation_id,
                epoch,
                ContentType::Handshake,
                change.commit,
                commit_id,
            ),
            welcome: envelope(
                conversation_id,
                epoch,
                ContentType::Welcome,
                change.welcome,
                welcome_id,
            ),
        })
    }

    /// Stages removing every device of the given accounts (identity
    /// prefixes). Send the commit to all current members, including the
    /// removed ones, then confirm or discard as for [`Self::add_members`].
    pub fn remove_members(
        &mut self,
        conversation_id: &[u8],
        accounts: &[&[u8]],
        commit_id: Vec<u8>,
    ) -> Result<Staged> {
        let (device, conv) = self.ready_for_commit(conversation_id)?;
        let epoch = conv.epoch();
        let commit = conv.stage_remove_members(device, accounts)?;
        Ok(staged(conversation_id, epoch, commit, commit_id))
    }

    /// Stages a commit of received proposals (e.g. members leaving).
    pub fn commit_proposals(
        &mut self,
        conversation_id: &[u8],
        commit_id: Vec<u8>,
    ) -> Result<Staged> {
        let (device, conv) = self.ready_for_commit(conversation_id)?;
        let epoch = conv.epoch();
        let commit = conv.stage_commit_proposals(device)?;
        Ok(staged(conversation_id, epoch, commit, commit_id))
    }

    /// A proposal removing this device, for the other members to commit.
    pub fn leave(&mut self, conversation_id: &[u8], message_id: Vec<u8>) -> Result<Envelope> {
        let (device, conv) = self.ready_for_commit(conversation_id)?;
        let epoch = conv.epoch();
        let proposal = conv.leave(device)?;
        Ok(envelope(
            conversation_id,
            epoch,
            ContentType::Proposal,
            proposal,
            message_id,
        ))
    }

    /// False once this device has been removed (or its departure committed).
    pub fn is_active(&self, conversation_id: &[u8]) -> Result<bool> {
        Ok(self.conversation(conversation_id)?.is_active())
    }

    pub fn has_pending_proposals(&self, conversation_id: &[u8]) -> Result<bool> {
        Ok(self.conversation(conversation_id)?.has_pending_proposals())
    }

    pub fn confirm_commit(&mut self, conversation_id: &[u8]) -> Result<()> {
        let device = &self.device;
        self.conversations
            .get_mut(conversation_id)
            .ok_or(Error::Malformed("unknown conversation"))?
            .merge_pending_commit(device)
    }

    pub fn discard_commit(&mut self, conversation_id: &[u8]) -> Result<()> {
        let device = &self.device;
        self.conversations
            .get_mut(conversation_id)
            .ok_or(Error::Malformed("unknown conversation"))?
            .clear_pending_commit(device)
    }

    pub fn send(
        &mut self,
        conversation_id: &[u8],
        content: &Content,
        message_id: Vec<u8>,
    ) -> Result<Envelope> {
        if matches!(content.body, Some(content::Body::Presence(_))) {
            return Err(Error::Malformed("presence requires ephemeral transport"));
        }
        let conv = self
            .conversations
            .get_mut(conversation_id)
            .ok_or(Error::Malformed("unknown conversation"))?;
        envelope::seal(conv, &self.device, &content.encode_to_vec(), message_id)
    }

    /// Test helper for the documented shared-ratchet failure and isolation model.
    /// Do not expose this operation on the production chat client.
    #[cfg(test)]
    pub(crate) fn encrypt_presence(
        &mut self,
        event: &chat_proto::v1::PresenceEvent,
        now_ms: u64,
    ) -> Result<Vec<u8>> {
        let conv = self
            .conversations
            .get_mut(&event.conversation_id)
            .ok_or(Error::Malformed("unknown conversation"))?;
        if !crate::presence::valid_event(
            event,
            self.device.identity(),
            &conv.member_identities(),
            &event.conversation_id,
            &event.recipient_account,
            event.consent_generation,
            now_ms,
        ) {
            return Err(Error::Malformed("invalid presence"));
        }
        let content = Content {
            sent_at_ms: event.sent_at_ms,
            body: Some(content::Body::Presence(event.clone())),
            reply_to: None,
            reply_to_hash: None,
        };
        conv.encrypt(&self.device, &content.encode_to_vec())
    }

    /// Test helper for the experimental presence ratchet model only.
    #[cfg(test)]
    pub(crate) fn receive_presence(
        &mut self,
        conversation_id: &[u8],
        ciphertext: &[u8],
        sender_account: &[u8],
        generation: u64,
        now_ms: u64,
    ) -> Result<Option<(Vec<u8>, chat_proto::v1::PresenceEvent)>> {
        let conv = self
            .conversations
            .get_mut(conversation_id)
            .ok_or(Error::Malformed("unknown conversation"))?;
        let Received::Application { sender, data } = conv.receive(&self.device, ciphertext)? else {
            return Ok(None);
        };
        let Ok(content) = Content::decode(data.as_slice()) else {
            return Ok(None);
        };
        let Some(content::Body::Presence(event)) = content.body else {
            return Ok(None);
        };
        if sender_account.len() != 16
            || sender.len() != 32
            || sender[..16] != *sender_account
            || self.device.identity().len() != 32
            || content.sent_at_ms != event.sent_at_ms
            || content.reply_to.is_some()
            || content.reply_to_hash.is_some()
            || !crate::presence::valid_event(
                &event,
                &sender,
                &conv.member_identities(),
                conversation_id,
                &self.device.identity()[..16],
                generation,
                now_ms,
            )
        {
            return Ok(None);
        }
        Ok(Some((sender, event)))
    }

    /// Checks an unauthenticated header for deferral only. Never accept or
    /// acknowledge a delivery using this result. The caller must check that the
    /// local app already recorded a departure before deferring anything.
    pub fn is_future_group_delivery(&self, delivered_id: &[u8], env: &Envelope) -> bool {
        env.version == PROTOCOL_VERSION
            && env.conversation_id == delivered_id
            && matches!(
                ContentType::try_from(env.content_type),
                Ok(ContentType::Application | ContentType::Handshake | ContentType::Proposal)
            )
            && self
                .conversations
                .get(delivered_id)
                .is_some_and(|conv| conv.is_active() && conv.has_future_header(&env.ciphertext))
    }

    /// Before the rejoin epoch, this device has no valid receiving ratchet.
    /// The header is unauthenticated and can only justify deferral.
    pub fn is_pre_rejoin_delivery(&self, delivered_id: &[u8], env: &Envelope, epoch: u64) -> bool {
        env.version == PROTOCOL_VERSION
            && env.conversation_id == delivered_id
            && matches!(
                ContentType::try_from(env.content_type),
                Ok(ContentType::Application | ContentType::Handshake | ContentType::Proposal)
            )
            && self.conversations.get(delivered_id).is_some_and(|conv| {
                conv.unauthenticated_header_epoch(&env.ciphertext)
                    .is_some_and(|message_epoch| message_epoch < epoch)
            })
    }

    pub fn receive(&mut self, env: &Envelope) -> Result<Event> {
        if env.content_type == i32::from(ContentType::Welcome) {
            if self.conversations.contains_key(&env.conversation_id) {
                return Ok(Event::Ignored);
            }
            let conv = Conversation::join_checked(
                &self.device,
                &env.ciphertext,
                Some(&env.conversation_id),
            )?;
            let conversation_id = conv.id();
            let restricted_channel = conv.is_restricted_channel()?;
            self.conversations.insert(conversation_id.clone(), conv);
            return Ok(Event::Joined {
                conversation_id,
                restricted_channel,
            });
        }
        let conv = self
            .conversations
            .get_mut(&env.conversation_id)
            .ok_or(Error::Malformed("unknown conversation"))?;
        let (received, message_epoch) = envelope::open_with_epoch(conv, &self.device, env)?;
        Ok(match received {
            Received::Application { sender, data } => {
                let content = Content::decode(data.as_slice())?;
                // Presence is never exposed through the durable receive path.
                if matches!(content.body, Some(content::Body::Presence(_))) {
                    return Ok(Event::Ignored);
                }
                // Recovery controls and explicit roles do not cross epochs.
                // A delayed grant must not apply to a later membership. Discard
                // the body, not the advanced ratchet.
                if message_epoch != conv.epoch()
                    && match &content.body {
                        Some(
                            content::Body::GroupTopicRequest(_)
                            | content::Body::GroupTopicAttestation(_),
                        ) => true,
                        Some(content::Body::GroupInfo(info)) => !info.granted_admin.is_empty(),
                        _ => false,
                    }
                {
                    return Ok(Event::Ignored);
                }
                if let Some(content::Body::Deletion(deletion)) = &content.body
                    && !valid_deletion(&sender, deletion, content.sent_at_ms)
                {
                    // MLS already advanced its receiver ratchet. Ignore the invalid
                    // application body, but keep that state for the next message.
                    return Ok(Event::Ignored);
                }
                Event::Message {
                    conversation_id: env.conversation_id.clone(),
                    sender,
                    content,
                }
            }
            Received::EpochChanged(epoch) => Event::EpochChanged {
                conversation_id: env.conversation_id.clone(),
                epoch,
            },
            Received::Proposal { sender } => Event::Proposal {
                conversation_id: env.conversation_id.clone(),
                sender,
            },
        })
    }

    /// The device and a conversation without a pending commit.
    fn ready_for_commit(&mut self, conversation_id: &[u8]) -> Result<(&Device, &mut Conversation)> {
        let conv = self
            .conversations
            .get_mut(conversation_id)
            .ok_or(Error::Malformed("unknown conversation"))?;
        if conv.has_pending_commit() {
            return Err(Error::Malformed("a membership change is already pending"));
        }
        Ok((&self.device, conv))
    }

    /// Installs a call's SFrame keys for the conversation's current epoch
    /// (ADR-0030): this device sends under its own leaf; every other member
    /// device's key is accepted. Call again when the epoch changes.
    pub fn install_call_keys(
        &self,
        conversation_id: &[u8],
        call_id: &[u8],
        keys: &mut crate::call::CallKeys,
    ) -> Result<()> {
        let conv = self.conversation(conversation_id)?;
        let own = conv.own_leaf();
        let others: Vec<u32> = conv
            .member_leaves()
            .into_iter()
            .map(|(_, leaf)| leaf)
            .filter(|leaf| *leaf != own)
            .collect();
        let base = conv.export_call_key(&self.device, call_id)?;
        keys.install(&base, conv.epoch(), own, &others)
    }

    fn conversation(&self, id: &[u8]) -> Result<&Conversation> {
        self.conversations
            .get(id)
            .ok_or(Error::Malformed("unknown conversation"))
    }
}

/// Checks protocol shape and MLS author authority, not original eligibility.
/// The worker must verify the authentic original hash and signed time difference.
pub(crate) fn valid_deletion(
    sender: &[u8],
    deletion: &chat_proto::v1::Deletion,
    sent_at_ms: u64,
) -> bool {
    sender.len() == crate::mls::IDENTITY_LEN
        && deletion.target.len() == 16
        && deletion.target_hash.len() == 32
        && deletion.target_author.len() == 16
        && sender[..16] == deletion.target_author
        && (1..=9_007_199_254_740_991).contains(&sent_at_ms)
}

/// Binds a quote to authenticated sender identity and decoded protobuf content.
/// Keep this encoding stable across clients. Do not hash UI-normalized fields.
#[cfg(any(feature = "wasm", test))]
pub(crate) fn content_hash(sender: &[u8], content: &Content) -> Vec<u8> {
    let mut hash = Sha256::new();
    hash.update(b"chat.reply-content.v1\0");
    hash.update((sender.len() as u64).to_le_bytes());
    hash.update(sender);
    hash.update(content.encode_to_vec());
    hash.finalize().to_vec()
}

#[cfg(test)]
mod tests {
    use chat_proto::v1::{Text, content};

    use super::*;

    fn text(body: &str) -> Content {
        Content {
            sent_at_ms: 1,
            reply_to: None,
            reply_to_hash: None,
            body: Some(content::Body::Text(Text {
                body: body.to_owned(),
            })),
        }
    }

    #[test]
    fn verified_rejoin_replaces_only_a_removed_group_after_restore() {
        let alice_id = [1; 32];
        let bob_id = [2; 32];
        let carol_id = [3; 32];
        let mut alice = Client::new(Device::new(&alice_id).unwrap());
        let mut bob = Client::new(Device::new(&bob_id).unwrap());
        let mut carol = Client::new(Device::new(&carol_id).unwrap());
        let bob_key = bob.key_packages(1).unwrap().pop().unwrap();
        let carol_key = carol.key_packages(1).unwrap().pop().unwrap();
        let group = alice
            .start_conversation(
                &[
                    JoinPackage {
                        identity: &bob_id,
                        key_package: &bob_key,
                    },
                    JoinPackage {
                        identity: &carol_id,
                        key_package: &carol_key,
                    },
                ],
                vec![1; 16],
            )
            .unwrap();
        bob.receive(&group.welcome).unwrap();
        carol.receive(&group.welcome).unwrap();
        let group = group.conversation_id;
        let bob_key = bob.key_packages(1).unwrap().pop().unwrap();
        let other = alice
            .start_conversation(
                &[JoinPackage {
                    identity: &bob_id,
                    key_package: &bob_key,
                }],
                vec![2; 16],
            )
            .unwrap();
        bob.receive(&other.welcome).unwrap();
        let other = other.conversation_id;
        assert!(!bob.is_rejoin_source(&group));
        let proposal = carol.leave(&group, vec![3; 16]).unwrap();
        bob.receive(&proposal).unwrap();
        assert!(bob.has_pending_proposals(&group).unwrap());
        // Alice did not receive Carol's proposal. The authenticated commit
        // removes Bob only, so Bob can have a stale proposal in storage.
        let removal = alice
            .remove_members(&group, &[&bob_id], vec![4; 16])
            .unwrap();
        alice.confirm_commit(&group).unwrap();
        let active_before_removal = Client::restore(&bob.snapshot().unwrap()).unwrap();
        bob.receive(&removal.commit).unwrap();
        carol.receive(&removal.commit).unwrap();
        let key = bob.key_packages(1).unwrap().pop().unwrap();
        assert_eq!(
            bob.public_signing_key(),
            alice.key_package_signing_key(&key).unwrap()
        );
        bob = Client::restore(&bob.snapshot().unwrap()).unwrap();
        assert!(bob.is_rejoin_source(&group));
        assert!(!carol.is_rejoin_source(&group));
        assert!(!bob.is_rejoin_source(&other));
        let add = alice
            .add_members(
                &group,
                &[JoinPackage {
                    identity: &bob_id,
                    key_package: &key,
                }],
                vec![5; 16],
                vec![6; 16],
            )
            .unwrap();
        alice.confirm_commit(&group).unwrap();
        let proof = RejoinProof {
            epoch: alice.epoch(&group).unwrap(),
            package_hash: Sha256::digest(&key).into(),
            verifier: alice_id,
            verifier_key_hash: Sha256::digest(alice.public_signing_key()).into(),
        };
        let welcome = add.welcome;
        let before: BTreeMap<_, _> = bob.device.provider().export().into_iter().collect();
        assert!(
            active_before_removal
                .stage_verified_rejoin(&group, &[6; 16], &welcome, &proof)
                .is_err()
        );
        assert!(
            bob.stage_verified_rejoin(&other, &[6; 16], &welcome, &proof)
                .is_err()
        );
        assert!(
            bob.stage_verified_rejoin(&group, &[7; 16], &welcome, &proof)
                .is_err()
        );
        for wrong in [
            RejoinProof {
                package_hash: [0; 32],
                ..proof
            },
            RejoinProof {
                verifier: carol_id,
                ..proof
            },
            RejoinProof {
                verifier_key_hash: [0; 32],
                ..proof
            },
        ] {
            assert!(
                bob.stage_verified_rejoin(&group, &[6; 16], &welcome, &wrong)
                    .is_err()
            );
        }
        let replacement = bob
            .stage_verified_rejoin(&group, &[6; 16], &welcome, &proof)
            .unwrap();
        assert_eq!(
            bob.device
                .provider()
                .export()
                .into_iter()
                .collect::<BTreeMap<_, _>>(),
            before
        );
        assert!(bob.is_rejoin_source(&group));
        let mut joined = Client::restore(&replacement.snapshot().unwrap()).unwrap();
        assert!(joined.is_active(&group).unwrap());
        assert!(!joined.has_pending_proposals(&group).unwrap());
        assert_eq!(joined.epoch(&group).unwrap(), proof.epoch);
        assert!(
            joined
                .stage_verified_rejoin(&group, &[6; 16], &welcome, &proof)
                .is_err()
        );
        assert!(matches!(
            joined
                .receive(&alice.send(&group, &text("new epoch"), vec![8; 16]).unwrap())
                .unwrap(),
            Event::Message { .. }
        ));
        let direct = alice
            .send(&other, &text("unrelated group"), vec![9; 16])
            .unwrap();
        assert!(matches!(
            joined.receive(&direct).unwrap(),
            Event::Message { .. }
        ));
        assert!(matches!(
            bob.receive(&direct).unwrap(),
            Event::Message { .. }
        ));
    }

    #[test]
    fn rejoin_welcome_envelope_survives_canonical_transport_encoding() {
        use chat_proto::v1::{ClientFrame, SendEnvelope, ServerFrame, client_frame, server_frame};
        let mut alice = Client::new(Device::new(&[1; 32]).unwrap());
        let bob = Client::new(Device::new(&[2; 32]).unwrap());
        let existing = Device::new(&[3; 32]).unwrap();
        let existing_package = existing.key_package().unwrap();
        let group = alice
            .start_conversation(
                &[JoinPackage::of(&existing, &existing_package)],
                vec![1; 16],
            )
            .unwrap()
            .conversation_id;
        let package = bob.key_packages(1).unwrap().pop().unwrap();
        let add = alice
            .add_members(
                &group,
                &[JoinPackage {
                    identity: bob.identity(),
                    key_package: &package,
                }],
                vec![2; 16],
                vec![3; 16],
            )
            .unwrap();
        let original = add.welcome.encode_to_vec();
        let frame = ClientFrame {
            request_id: 1,
            body: Some(client_frame::Body::Send(SendEnvelope {
                envelope: Some(add.commit),
                welcome: Some(Envelope::decode(original.as_slice()).unwrap()),
                ..Default::default()
            })),
        };
        let Some(client_frame::Body::Send(send)) =
            ClientFrame::decode(frame.encode_to_vec().as_slice())
                .unwrap()
                .body
        else {
            panic!("expected a send")
        };
        let queued = send.welcome.unwrap().encode_to_vec();
        let delivery = ServerFrame {
            request_id: 0,
            body: Some(server_frame::Body::Deliver(
                Envelope::decode(queued.as_slice()).unwrap(),
            )),
        };
        let Some(server_frame::Body::Deliver(delivered)) =
            ServerFrame::decode(delivery.encode_to_vec().as_slice())
                .unwrap()
                .body
        else {
            panic!("expected a delivery")
        };
        assert_eq!(delivered.encode_to_vec(), original);
    }

    #[test]
    fn future_delivery_uses_inner_group_and_epoch_without_changing_state() {
        let mut alice = Client::new(Device::new(b"alice").unwrap());
        let mut bob = Client::new(Device::new(b"bob").unwrap());
        let kp = bob.key_packages(1).unwrap().remove(0);
        let started = alice
            .start_conversation(
                &[JoinPackage {
                    identity: b"bob",
                    key_package: &kp,
                }],
                vec![1],
            )
            .unwrap();
        let id = started.conversation_id;
        bob.receive(&started.welcome).unwrap();
        let kp = bob.key_packages(1).unwrap().remove(0);
        let other = alice
            .start_conversation(
                &[JoinPackage {
                    identity: b"bob",
                    key_package: &kp,
                }],
                vec![4],
            )
            .unwrap();
        bob.receive(&other.welcome).unwrap();
        let departed = alice.remove_members(&id, &[b"bob"], vec![2]).unwrap();
        alice.confirm_commit(&id).unwrap();
        let mut future = alice.send(&id, &text("later epoch"), vec![3]).unwrap();
        future.epoch = 0; // Only the inner MLS epoch matters.
        let mut current = departed.commit;
        current.epoch = u64::MAX;
        let before = bob.snapshot().unwrap();
        assert!(bob.is_future_group_delivery(&id, &future));
        assert!(!bob.is_future_group_delivery(&id, &current));
        assert!(!bob.is_future_group_delivery(&id, &started.welcome));
        assert!(!bob.is_future_group_delivery(b"unknown", &future));
        let mut wrong_route = future.clone();
        wrong_route.conversation_id = b"unknown".to_vec();
        assert!(!bob.is_future_group_delivery(&id, &wrong_route));
        assert!(!bob.is_future_group_delivery(b"unknown", &wrong_route));
        wrong_route.conversation_id = other.conversation_id;
        assert!(!bob.is_future_group_delivery(&wrong_route.conversation_id, &wrong_route));
        let mut malformed = future.clone();
        malformed.ciphertext.push(0);
        assert!(!bob.is_future_group_delivery(&id, &malformed));
        let mut unsupported = future;
        unsupported.version = 0;
        assert!(!bob.is_future_group_delivery(&id, &unsupported));
        assert_eq!(bob.snapshot().unwrap(), before);
        bob.receive(&current).unwrap();
        assert!(!bob.is_active(&id).unwrap());
    }

    #[test]
    fn restricted_welcome_is_classified_before_application_binding() {
        let mut alice = Client::new(Device::new(b"alice").unwrap());
        let mut bob = Client::new(Device::new(b"bob").unwrap());
        let kp = bob.key_packages(1).unwrap().remove(0);
        let started = alice
            .start_restricted_conversation(
                &[JoinPackage {
                    identity: b"bob",
                    key_package: &kp,
                }],
                vec![1],
            )
            .unwrap();
        let id = started.conversation_id;
        assert_eq!(
            bob.receive(&started.welcome).unwrap(),
            Event::Joined {
                conversation_id: id.clone(),
                restricted_channel: true,
            }
        );
        assert_eq!(bob.receive(&started.welcome).unwrap(), Event::Ignored);
        let mut restored = Client::restore(&bob.snapshot().unwrap()).unwrap();
        assert_eq!(restored.receive(&started.welcome).unwrap(), Event::Ignored);
        assert!(
            restored
                .conversation(&id)
                .unwrap()
                .is_restricted_channel()
                .unwrap()
        );
    }

    #[test]
    fn conversation_round_trip_with_restart() {
        let mut alice = Client::new(Device::new(b"alice").unwrap());
        let mut bob = Client::new(Device::new(b"bob").unwrap());
        let kp = bob.key_packages(1).unwrap().remove(0);

        let started = alice
            .start_conversation(
                &[JoinPackage {
                    identity: b"bob",
                    key_package: &kp,
                }],
                vec![1],
            )
            .unwrap();
        let id = started.conversation_id.clone();
        assert_eq!(
            bob.receive(&started.welcome).unwrap(),
            Event::Joined {
                conversation_id: id.clone(),
                restricted_channel: false,
            }
        );
        assert_eq!(
            bob.receive(&started.welcome).unwrap(),
            Event::Ignored,
            "duplicate welcome"
        );

        // Both sides restart from snapshots.
        let mut alice = Client::restore(&alice.snapshot().unwrap()).unwrap();
        let mut bob = Client::restore(&bob.snapshot().unwrap()).unwrap();
        assert_eq!(bob.conversation_ids(), vec![id.clone()]);
        assert_eq!(bob.members(&id).unwrap().len(), 2);
        assert_eq!(alice.epoch(&id).unwrap(), 1);
        assert_eq!(bob.epoch(&id).unwrap(), 1);
        assert!(alice.epoch(b"unknown-conversation").is_err());

        let env = alice.send(&id, &text("hi bob"), vec![2]).unwrap();
        assert_eq!(
            bob.receive(&env).unwrap(),
            Event::Message {
                conversation_id: id.clone(),
                sender: b"alice".to_vec(),
                content: text("hi bob")
            }
        );
        let env = bob.send(&id, &text("hi alice"), vec![3]).unwrap();
        assert!(
            matches!(alice.receive(&env).unwrap(), Event::Message { sender, .. } if sender == b"bob")
        );
    }

    #[test]
    fn replies_and_typing_preserve_authenticated_sender() {
        use chat_proto::v1::Typing;
        let mut alice = Client::new(Device::new(b"alice").unwrap());
        let mut bob = Client::new(Device::new(b"bob").unwrap());
        let kp = bob.key_packages(1).unwrap().remove(0);
        let started = alice
            .start_conversation(
                &[JoinPackage {
                    identity: b"bob",
                    key_package: &kp,
                }],
                vec![1],
            )
            .unwrap();
        bob.receive(&started.welcome).unwrap();
        let id = started.conversation_id;
        let mut reply = text("reply");
        reply.reply_to = Some(vec![7; 16]);
        reply.reply_to_hash = Some(content_hash(b"bob", &text("original")));
        let typing = |active| Content {
            sent_at_ms: 1000,
            reply_to: None,
            reply_to_hash: None,
            body: Some(content::Body::Typing(Typing {
                active,
                expires_at_ms: 6000,
                activity: None,
                tool: None,
            })),
        };
        for (index, content) in [reply, typing(true), typing(false), text("ordinary")]
            .into_iter()
            .enumerate()
        {
            let mut env = alice.send(&id, &content, vec![index as u8 + 2]).unwrap();
            let expected_hash = content_hash(b"alice", &content);
            // The server can rename the outer id, but cannot redirect the hash.
            env.message_id = vec![99; 16];
            let received = bob.receive(&env).unwrap();
            if let Event::Message {
                sender, content, ..
            } = &received
            {
                assert_eq!(content_hash(sender, content), expected_hash);
            } else {
                panic!("expected an authenticated application message");
            }
            assert_eq!(
                received,
                Event::Message {
                    conversation_id: id.clone(),
                    sender: b"alice".to_vec(),
                    content,
                }
            );
        }
    }

    #[test]
    fn group_topic_is_encrypted_and_legacy_readers_advance() {
        #[derive(Clone, PartialEq, prost::Message)]
        struct LegacyContent {
            #[prost(uint64, tag = "1")]
            sent_at_ms: u64,
            #[prost(message, optional, tag = "2")]
            text: Option<Text>,
        }
        let mut alice = Client::new(Device::new(b"alice").unwrap());
        let mut bob = Client::new(Device::new(b"bob").unwrap());
        let kp = bob.key_packages(1).unwrap().remove(0);
        let started = alice
            .start_conversation(
                &[JoinPackage {
                    identity: b"bob",
                    key_package: &kp,
                }],
                vec![1],
            )
            .unwrap();
        bob.receive(&started.welcome).unwrap();
        let id = started.conversation_id;
        for (index, (topic, clock)) in [("secret topic", 1), ("", 2)].into_iter().enumerate() {
            let content = Content {
                sent_at_ms: 2,
                reply_to: None,
                reply_to_hash: None,
                body: Some(content::Body::GroupTopic(chat_proto::v1::GroupTopic {
                    text: topic.into(),
                    clock,
                })),
            };
            let env = alice.send(&id, &content, vec![index as u8 + 2]).unwrap();
            assert_eq!(env.content_type, i32::from(ContentType::Application));
            let Event::Message {
                sender,
                content: received,
                conversation_id,
            } = bob.receive(&env).unwrap()
            else {
                panic!("expected an authenticated topic");
            };
            assert_eq!(sender, b"alice");
            assert_eq!(conversation_id, id);
            assert_eq!(received, content);
            assert!(
                LegacyContent::decode(received.encode_to_vec().as_slice())
                    .unwrap()
                    .text
                    .is_none()
            );
        }
        let mut bob = Client::restore(&bob.snapshot().unwrap()).unwrap();
        let next = alice.send(&id, &text("after topic"), vec![4]).unwrap();
        assert!(
            matches!(bob.receive(&next).unwrap(), Event::Message { content, .. } if content == text("after topic"))
        );
    }

    #[test]
    fn restricted_channel_info_is_encrypted_and_legacy_readers_advance() {
        #[derive(Clone, PartialEq, prost::Message)]
        struct LegacyContent {
            #[prost(uint64, tag = "1")]
            sent_at_ms: u64,
            #[prost(message, optional, tag = "2")]
            text: Option<Text>,
            #[prost(message, optional, tag = "4")]
            group_info: Option<chat_proto::v1::GroupInfo>,
        }
        let mut alice = Client::new(Device::new(b"alice").unwrap());
        let mut bob = Client::new(Device::new(b"bob").unwrap());
        let kp = bob.key_packages(1).unwrap().remove(0);
        let started = alice
            .start_conversation(
                &[JoinPackage {
                    identity: b"bob",
                    key_package: &kp,
                }],
                vec![1; 16],
            )
            .unwrap();
        bob.receive(&started.welcome).unwrap();
        let id = started.conversation_id;
        let content = Content {
            sent_at_ms: 2,
            reply_to: None,
            reply_to_hash: None,
            body: Some(content::Body::RestrictedChannelInfo(
                chat_proto::v1::RestrictedChannelInfo {
                    parent_conversation_id: vec![7; 16],
                    name: "secret channel name".into(),
                    name_revision: 2,
                },
            )),
        };
        let env = alice.send(&id, &content, vec![2; 16]).unwrap();
        assert_eq!(env.content_type, i32::from(ContentType::Application));
        assert!(
            !env.encode_to_vec()
                .windows(b"secret channel name".len())
                .any(|w| w == b"secret channel name")
        );
        let Event::Message {
            sender,
            conversation_id,
            content: received,
        } = bob.receive(&env).unwrap()
        else {
            panic!("expected an authenticated channel info message");
        };
        assert_eq!(sender, b"alice");
        assert_eq!(conversation_id, id);
        assert_eq!(received, content);
        let legacy = LegacyContent::decode(received.encode_to_vec().as_slice()).unwrap();
        assert!(legacy.text.is_none());
        assert!(legacy.group_info.is_none());
        let mut bob = Client::restore(&bob.snapshot().unwrap()).unwrap();
        let next = alice
            .send(&id, &text("after channel info"), vec![3; 16])
            .unwrap();
        assert!(
            matches!(bob.receive(&next).unwrap(), Event::Message { content, .. } if content == text("after channel info"))
        );
    }

    #[test]
    fn reactions_preserve_mls_authentication_and_legacy_ratchets() {
        #[derive(Clone, PartialEq, prost::Message)]
        struct LegacyContent {
            #[prost(uint64, tag = "1")]
            sent_at_ms: u64,
            #[prost(message, optional, tag = "2")]
            text: Option<Text>,
        }
        let mut alice = Client::new(Device::new(b"alice").unwrap());
        let mut bob = Client::new(Device::new(b"bob").unwrap());
        let kp = bob.key_packages(1).unwrap().remove(0);
        let started = alice
            .start_conversation(
                &[JoinPackage {
                    identity: b"bob",
                    key_package: &kp,
                }],
                vec![1],
            )
            .unwrap();
        bob.receive(&started.welcome).unwrap();
        let id = started.conversation_id;
        let reaction = Content {
            sent_at_ms: 2,
            reply_to: None,
            reply_to_hash: None,
            body: Some(content::Body::Reaction(chat_proto::v1::Reaction {
                target: vec![7; 16],
                target_hash: content_hash(b"bob", &text("original")),
                target_author: vec![8; 16],
                emoji: "👍".into(),
            })),
        };
        let env = alice.send(&id, &reaction, vec![2]).unwrap();
        let Event::Message {
            sender,
            content,
            conversation_id,
        } = bob.receive(&env).unwrap()
        else {
            panic!("expected an authenticated reaction");
        };
        assert_eq!(sender, b"alice");
        assert_eq!(conversation_id, id);
        assert_eq!(content, reaction);
        assert!(
            LegacyContent::decode(content.encode_to_vec().as_slice())
                .unwrap()
                .text
                .is_none()
        );
        // An old reader ignores the unknown body, but must retain the advanced MLS state.
        let mut bob = Client::restore(&bob.snapshot().unwrap()).unwrap();
        let next = alice
            .send(&id, &text("after ignored reaction"), vec![3])
            .unwrap();
        assert!(
            matches!(bob.receive(&next).unwrap(), Event::Message { content, .. } if content == text("after ignored reaction"))
        );
    }

    #[test]
    fn deletions_bind_own_account_across_devices_and_survive_legacy_restart() {
        #[derive(Clone, PartialEq, prost::Message)]
        struct LegacyContent {
            #[prost(uint64, tag = "1")]
            sent_at_ms: u64,
            #[prost(message, optional, tag = "2")]
            text: Option<Text>,
        }
        let mut author_id = vec![1; 16];
        author_id.extend([2; 16]);
        let mut linked_id = vec![1; 16];
        linked_id.extend([3; 16]);
        let peer_id = vec![4; 32];
        let mut author = Client::new(Device::new(&author_id).unwrap());
        let mut linked = Client::new(Device::new(&linked_id).unwrap());
        let mut peer = Client::new(Device::new(&peer_id).unwrap());
        let linked_kp = linked.key_packages(1).unwrap().remove(0);
        let peer_kp = peer.key_packages(1).unwrap().remove(0);
        let started = author
            .start_conversation(
                &[
                    JoinPackage {
                        identity: &linked_id,
                        key_package: &linked_kp,
                    },
                    JoinPackage {
                        identity: &peer_id,
                        key_package: &peer_kp,
                    },
                ],
                vec![1; 16],
            )
            .unwrap();
        linked.receive(&started.welcome).unwrap();
        peer.receive(&started.welcome).unwrap();
        let id = started.conversation_id;
        let original = text("original from another own device");
        let hash = content_hash(&author_id, &original);
        let original_env = author.send(&id, &original, vec![2; 16]).unwrap();
        linked.receive(&original_env).unwrap();
        peer.receive(&original_env).unwrap();
        let deletion = Content {
            sent_at_ms: 3_600_001,
            reply_to: None,
            reply_to_hash: None,
            body: Some(content::Body::Deletion(chat_proto::v1::Deletion {
                target: vec![2; 16],
                target_hash: hash,
                target_author: vec![1; 16],
            })),
        };
        let env = linked.send(&id, &deletion, vec![3; 16]).unwrap();
        let Event::Message {
            sender,
            content,
            conversation_id,
        } = peer.receive(&env).unwrap()
        else {
            panic!("expected an authenticated deletion");
        };
        assert_eq!(sender, linked_id);
        assert_eq!(conversation_id, id);
        assert_eq!(content, deletion);
        assert!(matches!(
            author.receive(&env).unwrap(),
            Event::Message { .. }
        ));
        // An older reader has no tag 15. Decryption must still persist the ratchet.
        let old = LegacyContent::decode(content.encode_to_vec().as_slice()).unwrap();
        assert_eq!(old.sent_at_ms, 3_600_001);
        assert!(old.text.is_none());
        let mut peer = Client::restore(&peer.snapshot().unwrap()).unwrap();
        let next = linked
            .send(&id, &text("after deletion"), vec![4; 16])
            .unwrap();
        assert!(
            matches!(peer.receive(&next).unwrap(), Event::Message { content, .. } if content == text("after deletion"))
        );
    }

    #[test]
    fn malformed_and_forged_deletions_are_ignored_without_losing_the_ratchet() {
        let sender_id = vec![1; 32];
        let recipient_id = vec![2; 32];
        let mut sender = Client::new(Device::new(&sender_id).unwrap());
        let mut recipient = Client::new(Device::new(&recipient_id).unwrap());
        let kp = recipient.key_packages(1).unwrap().remove(0);
        let started = sender
            .start_conversation(
                &[JoinPackage {
                    identity: &recipient_id,
                    key_package: &kp,
                }],
                vec![1; 16],
            )
            .unwrap();
        recipient.receive(&started.welcome).unwrap();
        let id = started.conversation_id;
        let valid = chat_proto::v1::Deletion {
            target: vec![3; 16],
            target_hash: vec![4; 32],
            target_author: vec![1; 16],
        };
        assert!(valid_deletion(&sender_id, &valid, 1));
        assert!(valid_deletion(&sender_id, &valid, 9_007_199_254_740_991));
        assert!(!valid_deletion(&sender_id[..31], &valid, 1));
        let mut invalid = Vec::new();
        for width in [0, 15, 17] {
            invalid.push((
                chat_proto::v1::Deletion {
                    target: vec![3; width],
                    ..valid.clone()
                },
                1,
            ));
            invalid.push((
                chat_proto::v1::Deletion {
                    target_author: vec![1; width],
                    ..valid.clone()
                },
                1,
            ));
        }
        for width in [0, 31, 33] {
            invalid.push((
                chat_proto::v1::Deletion {
                    target_hash: vec![4; width],
                    ..valid.clone()
                },
                1,
            ));
        }
        invalid.push((
            chat_proto::v1::Deletion {
                target_author: vec![2; 16],
                ..valid.clone()
            },
            1,
        ));
        for at in [0, 9_007_199_254_740_992, u64::MAX] {
            invalid.push((valid.clone(), at));
        }
        for (deletion, at) in invalid {
            assert!(!valid_deletion(&sender_id, &deletion, at));
            let content = Content {
                sent_at_ms: at,
                reply_to: None,
                reply_to_hash: None,
                body: Some(content::Body::Deletion(deletion)),
            };
            let env = sender.send(&id, &content, vec![5; 16]).unwrap();
            assert!(matches!(recipient.receive(&env).unwrap(), Event::Ignored));
            recipient = Client::restore(&recipient.snapshot().unwrap()).unwrap();
            let next = sender
                .send(&id, &text("after invalid deletion"), vec![6; 16])
                .unwrap();
            assert!(
                matches!(recipient.receive(&next).unwrap(), Event::Message { content, .. } if content == text("after invalid deletion"))
            );
        }
    }

    #[test]
    fn quote_hash_binds_sender_and_exact_content() {
        let original = text("hello");
        let expected = content_hash(b"alice-device-1", &original);
        assert_eq!(expected.len(), 32);
        assert_eq!(
            expected,
            content_hash(
                b"alice-device-1",
                &Content::decode(original.encode_to_vec().as_slice()).unwrap()
            )
        );
        assert_ne!(expected, content_hash(b"alice-device-2", &original));
        let mut changed = original.clone();
        changed.sent_at_ms += 1;
        assert_ne!(expected, content_hash(b"alice-device-1", &changed));
        assert_ne!(
            expected,
            content_hash(b"alice-device-1", &text("different"))
        );
        changed = original.clone();
        changed.reply_to = Some(vec![1; 16]);
        changed.reply_to_hash = Some(vec![2; 32]);
        assert_ne!(expected, content_hash(b"alice-device-1", &changed));
        changed.reply_to_hash = None;
        let absent = content_hash(b"alice-device-1", &changed);
        changed.reply_to_hash = Some(Vec::new());
        assert_ne!(absent, content_hash(b"alice-device-1", &changed));
    }

    #[test]
    fn legacy_content_ignores_reply_and_typing_fields() {
        use prost::Message;
        // Model the previous schema without the new fields.
        #[derive(Clone, PartialEq, Message)]
        struct LegacyContent {
            #[prost(uint64, tag = "1")]
            sent_at_ms: u64,
            #[prost(message, optional, tag = "2")]
            text: Option<Text>,
        }
        let mut reply = text("reply");
        reply.reply_to = Some(vec![7; 16]);
        reply.reply_to_hash = Some(vec![8; 32]);
        let legacy = LegacyContent::decode(reply.encode_to_vec().as_slice()).unwrap();
        assert_eq!(legacy.text.unwrap().body, "reply");
        let ordinary = LegacyContent {
            sent_at_ms: 1,
            text: Some(Text { body: "old".into() }),
        };
        assert_eq!(
            Content::decode(ordinary.encode_to_vec().as_slice()).unwrap(),
            text("old")
        );
        let typing = Content {
            sent_at_ms: 1000,
            reply_to: None,
            reply_to_hash: None,
            body: Some(content::Body::Typing(chat_proto::v1::Typing {
                active: true,
                expires_at_ms: 6000,
                activity: None,
                tool: None,
            })),
        };
        assert!(
            LegacyContent::decode(typing.encode_to_vec().as_slice())
                .unwrap()
                .text
                .is_none()
        );
    }

    #[test]
    fn typing_detail_is_compatible_with_old_readers_and_senders() {
        #[derive(Clone, PartialEq, prost::Message)]
        struct OldTyping {
            #[prost(bool, tag = "1")]
            active: bool,
            #[prost(uint64, tag = "2")]
            expires_at_ms: u64,
        }
        let new = chat_proto::v1::Typing {
            active: true,
            expires_at_ms: 9000,
            activity: Some("using".into()),
            tool: Some("read_file".into()),
        };
        let old = OldTyping::decode(new.encode_to_vec().as_slice()).unwrap();
        assert!(old.active);
        assert_eq!(old.expires_at_ms, 9000);
        let decoded = chat_proto::v1::Typing::decode(old.encode_to_vec().as_slice()).unwrap();
        assert_eq!(decoded.activity, None);
        assert_eq!(decoded.tool, None);
        assert!(decoded.active);
        assert_eq!(decoded.expires_at_ms, 9000);
    }

    #[test]
    fn typing_schema_invalid_details_are_rejected_by_new_reader() {
        #[derive(Clone, PartialEq, prost::Message)]
        struct OldTyping {
            #[prost(bool, tag = "1")]
            active: bool,
            #[prost(uint64, tag = "2")]
            expires_at_ms: u64,
        }
        // The old schema skips unknown fields. The new schema rejects invalid
        // UTF-8 and the wrong wire type before semantic fallback can run.
        for detail in [
            &[0x1a, 0x01, 0xff][..], // activity: invalid UTF-8
            &[0x22, 0x01, 0xff][..], // tool: invalid UTF-8
            &[0x18, 0x01][..],       // activity: varint, not string
            &[0x20, 0x01][..],       // tool: varint, not string
        ] {
            let mut wire = vec![0x08, 0x01, 0x10, 0x64];
            wire.extend_from_slice(detail);
            let old = OldTyping::decode(wire.as_slice()).unwrap();
            assert!(old.active);
            assert_eq!(old.expires_at_ms, 100);
            assert!(chat_proto::v1::Typing::decode(wire.as_slice()).is_err());
        }
    }

    #[test]
    fn call_media_keys_agree_through_mls() {
        use crate::call::CallKeys;
        let mut alice = Client::new(Device::new(b"alice").unwrap());
        let mut bob = Client::new(Device::new(b"bob").unwrap());
        let kp = bob.key_packages(1).unwrap().remove(0);
        let started = alice
            .start_conversation(
                &[JoinPackage {
                    identity: b"bob",
                    key_package: &kp,
                }],
                vec![1],
            )
            .unwrap();
        let id = started.conversation_id.clone();
        bob.receive(&started.welcome).unwrap();

        let (mut a, mut b) = (CallKeys::new(), CallKeys::new());
        alice.install_call_keys(&id, b"call-1", &mut a).unwrap();
        bob.install_call_keys(&id, b"call-1", &mut b).unwrap();
        let frame = a.encrypt(b"opus frame", 0).unwrap();
        assert_eq!(b.decrypt(&frame, 0).unwrap(), b"opus frame");
        assert_eq!(
            a.decrypt(&b.encrypt(b"back", 0).unwrap(), 0).unwrap(),
            b"back"
        );

        // Another call in the same conversation has other keys.
        let mut other = CallKeys::new();
        bob.install_call_keys(&id, b"call-2", &mut other).unwrap();
        assert!(other.decrypt(&a.encrypt(b"x", 0).unwrap(), 0).is_err());
    }

    #[test]
    fn add_members_to_an_existing_conversation() {
        let mut alice = Client::new(Device::new(b"alice").unwrap());
        let mut bob = Client::new(Device::new(b"bob").unwrap());
        let mut carol = Client::new(Device::new(b"carol").unwrap());
        let bob_kp = bob.key_packages(1).unwrap().remove(0);
        let started = alice
            .start_conversation(
                &[JoinPackage {
                    identity: b"bob",
                    key_package: &bob_kp,
                }],
                vec![1],
            )
            .unwrap();
        let id = started.conversation_id.clone();
        bob.receive(&started.welcome).unwrap();

        let carol_kp = carol.key_packages(1).unwrap().remove(0);
        // A lost race: discard and nothing changes.
        alice
            .add_members(
                &id,
                &[JoinPackage {
                    identity: b"carol",
                    key_package: &carol_kp,
                }],
                vec![2],
                vec![3],
            )
            .unwrap();
        assert!(
            alice
                .add_members(
                    &id,
                    &[JoinPackage {
                        identity: b"carol",
                        key_package: &carol_kp
                    }],
                    vec![2],
                    vec![3],
                )
                .is_err(),
            "one at a time"
        );
        alice.discard_commit(&id).unwrap();
        assert_eq!(alice.members(&id).unwrap().len(), 2);

        let carol_kp = carol.key_packages(1).unwrap().remove(0);
        let added = alice
            .add_members(
                &id,
                &[JoinPackage {
                    identity: b"carol",
                    key_package: &carol_kp,
                }],
                vec![4],
                vec![5],
            )
            .unwrap();
        assert_eq!(added.commit.content_type, i32::from(ContentType::Handshake));
        assert_eq!(
            added.commit_hash,
            Sha256::digest(&added.commit.ciphertext).to_vec()
        );
        alice.confirm_commit(&id).unwrap();
        assert!(matches!(
            bob.receive(&added.commit).unwrap(),
            Event::EpochChanged { .. }
        ));
        assert_eq!(
            carol.receive(&added.welcome).unwrap(),
            Event::Joined {
                conversation_id: id.clone(),
                restricted_channel: false,
            }
        );

        assert_eq!(alice.epoch(&id).unwrap(), 2);
        assert_eq!(bob.epoch(&id).unwrap(), 2);
        assert_eq!(carol.epoch(&id).unwrap(), 2);
        let restored_carol = Client::restore(&carol.snapshot().unwrap()).unwrap();
        assert_eq!(restored_carol.epoch(&id).unwrap(), 2);

        let env = carol.send(&id, &text("hello both"), vec![6]).unwrap();
        for client in [&mut alice, &mut bob] {
            assert!(
                matches!(client.receive(&env).unwrap(), Event::Message { sender, .. } if sender == b"carol")
            );
        }
        assert_eq!(bob.members(&id).unwrap().len(), 3);
    }

    #[test]
    fn remove_and_leave_through_the_client() {
        let mut alice = Client::new(Device::new(b"alice-dev").unwrap());
        let mut bob = Client::new(Device::new(b"bob-dev").unwrap());
        let mut carol = Client::new(Device::new(b"carol-dev").unwrap());
        let kps = [
            bob.key_packages(1).unwrap().remove(0),
            carol.key_packages(1).unwrap().remove(0),
        ];
        let started = alice
            .start_conversation(
                &[
                    JoinPackage {
                        identity: b"bob-dev",
                        key_package: &kps[0],
                    },
                    JoinPackage {
                        identity: b"carol-dev",
                        key_package: &kps[1],
                    },
                ],
                vec![1],
            )
            .unwrap();
        let id = started.conversation_id.clone();
        bob.receive(&started.welcome).unwrap();
        carol.receive(&started.welcome).unwrap();

        // Bob leaves; Alice commits his proposal.
        let proposal = bob.leave(&id, vec![2]).unwrap();
        assert_eq!(proposal.content_type, i32::from(ContentType::Proposal));
        assert_eq!(
            alice.receive(&proposal).unwrap(),
            Event::Proposal {
                conversation_id: id.clone(),
                sender: b"bob-dev".to_vec()
            }
        );
        carol.receive(&proposal).unwrap();
        assert!(alice.has_pending_proposals(&id).unwrap());
        let staged = alice.commit_proposals(&id, vec![3]).unwrap();
        assert_eq!(
            staged.commit_hash,
            Sha256::digest(&staged.commit.ciphertext).to_vec()
        );
        alice.confirm_commit(&id).unwrap();
        bob.receive(&staged.commit).unwrap();
        carol.receive(&staged.commit).unwrap();
        assert!(!bob.is_active(&id).unwrap());
        assert_eq!(carol.members(&id).unwrap().len(), 2);

        // Alice removes Carol.
        let staged = alice.remove_members(&id, &[b"carol"], vec![4]).unwrap();
        alice.confirm_commit(&id).unwrap();
        carol.receive(&staged.commit).unwrap();
        assert!(!carol.is_active(&id).unwrap());
        assert_eq!(alice.members(&id).unwrap(), vec![b"alice-dev".to_vec()]);
    }

    #[test]
    fn rejects_bad_snapshots_and_unknown_conversations() {
        assert!(Client::restore(b"junk").is_err());
        let mut alice = Client::new(Device::new(b"alice").unwrap());
        assert!(alice.send(b"nope", &text("x"), vec![]).is_err());
    }
}
