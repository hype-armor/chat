//! JavaScript bindings used by the web client's core worker.

use chat_proto::v1::{
    Ack, Attachment, Authenticate, Call, ClientFrame, Content, ContentType, Deletion, DeviceSync,
    Envelope, GroupInfo, GroupTopic, GroupTopicAttestation, GroupTopicRequest, LiveLocation,
    Locality, Location, Ping, Profile, Reaction, Receipt, RestrictedChannelInfo, SendEnvelope,
    ServerFrame, Text, Typing, client_frame, content, receipt, server_frame,
};
use js_sys::{Array, Uint8Array};
use prost::Message;
use wasm_bindgen::prelude::*;

use crate::{
    attachment::{Opener, Sealer},
    client::{Client, Event, RejoinProof},
    mls::{Conversation, Device, IDENTITY_LEN, JoinPackage, PendingDevice, Received},
};

fn js_err(e: crate::Error) -> JsError {
    JsError::new(&e.to_string())
}

#[wasm_bindgen]
pub fn core_version() -> String {
    env!("CARGO_PKG_VERSION").to_owned()
}

/// Two in-memory devices create a conversation and exchange a message.
/// Proves MLS works in this browser (Phase 0 spike a).
#[wasm_bindgen]
pub fn self_test() -> Result<bool, JsError> {
    let alice = Device::new(b"alice").map_err(js_err)?;
    let bob = Device::new(b"bob").map_err(js_err)?;
    let mut a = Conversation::create(&alice).map_err(js_err)?;
    let bob_package = bob.key_package().map_err(js_err)?;
    let change = a
        .add_members(&alice, &[JoinPackage::of(&bob, &bob_package)])
        .map_err(js_err)?;
    let mut b = Conversation::join(&bob, &change.welcome).map_err(js_err)?;
    let ct = a.encrypt(&alice, b"ping").map_err(js_err)?;
    Ok(matches!(
        b.receive(&bob, &ct).map_err(js_err)?,
        Received::Application { data, .. } if data == b"ping"
    ))
}

/// Builds an N-member group so JavaScript can time membership commits
/// (NFR-PERF-5: < 200 ms for 50 members on a mid-range phone).
#[wasm_bindgen]
pub struct GroupBench {
    creator: Device,
    conv: Conversation,
}

#[wasm_bindgen]
impl GroupBench {
    #[wasm_bindgen(constructor)]
    pub fn new(members: u32) -> Result<GroupBench, JsError> {
        let creator = Device::new(b"creator").map_err(js_err)?;
        let others = (1..members.max(1))
            .map(|i| Device::new(format!("m{i}").as_bytes()))
            .collect::<crate::Result<Vec<_>>>()
            .map_err(js_err)?;
        let kps = others
            .iter()
            .map(Device::key_package)
            .collect::<crate::Result<Vec<_>>>()
            .map_err(js_err)?;
        let refs: Vec<&[u8]> = kps.iter().map(Vec::as_slice).collect();
        let mut conv = Conversation::create(&creator).map_err(js_err)?;
        if !refs.is_empty() {
            let joins = others
                .iter()
                .zip(&kps)
                .map(|(device, package)| JoinPackage::of(device, package))
                .collect::<Vec<_>>();
            conv.add_members(&creator, &joins).map_err(js_err)?;
        }
        Ok(GroupBench { creator, conv })
    }

    #[wasm_bindgen(js_name = memberCount)]
    pub fn member_count(&self) -> u32 {
        self.conv.member_count() as u32
    }

    /// Creates and applies one self-update commit; returns its size in bytes.
    #[wasm_bindgen(js_name = commitUpdate)]
    pub fn commit_update(&mut self) -> Result<u32, JsError> {
        Ok(self.conv.self_update(&self.creator).map_err(js_err)?.len() as u32)
    }
}

// ---- Client state -------------------------------------------------------

fn bytes_array(items: impl IntoIterator<Item = Vec<u8>>) -> Array {
    items
        .into_iter()
        .map(|b| Uint8Array::from(b.as_slice()))
        .collect()
}

fn array_bytes(array: &Array) -> Vec<Vec<u8>> {
    array.iter().map(|v| Uint8Array::new(&v).to_vec()).collect()
}

/// Pairs `identities` with `key_packages` (audit H1: the caller states which
/// account and device each package must belong to).
fn join_packages<'a>(
    identities: &'a [Vec<u8>],
    key_packages: &'a [Vec<u8>],
) -> Result<Vec<JoinPackage<'a>>, JsError> {
    if identities.len() != key_packages.len() {
        return Err(JsError::new(
            "identities and key packages must have the same length",
        ));
    }
    for identity in identities {
        if identity.len() != IDENTITY_LEN {
            return Err(JsError::new(
                "an identity is 16 bytes of account id then 16 bytes of device id",
            ));
        }
    }
    Ok(identities
        .iter()
        .zip(key_packages)
        .map(|(identity, key_package)| JoinPackage {
            identity,
            key_package,
        })
        .collect())
}

/// A signing key awaiting registration: send `publicKey` to the server,
/// then turn it into a client with the identity the server assigns.
#[wasm_bindgen]
pub struct PendingClient {
    inner: Option<PendingDevice>,
}

#[wasm_bindgen]
impl PendingClient {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Result<PendingClient, JsError> {
        Ok(Self {
            inner: Some(PendingDevice::generate().map_err(js_err)?),
        })
    }

    #[wasm_bindgen(js_name = publicKey)]
    pub fn public_key(&self) -> Result<Vec<u8>, JsError> {
        Ok(self.pending()?.public_key().to_vec())
    }

    /// Consumes the pending key. `identity` is account id ‖ device id.
    #[wasm_bindgen(js_name = intoClient)]
    pub fn into_client(&mut self, identity: &[u8]) -> Result<CoreClient, JsError> {
        let pending = self
            .inner
            .take()
            .ok_or_else(|| JsError::new("pending key already used"))?;
        Ok(CoreClient {
            inner: Client::new(pending.into_device(identity).map_err(js_err)?),
            last_sent_content_hash: None,
        })
    }

    fn pending(&self) -> Result<&PendingDevice, JsError> {
        self.inner
            .as_ref()
            .ok_or_else(|| JsError::new("pending key already used"))
    }
}

#[wasm_bindgen(getter_with_clone)]
pub struct StartedView {
    #[wasm_bindgen(js_name = conversationId)]
    pub conversation_id: Vec<u8>,
    /// Encoded welcome `Envelope` for the invited devices.
    pub welcome: Vec<u8>,
}

/// A staged commit without new members.
#[wasm_bindgen(getter_with_clone)]
pub struct StagedView {
    /// Encoded handshake `Envelope` for every current member.
    pub commit: Vec<u8>,
    #[wasm_bindgen(js_name = commitHash)]
    pub commit_hash: Vec<u8>,
}

impl From<crate::client::Staged> for StagedView {
    fn from(staged: crate::client::Staged) -> Self {
        Self {
            commit: staged.commit.encode_to_vec(),
            commit_hash: staged.commit_hash,
        }
    }
}

#[wasm_bindgen(getter_with_clone)]
pub struct AddedView {
    /// Encoded handshake `Envelope` for the existing members.
    pub commit: Vec<u8>,
    /// Encoded welcome `Envelope` for the new devices.
    pub welcome: Vec<u8>,
    /// SHA-256 of the commit ciphertext (compare with `/v1/groups/epoch`).
    #[wasm_bindgen(js_name = commitHash)]
    pub commit_hash: Vec<u8>,
}

/// A received envelope, flattened for JavaScript. `kind` is one of
/// `message`, `joined`, `epoch`, `proposal`, `groupTopic`,
/// `groupTopicRequest`, `groupTopicAttestation`, `restrictedChannelInfo`, `ignored`.
#[wasm_bindgen]
pub struct EventView {
    /// Authenticated MLS classification, set on Joined only.
    #[wasm_bindgen(js_name = restrictedChannel)]
    pub restricted_channel: bool,
    #[wasm_bindgen(getter_with_clone)]
    pub kind: String,
    #[wasm_bindgen(getter_with_clone, js_name = conversationId)]
    pub conversation_id: Vec<u8>,
    #[wasm_bindgen(getter_with_clone)]
    pub sender: Vec<u8>,
    #[wasm_bindgen(js_name = sentAtMs)]
    pub sent_at_ms: f64,
    #[wasm_bindgen(getter_with_clone)]
    pub text: Option<String>,
    #[wasm_bindgen(getter_with_clone)]
    pub reaction: Option<Vec<u8>>,
    /// Topic content is authenticated by MLS, but is not yet accepted as state.
    #[wasm_bindgen(getter_with_clone, js_name = groupTopicText)]
    pub group_topic_text: Option<String>,
    #[wasm_bindgen(js_name = groupTopicClock)]
    pub group_topic_clock: Option<f64>,
    #[wasm_bindgen(getter_with_clone, js_name = groupTopicRecoveryId)]
    pub group_topic_recovery_id: Option<Vec<u8>>,
    #[wasm_bindgen(getter_with_clone, js_name = groupTopicRecoveryTarget)]
    pub group_topic_recovery_target: Option<Vec<u8>>,
    /// Claimed original ordering identity. `sender` is the authenticated attester.
    #[wasm_bindgen(getter_with_clone, js_name = groupTopicOriginalAuthor)]
    pub group_topic_original_author: Option<Vec<u8>>,
    /// Unaccepted encrypted association. The worker must independently authorize it.
    #[wasm_bindgen(getter_with_clone, js_name = restrictedChannelParentId)]
    pub restricted_channel_parent_id: Option<Vec<u8>>,
    #[wasm_bindgen(getter_with_clone, js_name = restrictedChannelName)]
    pub restricted_channel_name: Option<String>,
    #[wasm_bindgen(js_name = restrictedChannelNameRevision)]
    pub restricted_channel_name_revision: Option<u32>,
    #[wasm_bindgen(getter_with_clone, js_name = deletionTarget)]
    pub deletion_target: Option<Vec<u8>>,
    #[wasm_bindgen(getter_with_clone, js_name = deletionTargetHash)]
    pub deletion_target_hash: Option<Vec<u8>>,
    #[wasm_bindgen(getter_with_clone, js_name = deletionTargetAuthor)]
    pub deletion_target_author: Option<Vec<u8>>,
    /// Original message id, only for valid user-visible reply references.
    #[wasm_bindgen(getter_with_clone, js_name = replyTo)]
    pub reply_to: Option<Vec<u8>>,
    #[wasm_bindgen(getter_with_clone, js_name = replyToHash)]
    pub reply_to_hash: Option<Vec<u8>>,
    #[wasm_bindgen(getter_with_clone, js_name = contentHash)]
    pub content_hash: Option<Vec<u8>>,
    #[wasm_bindgen(js_name = typingActive)]
    pub typing_active: Option<bool>,
    #[wasm_bindgen(js_name = typingExpiresAtMs)]
    pub typing_expires_at_ms: Option<f64>,
    #[wasm_bindgen(getter_with_clone, js_name = typingActivity)]
    pub typing_activity: Option<String>,
    #[wasm_bindgen(getter_with_clone, js_name = typingTool)]
    pub typing_tool: Option<String>,
    #[wasm_bindgen(getter_with_clone, js_name = displayName)]
    pub display_name: Option<String>,
    /// This encrypted profile asks the peer to return its current profile.
    #[wasm_bindgen(js_name = profileRefresh)]
    pub profile_refresh: bool,
    #[wasm_bindgen(getter_with_clone)]
    pub locality: Option<LocalityView>,
    /// A `Profile`'s photo (JPEG), if the sender has one.
    #[wasm_bindgen(getter_with_clone)]
    pub avatar: Option<Vec<u8>>,
    #[wasm_bindgen(getter_with_clone, js_name = groupName)]
    pub group_name: Option<String>,
    /// Admin account ids from a `GroupInfo`, 16 bytes each, concatenated.
    #[wasm_bindgen(getter_with_clone, js_name = groupAdmins)]
    pub group_admins: Vec<u8>,
    /// The account named in an explicit admin grant, if present.
    #[wasm_bindgen(getter_with_clone, js_name = groupGrantedAdmin)]
    pub group_granted_admin: Option<Vec<u8>>,
    /// `DeviceSync` state from one of the account's own devices.
    #[wasm_bindgen(getter_with_clone, js_name = deviceSync)]
    pub device_sync: Option<Vec<u8>>,
    /// Receipts: 0 delivered, 1 read.
    #[wasm_bindgen(js_name = receiptKind)]
    pub receipt_kind: Option<u8>,
    /// Receipted message ids, 16 bytes each, concatenated.
    #[wasm_bindgen(getter_with_clone, js_name = receiptIds)]
    pub receipt_ids: Vec<u8>,
    #[wasm_bindgen(getter_with_clone)]
    pub attachment: Option<AttachmentView>,
    #[wasm_bindgen(getter_with_clone)]
    pub location: Option<LocationView>,
    #[wasm_bindgen(getter_with_clone)]
    pub live: Option<LiveLocationView>,
    #[wasm_bindgen(getter_with_clone)]
    pub call: Option<CallView>,
}

/// Coarse locality only. An empty city is a revocation (ADR-0041).
#[wasm_bindgen]
#[derive(Clone)]
pub struct LocalityView {
    #[wasm_bindgen(getter_with_clone)]
    pub city: String,
    #[wasm_bindgen(getter_with_clone)]
    pub region: String,
    #[wasm_bindgen(getter_with_clone)]
    pub country: String,
    #[wasm_bindgen(js_name = expiresAtMs)]
    pub expires_at_ms: f64,
}

/// A `Call` signalling message (ADR-0028). `kind`: 0 offer, 1 answer,
/// 2 candidate, 3 hang up, 4 decline, 5 busy.
#[wasm_bindgen]
#[derive(Clone)]
pub struct CallView {
    #[wasm_bindgen(getter_with_clone, js_name = callId)]
    pub call_id: Vec<u8>,
    pub kind: i32,
    #[wasm_bindgen(getter_with_clone)]
    pub sdp: String,
    #[wasm_bindgen(getter_with_clone)]
    pub candidate: String,
    pub video: bool,
    #[wasm_bindgen(getter_with_clone, js_name = toDevice)]
    pub to_device: Vec<u8>,
    pub group: bool,
}

impl From<Location> for LocationView {
    fn from(l: Location) -> Self {
        Self {
            latitude: l.latitude,
            longitude: l.longitude,
            accuracy_m: l.accuracy_m,
            label: l.label,
        }
    }
}

/// A `LiveLocation` body; until-stopped sessions renew their 8-hour lease.
#[wasm_bindgen]
#[derive(Clone)]
pub struct LiveLocationView {
    #[wasm_bindgen(getter_with_clone, js_name = sessionId)]
    pub session_id: Vec<u8>,
    #[wasm_bindgen(js_name = expiresAtMs)]
    pub expires_at_ms: f64,
    #[wasm_bindgen(getter_with_clone)]
    pub location: Option<LocationView>,
    pub stopped: bool,
    #[wasm_bindgen(js_name = untilStopped)]
    pub until_stopped: bool,
}

/// A `Location` message body.
#[wasm_bindgen]
#[derive(Clone)]
pub struct LocationView {
    pub latitude: f64,
    pub longitude: f64,
    #[wasm_bindgen(js_name = accuracyM)]
    pub accuracy_m: f32,
    #[wasm_bindgen(getter_with_clone)]
    pub label: String,
}

fn valid_restricted_channel_info(channel_id: &[u8], parent_id: &[u8], name: &str) -> bool {
    channel_id.len() == 16 && parent_id.len() == 16 && channel_id != parent_id && name.len() <= 512
}

impl EventView {
    fn new(kind: &str, conversation_id: Vec<u8>) -> Self {
        Self {
            restricted_channel: false,
            kind: kind.to_owned(),
            conversation_id,
            sender: Vec::new(),
            sent_at_ms: 0.0,
            text: None,
            reaction: None,
            group_topic_text: None,
            group_topic_clock: None,
            group_topic_recovery_id: None,
            group_topic_recovery_target: None,
            group_topic_original_author: None,
            restricted_channel_parent_id: None,
            restricted_channel_name: None,
            restricted_channel_name_revision: None,
            deletion_target: None,
            deletion_target_hash: None,
            deletion_target_author: None,
            reply_to: None,
            reply_to_hash: None,
            content_hash: None,
            typing_active: None,
            typing_expires_at_ms: None,
            typing_activity: None,
            typing_tool: None,
            display_name: None,
            profile_refresh: false,
            locality: None,
            avatar: None,
            group_name: None,
            group_admins: Vec::new(),
            group_granted_admin: None,
            device_sync: None,
            receipt_kind: None,
            receipt_ids: Vec::new(),
            attachment: None,
            location: None,
            live: None,
            call: None,
        }
    }
}

/// An `Attachment` message body (ADR-0024).
#[wasm_bindgen]
#[derive(Clone)]
pub struct AttachmentView {
    #[wasm_bindgen(getter_with_clone, js_name = blobId)]
    pub blob_id: Vec<u8>,
    #[wasm_bindgen(getter_with_clone)]
    pub key: Vec<u8>,
    #[wasm_bindgen(getter_with_clone)]
    pub digest: Vec<u8>,
    pub size: f64,
    #[wasm_bindgen(getter_with_clone)]
    pub mime: String,
    #[wasm_bindgen(getter_with_clone)]
    pub name: String,
    pub width: u32,
    pub height: u32,
    #[wasm_bindgen(getter_with_clone)]
    pub thumbnail: Vec<u8>,
    #[wasm_bindgen(getter_with_clone)]
    pub caption: String,
    #[wasm_bindgen(js_name = durationMs)]
    pub duration_ms: u32,
    #[wasm_bindgen(js_name = voiceNote)]
    pub voice_note: bool,
}

#[wasm_bindgen]
impl AttachmentView {
    #[wasm_bindgen(constructor)]
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        blob_id: Vec<u8>,
        key: Vec<u8>,
        digest: Vec<u8>,
        size: f64,
        mime: String,
        name: String,
        width: u32,
        height: u32,
        thumbnail: Vec<u8>,
        caption: String,
        duration_ms: u32,
        voice_note: bool,
    ) -> AttachmentView {
        AttachmentView {
            blob_id,
            key,
            digest,
            size,
            mime,
            name,
            width,
            height,
            thumbnail,
            caption,
            duration_ms,
            voice_note,
        }
    }
}

impl From<Attachment> for AttachmentView {
    fn from(a: Attachment) -> Self {
        Self {
            blob_id: a.blob_id,
            key: a.key,
            digest: a.digest,
            size: a.size as f64,
            mime: a.mime,
            name: a.name,
            width: a.width,
            height: a.height,
            thumbnail: a.thumbnail,
            caption: a.caption,
            duration_ms: a.duration_ms,
            voice_note: a.voice_note,
        }
    }
}

impl From<AttachmentView> for Attachment {
    fn from(a: AttachmentView) -> Self {
        Self {
            blob_id: a.blob_id,
            key: a.key,
            digest: a.digest,
            size: a.size as u64,
            mime: a.mime,
            name: a.name,
            width: a.width,
            height: a.height,
            thumbnail: a.thumbnail,
            caption: a.caption,
            duration_ms: a.duration_ms,
            voice_note: a.voice_note,
        }
    }
}

/// One call's SFrame keys and frame counter (ADR-0030). Keys are installed
/// by `CoreClient.installCallKeys`; frames never leave the core worker
/// unencrypted for long.
#[wasm_bindgen]
#[derive(Default)]
pub struct CallMedia {
    keys: crate::call::CallKeys,
}

#[wasm_bindgen]
impl CallMedia {
    #[wasm_bindgen(constructor)]
    pub fn new() -> CallMedia {
        Self::default()
    }

    /// `clear`: leading bytes left readable (and authenticated) for the packetizer.
    pub fn encrypt(&mut self, frame: &[u8], clear: usize) -> Result<Vec<u8>, JsError> {
        self.keys.encrypt(frame, clear).map_err(js_err)
    }

    pub fn decrypt(&self, frame: &[u8], clear: usize) -> Result<Vec<u8>, JsError> {
        self.keys.decrypt(frame, clear).map_err(js_err)
    }
}

/// Encrypts a file piece by piece for upload (ADR-0024).
#[wasm_bindgen]
pub struct AttachmentSealer {
    inner: Option<Sealer>,
}

/// What `AttachmentSealer.finish` returns.
#[wasm_bindgen]
pub struct SealedView {
    /// The last ciphertext bytes.
    #[wasm_bindgen(getter_with_clone)]
    pub tail: Vec<u8>,
    pub size: f64,
    #[wasm_bindgen(getter_with_clone)]
    pub digest: Vec<u8>,
}

#[wasm_bindgen]
impl AttachmentSealer {
    /// `key`: 32 random bytes.
    #[wasm_bindgen(constructor)]
    pub fn new(key: &[u8]) -> Result<AttachmentSealer, JsError> {
        Ok(Self {
            inner: Some(Sealer::new(key).map_err(js_err)?),
        })
    }

    pub fn push(&mut self, data: &[u8]) -> Result<Vec<u8>, JsError> {
        let sealer = self.inner.as_mut().ok_or(JsError::new("sealer finished"))?;
        sealer.push(data).map_err(js_err)
    }

    pub fn finish(&mut self) -> Result<SealedView, JsError> {
        let sealer = self.inner.take().ok_or(JsError::new("sealer finished"))?;
        let sealed = sealer.finish().map_err(js_err)?;
        Ok(SealedView {
            tail: sealed.tail,
            size: sealed.size as f64,
            digest: sealed.digest,
        })
    }
}

/// Decrypts and checks a downloaded file piece by piece (ADR-0024).
#[wasm_bindgen]
pub struct AttachmentOpener {
    inner: Option<Opener>,
}

#[wasm_bindgen]
impl AttachmentOpener {
    #[wasm_bindgen(constructor)]
    pub fn new(key: &[u8], size: f64, digest: &[u8]) -> Result<AttachmentOpener, JsError> {
        Ok(Self {
            inner: Some(Opener::new(key, size as u64, digest).map_err(js_err)?),
        })
    }

    pub fn push(&mut self, data: &[u8]) -> Result<Vec<u8>, JsError> {
        let opener = self.inner.as_mut().ok_or(JsError::new("opener finished"))?;
        opener.push(data).map_err(js_err)
    }

    /// The last plaintext bytes; throws unless the whole file checks out.
    pub fn finish(&mut self) -> Result<Vec<u8>, JsError> {
        let opener = self.inner.take().ok_or(JsError::new("opener finished"))?;
        opener.finish().map_err(js_err)
    }
}

/// Ciphertext size of a file of `len` bytes, padding included.
#[wasm_bindgen(js_name = sealedLength)]
pub fn sealed_length(len: f64) -> f64 {
    crate::attachment::sealed_len(len as u64) as f64
}

#[wasm_bindgen]
pub struct CoreClient {
    inner: Client,
    last_sent_content_hash: Option<Vec<u8>>,
}

#[wasm_bindgen]
impl CoreClient {
    pub fn restore(snapshot: &[u8]) -> Result<CoreClient, JsError> {
        Ok(Self {
            inner: Client::restore(snapshot).map_err(js_err)?,
            last_sent_content_hash: None,
        })
    }

    /// Contains private keys: encrypt before storing.
    pub fn snapshot(&self) -> Result<Vec<u8>, JsError> {
        self.inner.snapshot().map_err(js_err)
    }

    /// Read immediately after a successful serialized visible-message send.
    #[wasm_bindgen(getter, js_name = lastSentContentHash)]
    pub fn last_sent_content_hash(&self) -> Option<Vec<u8>> {
        self.last_sent_content_hash.clone()
    }

    pub fn identity(&self) -> Vec<u8> {
        self.inner.identity().to_vec()
    }

    #[wasm_bindgen(js_name = keyPackages)]
    pub fn key_packages(&self, count: u32) -> Result<Array, JsError> {
        Ok(bytes_array(
            self.inner.key_packages(count as usize).map_err(js_err)?,
        ))
    }

    /// The identity a key package claims, so the worker can check it against
    /// the device it asked the directory for before staging an add (H1).
    #[wasm_bindgen(js_name = keyPackageIdentity)]
    pub fn key_package_identity(&self, key_package: &[u8]) -> Result<Vec<u8>, JsError> {
        self.inner.key_package_identity(key_package).map_err(js_err)
    }

    #[wasm_bindgen(js_name = publicSigningKey)]
    pub fn public_signing_key(&self) -> Vec<u8> {
        self.inner.public_signing_key().to_vec()
    }

    #[wasm_bindgen(js_name = keyPackageSigningKey)]
    pub fn key_package_signing_key(&self, key_package: &[u8]) -> Result<Vec<u8>, JsError> {
        self.inner
            .key_package_signing_key(key_package)
            .map_err(js_err)
    }

    #[wasm_bindgen(js_name = isRejoinSource)]
    pub fn is_rejoin_source(&self, group: &[u8]) -> bool {
        self.inner.is_rejoin_source(group)
    }

    /// Only for a worker that verified this exact invitation and obtained
    /// the returning user's approval. The calling client is not changed.
    /// `verifier_binding` is the 32-byte identity then the 32-byte signing-key digest.
    #[wasm_bindgen(js_name = stageVerifiedRejoin)]
    pub fn stage_verified_rejoin(
        &self,
        group: &[u8],
        message_id: &[u8],
        welcome: &[u8],
        epoch: u64,
        package_hash: &[u8],
        verifier_binding: &[u8],
    ) -> Result<CoreClient, JsError> {
        let (verifier, verifier_key_hash) = verifier_binding
            .split_at_checked(32)
            .ok_or_else(|| JsError::new("invalid rejoin proof field"))?;
        let to_proof_field = |slice: &[u8]| -> Result<[u8; 32], JsError> {
            slice
                .try_into()
                .map_err(|_| JsError::new("invalid rejoin proof field"))
        };
        let proof = RejoinProof {
            epoch,
            package_hash: to_proof_field(package_hash)?,
            verifier: to_proof_field(verifier)?,
            verifier_key_hash: to_proof_field(verifier_key_hash)?,
        };
        let env = Envelope::decode(welcome).map_err(|e| JsError::new(&e.to_string()))?;
        Ok(Self {
            inner: self
                .inner
                .stage_verified_rejoin(group, message_id, &env, &proof)
                .map_err(js_err)?,
            last_sent_content_hash: None,
        })
    }

    /// Install the copy that the worker has already committed to its storage.
    /// Preserve the JavaScript client's identity for unrelated async work.
    #[wasm_bindgen(js_name = installVerifiedRejoin)]
    pub fn install_verified_rejoin(&mut self, staged: CoreClient) {
        self.inner = staged.inner;
        self.last_sent_content_hash = None;
    }

    #[wasm_bindgen(js_name = isDepartureEnvelope)]
    pub fn is_departure_envelope(&self, group: &[u8], envelope: &[u8]) -> bool {
        Envelope::decode(envelope).is_ok_and(|env| {
            env.version == chat_proto::PROTOCOL_VERSION
                && env.conversation_id == group
                && env.content_type == i32::from(ContentType::Proposal)
        })
    }

    #[wasm_bindgen(js_name = isPreRejoinDelivery)]
    pub fn is_pre_rejoin_delivery(&self, group: &[u8], envelope: &[u8], epoch: u64) -> bool {
        Envelope::decode(envelope)
            .is_ok_and(|env| self.inner.is_pre_rejoin_delivery(group, &env, epoch))
    }

    #[wasm_bindgen(js_name = membershipEpoch)]
    pub fn membership_epoch(&self, group: &[u8]) -> Result<u64, JsError> {
        self.inner.epoch(group).map_err(js_err)
    }

    #[wasm_bindgen(js_name = conversationIds)]
    pub fn conversation_ids(&self) -> Array {
        bytes_array(self.inner.conversation_ids())
    }

    /// Installs a call's SFrame keys for the current epoch (ADR-0030).
    #[wasm_bindgen(js_name = installCallKeys)]
    pub fn install_call_keys(
        &self,
        conversation_id: &[u8],
        call_id: &[u8],
        media: &mut CallMedia,
    ) -> Result<(), JsError> {
        self.inner
            .install_call_keys(conversation_id, call_id, &mut media.keys)
            .map_err(js_err)
    }

    pub fn members(&self, conversation_id: &[u8]) -> Result<Array, JsError> {
        Ok(bytes_array(
            self.inner.members(conversation_id).map_err(js_err)?,
        ))
    }

    /// Stages adding devices; see `Client::add_members`. Returns encoded
    /// commit and welcome envelopes.
    /// `[identity, signatureKey]` pairs, in leaf order (ADR-0020).
    #[wasm_bindgen(js_name = memberKeys)]
    pub fn member_keys(&self, conversation_id: &[u8]) -> Result<Array, JsError> {
        Ok(self
            .inner
            .member_keys(conversation_id)
            .map_err(js_err)?
            .into_iter()
            .map(|(identity, key)| bytes_array([identity, key]))
            .collect())
    }

    /// `identities`: one 32-byte `account ‖ device` id per key package, in
    /// the same order. A package whose identity differs is refused.
    #[wasm_bindgen(js_name = addMembers)]
    pub fn add_members(
        &mut self,
        conversation_id: &[u8],
        identities: &Array,
        key_packages: &Array,
        commit_id: Vec<u8>,
        welcome_id: Vec<u8>,
    ) -> Result<AddedView, JsError> {
        let identities = array_bytes(identities);
        let kps = array_bytes(key_packages);
        let joins = join_packages(&identities, &kps)?;
        let added = self
            .inner
            .add_members(conversation_id, &joins, commit_id, welcome_id)
            .map_err(js_err)?;
        Ok(AddedView {
            commit_hash: added.commit_hash,
            commit: added.commit.encode_to_vec(),
            welcome: added.welcome.encode_to_vec(),
        })
    }

    #[wasm_bindgen(js_name = confirmCommit)]
    pub fn confirm_commit(&mut self, conversation_id: &[u8]) -> Result<(), JsError> {
        self.inner.confirm_commit(conversation_id).map_err(js_err)
    }

    #[wasm_bindgen(js_name = discardCommit)]
    pub fn discard_commit(&mut self, conversation_id: &[u8]) -> Result<(), JsError> {
        self.inner.discard_commit(conversation_id).map_err(js_err)
    }

    #[wasm_bindgen(js_name = sendGroupInfo)]
    /// `admins`: account ids (16 bytes each) in priority order.
    pub fn send_group_info(
        &mut self,
        conversation_id: &[u8],
        name: String,
        admins: &Array,
        sent_at_ms: f64,
        message_id: Vec<u8>,
        granted_admin: Option<Vec<u8>>,
    ) -> Result<Vec<u8>, JsError> {
        let admins = array_bytes(admins);
        self.send(
            conversation_id,
            sent_at_ms,
            content::Body::GroupInfo(GroupInfo {
                name,
                admins,
                granted_admin: granted_admin.unwrap_or_default(),
            }),
            message_id,
        )
    }

    /// Stages removing all devices of the given account ids.
    #[wasm_bindgen(js_name = removeMembers)]
    pub fn remove_members(
        &mut self,
        conversation_id: &[u8],
        accounts: &Array,
        commit_id: Vec<u8>,
    ) -> Result<StagedView, JsError> {
        let accounts = array_bytes(accounts);
        let refs: Vec<&[u8]> = accounts.iter().map(Vec::as_slice).collect();
        let staged = self
            .inner
            .remove_members(conversation_id, &refs, commit_id)
            .map_err(js_err)?;
        Ok(StagedView::from(staged))
    }

    /// Stages a commit of received proposals (members leaving).
    #[wasm_bindgen(js_name = commitProposals)]
    pub fn commit_proposals(
        &mut self,
        conversation_id: &[u8],
        commit_id: Vec<u8>,
    ) -> Result<StagedView, JsError> {
        let staged = self
            .inner
            .commit_proposals(conversation_id, commit_id)
            .map_err(js_err)?;
        Ok(StagedView::from(staged))
    }

    /// Returns the encoded `Envelope` of a proposal removing this device.
    pub fn leave(
        &mut self,
        conversation_id: &[u8],
        message_id: Vec<u8>,
    ) -> Result<Vec<u8>, JsError> {
        Ok(self
            .inner
            .leave(conversation_id, message_id)
            .map_err(js_err)?
            .encode_to_vec())
    }

    #[wasm_bindgen(js_name = isActive)]
    pub fn is_active(&self, conversation_id: &[u8]) -> Result<bool, JsError> {
        self.inner.is_active(conversation_id).map_err(js_err)
    }

    #[wasm_bindgen(js_name = hasPendingProposals)]
    pub fn has_pending_proposals(&self, conversation_id: &[u8]) -> Result<bool, JsError> {
        self.inner
            .has_pending_proposals(conversation_id)
            .map_err(js_err)
    }

    /// `identities`: one 32-byte `account ‖ device` id per key package, in
    /// the same order (audit H1).
    #[wasm_bindgen(js_name = startConversation)]
    pub fn start_conversation(
        &mut self,
        identities: &Array,
        key_packages: &Array,
        message_id: Vec<u8>,
    ) -> Result<StartedView, JsError> {
        let identities = array_bytes(identities);
        let kps = array_bytes(key_packages);
        let joins = join_packages(&identities, &kps)?;
        let started = self
            .inner
            .start_conversation(&joins, message_id)
            .map_err(js_err)?;
        Ok(StartedView {
            conversation_id: started.conversation_id,
            welcome: started.welcome.encode_to_vec(),
        })
    }

    /// Creates a new group with an authenticated private restricted-channel marker.
    #[wasm_bindgen(js_name = startRestrictedConversation)]
    pub fn start_restricted_conversation(
        &mut self,
        identities: &Array,
        key_packages: &Array,
        welcome_id: Vec<u8>,
    ) -> Result<StartedView, JsError> {
        let identities = array_bytes(identities);
        let kps = array_bytes(key_packages);
        let joins = join_packages(&identities, &kps)?;
        let started = self
            .inner
            .start_restricted_conversation(&joins, welcome_id)
            .map_err(js_err)?;
        Ok(StartedView {
            conversation_id: started.conversation_id,
            welcome: started.welcome.encode_to_vec(),
        })
    }

    /// Returns the encoded `Envelope`. The optional reply id must have 16 bytes.
    #[wasm_bindgen(js_name = sendText)]
    pub fn send_text(
        &mut self,
        conversation_id: &[u8],
        body: String,
        sent_at_ms: f64,
        message_id: Vec<u8>,
        reply_to: Option<Vec<u8>>,
        reply_to_hash: Option<Vec<u8>>,
    ) -> Result<Vec<u8>, JsError> {
        self.send_with_reply(
            conversation_id,
            sent_at_ms,
            content::Body::Text(Text { body }),
            message_id,
            reply_to,
            reply_to_hash,
        )
    }

    /// Returns the encoded `Envelope`.
    #[wasm_bindgen(js_name = sendAttachment)]
    pub fn send_attachment(
        &mut self,
        conversation_id: &[u8],
        attachment: &AttachmentView,
        sent_at_ms: f64,
        message_id: Vec<u8>,
        reply_to: Option<Vec<u8>>,
        reply_to_hash: Option<Vec<u8>>,
    ) -> Result<Vec<u8>, JsError> {
        self.send_with_reply(
            conversation_id,
            sent_at_ms,
            content::Body::Attachment(attachment.clone().into()),
            message_id,
            reply_to,
            reply_to_hash,
        )
    }

    /// Returns the encoded `Envelope`.
    #[wasm_bindgen(js_name = sendLocation)]
    #[allow(clippy::too_many_arguments)]
    pub fn send_location(
        &mut self,
        conversation_id: &[u8],
        latitude: f64,
        longitude: f64,
        accuracy_m: f32,
        label: String,
        sent_at_ms: f64,
        message_id: Vec<u8>,
        reply_to: Option<Vec<u8>>,
        reply_to_hash: Option<Vec<u8>>,
    ) -> Result<Vec<u8>, JsError> {
        self.send_with_reply(
            conversation_id,
            sent_at_ms,
            content::Body::Location(Location {
                latitude,
                longitude,
                accuracy_m,
                label,
            }),
            message_id,
            reply_to,
            reply_to_hash,
        )
    }

    /// A live-location start or update (`point` true) or stop. Until-stopped
    /// sessions renew their 8-hour lease. Returns the encoded `Envelope`.
    #[wasm_bindgen(js_name = sendLiveLocation)]
    #[allow(clippy::too_many_arguments)]
    pub fn send_live_location(
        &mut self,
        conversation_id: &[u8],
        session_id: Vec<u8>,
        expires_at_ms: f64,
        until_stopped: bool,
        point: bool,
        latitude: f64,
        longitude: f64,
        accuracy_m: f32,
        sent_at_ms: f64,
        message_id: Vec<u8>,
    ) -> Result<Vec<u8>, JsError> {
        let location = point.then(|| Location {
            latitude,
            longitude,
            accuracy_m,
            label: String::new(),
        });
        self.send(
            conversation_id,
            sent_at_ms,
            content::Body::LiveLocation(LiveLocation {
                session_id,
                expires_at_ms: expires_at_ms as u64,
                stopped: location.is_none(),
                until_stopped,
                location,
            }),
            message_id,
        )
    }

    /// Encodes an encrypted topic update. The worker must not enable sending until
    /// state persistence, recovery, and compatibility are implemented and reviewed.
    #[wasm_bindgen(js_name = sendGroupTopic)]
    pub fn send_group_topic(
        &mut self,
        conversation_id: &[u8],
        text: String,
        clock: f64,
        sent_at_ms: f64,
        message_id: Vec<u8>,
    ) -> Result<Vec<u8>, JsError> {
        let clock = exact_timestamp(clock).ok_or_else(|| JsError::new("invalid topic clock"))?;
        if conversation_id.len() != 16
            || message_id.len() != 16
            || text.len() > 512
            || exact_timestamp(sent_at_ms).is_none()
        {
            return Err(JsError::new("invalid group topic"));
        }
        self.send(
            conversation_id,
            sent_at_ms,
            content::Body::GroupTopic(GroupTopic { text, clock }),
            message_id,
        )
    }

    /// Encrypts a structurally valid recovery request. The worker must bound
    /// attempts and validate the selected responder against current membership.
    #[wasm_bindgen(js_name = sendGroupTopicRequest)]
    pub fn send_group_topic_request(
        &mut self,
        conversation_id: &[u8],
        request_id: Vec<u8>,
        responder_device: Vec<u8>,
        sent_at_ms: f64,
        message_id: Vec<u8>,
    ) -> Result<Vec<u8>, JsError> {
        let request = GroupTopicRequest {
            request_id,
            responder_device,
        };
        if !crate::group_topic::valid_request(&request)
            || conversation_id.len() != 16
            || message_id.len() != 16
            || exact_timestamp(sent_at_ms).is_none()
        {
            return Err(JsError::new("invalid topic request"));
        }
        self.send(
            conversation_id,
            sent_at_ms,
            content::Body::GroupTopicRequest(request),
            message_id,
        )
    }

    /// Encrypts one current-state attestation. This does not prove the claimed
    /// original authorship. An absent state is invalid, not an explicit clear.
    #[wasm_bindgen(js_name = sendGroupTopicAttestation)]
    #[allow(clippy::too_many_arguments)]
    pub fn send_group_topic_attestation(
        &mut self,
        conversation_id: &[u8],
        request_id: Vec<u8>,
        recipient_device: Vec<u8>,
        text: String,
        clock: f64,
        original_author: &[u8],
        sent_at_ms: f64,
        message_id: Vec<u8>,
    ) -> Result<Vec<u8>, JsError> {
        let clock = exact_timestamp(clock).ok_or_else(|| JsError::new("invalid topic clock"))?;
        if original_author.len() != 32 {
            return Err(JsError::new("invalid topic ordering identity"));
        }
        let (account, device) = original_author.split_at(16);
        let attestation = GroupTopicAttestation {
            request_id,
            recipient_device,
            state: Some(chat_proto::v1::GroupTopicState {
                text,
                clock,
                original_author_account: account.to_vec(),
                original_author_device: device.to_vec(),
            }),
        };
        if !crate::group_topic::valid_attestation(&attestation)
            || conversation_id.len() != 16
            || message_id.len() != 16
            || exact_timestamp(sent_at_ms).is_none()
        {
            return Err(JsError::new("invalid topic attestation"));
        }
        self.send(
            conversation_id,
            sent_at_ms,
            content::Body::GroupTopicAttestation(attestation),
            message_id,
        )
    }

    /// Encrypts channel metadata only in the child MLS conversation. The worker
    /// must authorize the sender and verify parent/channel membership before use.
    #[wasm_bindgen(js_name = sendRestrictedChannelInfo)]
    pub fn send_restricted_channel_info(
        &mut self,
        channel_id: &[u8],
        parent_id: &[u8],
        name: String,
        name_revision: u32,
        sent_at_ms: f64,
        message_id: Vec<u8>,
    ) -> Result<Vec<u8>, JsError> {
        if !valid_restricted_channel_info(channel_id, parent_id, &name)
            || message_id.len() != 16
            || exact_timestamp(sent_at_ms).is_none()
        {
            return Err(JsError::new("invalid restricted channel info"));
        }
        self.send(
            channel_id,
            sent_at_ms,
            content::Body::RestrictedChannelInfo(RestrictedChannelInfo {
                parent_conversation_id: parent_id.to_vec(),
                name,
                name_revision,
            }),
            message_id,
        )
    }

    /// Durable reaction updates use the existing MLS envelope and sender authentication.
    #[wasm_bindgen(js_name = sendReaction)]
    #[allow(clippy::too_many_arguments)]
    pub fn send_reaction(
        &mut self,
        conversation_id: &[u8],
        target: Vec<u8>,
        target_hash: Vec<u8>,
        target_author: Vec<u8>,
        emoji: String,
        sent_at_ms: f64,
        message_id: Vec<u8>,
    ) -> Result<Vec<u8>, JsError> {
        if target.len() != 16
            || target_hash.len() != 32
            || target_author.len() != 16
            || exact_timestamp(sent_at_ms).is_none()
            || emoji.len() > 32
        {
            return Err(JsError::new("invalid reaction"));
        }
        self.send(
            conversation_id,
            sent_at_ms,
            content::Body::Reaction(Reaction {
                target,
                target_hash,
                target_author,
                emoji,
            }),
            message_id,
        )
    }

    /// Deletes only authenticated own-account content. Original verification and
    /// the inclusive 1-hour eligibility window remain the worker's responsibility.
    #[wasm_bindgen(js_name = sendDeletion)]
    #[allow(clippy::too_many_arguments)]
    pub fn send_deletion(
        &mut self,
        conversation_id: &[u8],
        target: Vec<u8>,
        target_hash: Vec<u8>,
        target_author: Vec<u8>,
        sent_at_ms: f64,
        message_id: Vec<u8>,
    ) -> Result<Vec<u8>, JsError> {
        self.last_sent_content_hash = None;
        let deletion = Deletion {
            target,
            target_hash,
            target_author,
        };
        if conversation_id.len() != 16
            || message_id.len() != 16
            || !exact_timestamp(sent_at_ms).is_some_and(|at| {
                crate::client::valid_deletion(self.inner.identity(), &deletion, at)
            })
        {
            return Err(JsError::new("invalid deletion"));
        }
        self.send(
            conversation_id,
            sent_at_ms,
            content::Body::Deletion(deletion),
            message_id,
        )
    }

    /// Ephemeral typing state. The worker must drop stale or superseded events.
    #[wasm_bindgen(js_name = sendTyping)]
    pub fn send_typing(
        &mut self,
        conversation_id: &[u8],
        active: bool,
        sent_at_ms: f64,
        expires_at_ms: f64,
        message_id: Vec<u8>,
    ) -> Result<Vec<u8>, JsError> {
        let sent =
            exact_timestamp(sent_at_ms).ok_or_else(|| JsError::new("invalid typing timestamp"))?;
        let expires =
            exact_timestamp(expires_at_ms).ok_or_else(|| JsError::new("invalid typing expiry"))?;
        if !valid_typing_times(sent, expires) {
            return Err(JsError::new(
                "typing lifetime must be 1..10000 milliseconds",
            ));
        }
        self.send(
            conversation_id,
            sent_at_ms,
            content::Body::Typing(Typing {
                active,
                expires_at_ms: expires,
                activity: None,
                tool: None,
            }),
            message_id,
        )
    }

    /// A call signalling message (ADR-0028). Returns the encoded `Envelope`.
    #[wasm_bindgen(js_name = sendCall)]
    #[allow(clippy::too_many_arguments)]
    pub fn send_call(
        &mut self,
        conversation_id: &[u8],
        call_id: Vec<u8>,
        kind: i32,
        sdp: String,
        candidate: String,
        video: bool,
        to_device: Vec<u8>,
        group: bool,
        sent_at_ms: f64,
        message_id: Vec<u8>,
    ) -> Result<Vec<u8>, JsError> {
        self.send(
            conversation_id,
            sent_at_ms,
            content::Body::Call(Call {
                call_id,
                kind,
                sdp,
                candidate,
                video,
                to_device,
                group,
            }),
            message_id,
        )
    }

    /// Send coarse locality through MLS, independently of names and avatar bytes.
    #[allow(clippy::too_many_arguments)]
    #[wasm_bindgen(js_name = sendLocality)]
    pub fn send_locality(
        &mut self,
        conversation_id: &[u8],
        city: String,
        region: String,
        country: String,
        expires_at_ms: f64,
        sent_at_ms: f64,
        message_id: Vec<u8>,
    ) -> Result<Vec<u8>, JsError> {
        let sent = exact_timestamp(sent_at_ms)
            .ok_or_else(|| JsError::new("invalid locality timestamp"))?;
        let expires = exact_timestamp(expires_at_ms)
            .ok_or_else(|| JsError::new("invalid locality expiry"))?;
        if expires <= sent || expires - sent > 3_600_000 {
            return Err(JsError::new("invalid locality lifetime"));
        }
        if city.len() > 256 || region.len() > 256 || country.len() > 2 {
            return Err(JsError::new("invalid locality label"));
        }
        self.send(
            conversation_id,
            sent_at_ms,
            content::Body::Locality(Locality {
                city,
                region,
                country,
                expires_at_ms: expires,
            }),
            message_id,
        )
    }

    #[wasm_bindgen(js_name = sendProfile)]
    pub fn send_profile(
        &mut self,
        conversation_id: &[u8],
        display_name: String,
        avatar: Vec<u8>,
        refresh: bool,
        sent_at_ms: f64,
        message_id: Vec<u8>,
    ) -> Result<Vec<u8>, JsError> {
        self.send(
            conversation_id,
            sent_at_ms,
            content::Body::Profile(Profile {
                display_name,
                avatar,
                refresh,
            }),
            message_id,
        )
    }

    /// `read`: read receipt, else delivered. Ids are 16-byte message ids.
    #[wasm_bindgen(js_name = sendReceipt)]
    pub fn send_receipt(
        &mut self,
        conversation_id: &[u8],
        read: bool,
        message_ids: &Array,
        sent_at_ms: f64,
        message_id: Vec<u8>,
    ) -> Result<Vec<u8>, JsError> {
        let kind = if read {
            receipt::Kind::Read
        } else {
            receipt::Kind::Delivered
        };
        self.send(
            conversation_id,
            sent_at_ms,
            content::Body::Receipt(Receipt {
                kind: kind.into(),
                message_ids: array_bytes(message_ids),
            }),
            message_id,
        )
    }

    /// For the account's self conversation only (ADR-0019).
    #[wasm_bindgen(js_name = sendDeviceSync)]
    pub fn send_device_sync(
        &mut self,
        conversation_id: &[u8],
        state: Vec<u8>,
        sent_at_ms: f64,
        message_id: Vec<u8>,
    ) -> Result<Vec<u8>, JsError> {
        self.send(
            conversation_id,
            sent_at_ms,
            content::Body::DeviceSync(DeviceSync { state }),
            message_id,
        )
    }

    /// Reads unauthenticated metadata for deferral of departed group traffic.
    /// A match does not authorize acceptance or acknowledgement.
    #[wasm_bindgen(js_name = isFutureGroupDelivery)]
    pub fn is_future_group_delivery(&self, delivered_id: &[u8], envelope: &[u8]) -> bool {
        Envelope::decode(envelope)
            .is_ok_and(|env| self.inner.is_future_group_delivery(delivered_id, &env))
    }

    /// Decrypts an encoded `Envelope`.
    pub fn receive(&mut self, envelope: &[u8]) -> Result<EventView, JsError> {
        let env = Envelope::decode(envelope).map_err(|e| JsError::new(&e.to_string()))?;
        Ok(match self.inner.receive(&env).map_err(js_err)? {
            Event::Message {
                conversation_id,
                sender,
                content,
            } => {
                let mut view = EventView::new("message", conversation_id);
                view.sender = sender;
                view.sent_at_ms = content.sent_at_ms as f64;
                let valid_topic_control = crate::group_topic::valid_control_context(&content);
                if matches!(
                    &content.body,
                    Some(
                        content::Body::Text(_)
                            | content::Body::Attachment(_)
                            | content::Body::Location(_)
                            | content::Body::LiveLocation(_)
                    )
                ) {
                    view.content_hash = Some(crate::client::content_hash(&view.sender, &content));
                    view.reply_to = content.reply_to.filter(|id| id.len() == 16);
                    view.reply_to_hash = content.reply_to_hash.filter(|hash| hash.len() == 32);
                }
                match content.body {
                    Some(content::Body::Deletion(deletion)) => {
                        // Client::receive already checked the authenticated author,
                        // timestamp, and field widths before creating this event.
                        view.deletion_target = Some(deletion.target);
                        view.deletion_target_hash = Some(deletion.target_hash);
                        view.deletion_target_author = Some(deletion.target_author);
                    }
                    Some(content::Body::Reaction(r)) => {
                        if r.target.len() == 16
                            && r.target_hash.len() == 32
                            && r.target_author.len() == 16
                            && r.emoji.len() <= 32
                            && exact_timestamp(view.sent_at_ms).is_some()
                        {
                            // Fixed-size binding followed by UTF-8 emoji, never plaintext transport.
                            view.reaction = Some(
                                [
                                    r.target,
                                    r.target_hash,
                                    r.target_author,
                                    r.emoji.into_bytes(),
                                ]
                                .concat(),
                            );
                        } else {
                            view.kind = "ignored".to_owned();
                        }
                    }
                    Some(content::Body::Typing(t)) => {
                        if valid_typing_times(content.sent_at_ms, t.expires_at_ms) {
                            view.typing_active = Some(t.active);
                            view.typing_expires_at_ms = Some(t.expires_at_ms as f64);
                            if let Some((activity, tool)) = valid_typing_detail(t.activity, t.tool)
                            {
                                view.typing_activity = Some(activity);
                                view.typing_tool = tool;
                            }
                        } else {
                            view.kind = "ignored".to_owned();
                        }
                    }
                    Some(content::Body::Locality(l)) => {
                        view.locality = Some(LocalityView {
                            city: l.city,
                            region: l.region,
                            country: l.country,
                            expires_at_ms: l.expires_at_ms as f64,
                        });
                    }
                    Some(content::Body::Text(t)) => view.text = Some(t.body),
                    Some(content::Body::Profile(p)) => {
                        view.display_name = Some(p.display_name);
                        view.avatar = Some(p.avatar).filter(|a| !a.is_empty());
                        view.profile_refresh = p.refresh;
                    }
                    Some(content::Body::GroupInfo(g)) => {
                        view.group_name = Some(g.name);
                        view.group_admins = g.admins.concat();
                        if g.granted_admin.len() == 16 {
                            view.group_granted_admin = Some(g.granted_admin);
                        }
                    }
                    Some(content::Body::DeviceSync(d)) => view.device_sync = Some(d.state),
                    Some(content::Body::Attachment(a)) => view.attachment = Some(a.into()),
                    Some(content::Body::Location(l)) => view.location = Some(l.into()),
                    Some(content::Body::Call(c)) => {
                        view.call = Some(CallView {
                            call_id: c.call_id,
                            kind: c.kind,
                            sdp: c.sdp,
                            candidate: c.candidate,
                            video: c.video,
                            to_device: c.to_device,
                            group: c.group,
                        })
                    }
                    Some(content::Body::LiveLocation(l)) => {
                        view.live = Some(LiveLocationView {
                            session_id: l.session_id,
                            expires_at_ms: l.expires_at_ms as f64,
                            location: l.location.map(Into::into),
                            stopped: l.stopped,
                            until_stopped: l.until_stopped,
                        })
                    }
                    Some(content::Body::Receipt(r)) => {
                        view.receipt_kind =
                            Some(u8::from(r.kind == i32::from(receipt::Kind::Read)));
                        view.receipt_ids = r
                            .message_ids
                            .into_iter()
                            .filter(|id| id.len() == 16)
                            .flatten()
                            .collect();
                    }
                    Some(content::Body::GroupTopic(topic)) => {
                        // Keep invalid clocks out of the JavaScript number boundary.
                        if topic.text.len() <= 512
                            && (1..=9_007_199_254_740_991).contains(&topic.clock)
                        {
                            view.kind = "groupTopic".to_owned();
                            view.group_topic_text = Some(topic.text);
                            view.group_topic_clock = Some(topic.clock as f64);
                        } else {
                            view.kind = "ignored".to_owned();
                        }
                    }
                    Some(content::Body::RestrictedChannelInfo(info)) => {
                        if valid_restricted_channel_info(
                            &view.conversation_id,
                            &info.parent_conversation_id,
                            &info.name,
                        ) && (1..=9_007_199_254_740_991).contains(&content.sent_at_ms)
                        {
                            view.kind = "restrictedChannelInfo".to_owned();
                            view.restricted_channel_parent_id = Some(info.parent_conversation_id);
                            view.restricted_channel_name = Some(info.name);
                            view.restricted_channel_name_revision = Some(info.name_revision);
                        } else {
                            view.kind = "ignored".to_owned();
                        }
                    }
                    Some(content::Body::GroupTopicRequest(ref request)) => {
                        if crate::group_topic::valid_request(request) && valid_topic_control {
                            view.kind = "groupTopicRequest".to_owned();
                            view.group_topic_recovery_id = Some(request.request_id.clone());
                            view.group_topic_recovery_target =
                                Some(request.responder_device.clone());
                        } else {
                            view.kind = "ignored".to_owned();
                        }
                    }
                    Some(content::Body::GroupTopicAttestation(ref attestation)) => {
                        if valid_topic_control
                            && crate::group_topic::valid_attestation(attestation)
                            && let Some(topic) = &attestation.state
                        {
                            view.kind = "groupTopicAttestation".to_owned();
                            view.group_topic_recovery_id = Some(attestation.request_id.clone());
                            view.group_topic_recovery_target =
                                Some(attestation.recipient_device.clone());
                            view.group_topic_text = Some(topic.text.clone());
                            view.group_topic_clock = Some(topic.clock as f64);
                            view.group_topic_original_author = Some(
                                [
                                    topic.original_author_account.as_slice(),
                                    topic.original_author_device.as_slice(),
                                ]
                                .concat(),
                            );
                        } else {
                            view.kind = "ignored".to_owned();
                        }
                    }
                    Some(content::Body::Presence(_)) | None => view.kind = "ignored".to_owned(),
                }
                view
            }
            Event::Joined {
                conversation_id,
                restricted_channel,
            } => {
                let mut view = EventView::new("joined", conversation_id);
                view.restricted_channel = restricted_channel;
                view
            }
            Event::EpochChanged {
                conversation_id, ..
            } => EventView::new("epoch", conversation_id),
            Event::Proposal {
                conversation_id,
                sender,
            } => {
                let mut view = EventView::new("proposal", conversation_id);
                view.sender = sender;
                view
            }
            Event::Ignored => EventView::new("ignored", env.conversation_id),
        })
    }

    fn send(
        &mut self,
        conversation_id: &[u8],
        sent_at_ms: f64,
        body: content::Body,
        message_id: Vec<u8>,
    ) -> Result<Vec<u8>, JsError> {
        self.send_with_reply(conversation_id, sent_at_ms, body, message_id, None, None)
    }

    #[allow(clippy::too_many_arguments)]
    fn send_with_reply(
        &mut self,
        conversation_id: &[u8],
        sent_at_ms: f64,
        body: content::Body,
        message_id: Vec<u8>,
        reply_to: Option<Vec<u8>>,
        reply_to_hash: Option<Vec<u8>>,
    ) -> Result<Vec<u8>, JsError> {
        self.last_sent_content_hash = None;
        let reply_to = reply_to.filter(|id| !id.is_empty());
        let reply_to_hash = reply_to_hash.filter(|hash| !hash.is_empty());
        if !valid_reply_metadata(reply_to.as_deref(), reply_to_hash.as_deref()) {
            return Err(JsError::new(
                "a reply requires both a 16-byte id and a 32-byte content hash",
            ));
        }
        let content = Content {
            sent_at_ms: sent_at_ms as u64,
            body: Some(body),
            reply_to,
            reply_to_hash,
        };
        let envelope = self
            .inner
            .send(conversation_id, &content, message_id)
            .map_err(js_err)?;
        if matches!(
            &content.body,
            Some(
                content::Body::Text(_)
                    | content::Body::Attachment(_)
                    | content::Body::Location(_)
                    | content::Body::LiveLocation(_)
            )
        ) {
            self.last_sent_content_hash =
                Some(crate::client::content_hash(self.inner.identity(), &content));
        }
        Ok(envelope.encode_to_vec())
    }
}

fn valid_reply_metadata(id: Option<&[u8]>, hash: Option<&[u8]>) -> bool {
    matches!((id, hash), (None, None))
        || matches!((id, hash), (Some(id), Some(hash)) if id.len() == 16 && hash.len() == 32)
}

// Timestamps must survive the JavaScript number boundary without rounding.
fn exact_timestamp(value: f64) -> Option<u64> {
    (value.is_finite() && (1.0..=9_007_199_254_740_991.0).contains(&value) && value.fract() == 0.0)
        .then_some(value as u64)
}

fn valid_typing_detail(
    activity: Option<String>,
    tool: Option<String>,
) -> Option<(String, Option<String>)> {
    match (activity.as_deref(), tool.as_deref()) {
        (Some("thinking" | "working"), None) => Some((activity?, None)),
        (Some("using"), Some(name))
            if !name.is_empty()
                && name.len() <= 64
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b)) =>
        {
            Some((activity?, tool))
        }
        _ => None,
    }
}

fn valid_typing_times(sent: u64, expires: u64) -> bool {
    sent > 0
        && expires <= 9_007_199_254_740_991
        && expires
            .checked_sub(sent)
            .is_some_and(|ttl| (1..=10_000).contains(&ttl))
}

#[cfg(test)]
mod interaction_tests {
    use super::*;

    #[test]
    fn joined_binding_exposes_only_authenticated_restricted_classification() {
        for restricted in [false, true] {
            let sender_id = vec![1; 32];
            let receiver_id = vec![2; 32];
            let mut sender = Client::new(Device::new(&sender_id).unwrap());
            let receiver = Client::new(Device::new(&receiver_id).unwrap());
            let kp = receiver.key_packages(1).unwrap().remove(0);
            let joins = [JoinPackage {
                identity: &receiver_id,
                key_package: &kp,
            }];
            let started = if restricted {
                sender.start_restricted_conversation(&joins, vec![1; 16])
            } else {
                sender.start_conversation(&joins, vec![1; 16])
            }
            .unwrap();
            let mut receiver = CoreClient {
                inner: receiver,
                last_sent_content_hash: None,
            };
            let envelope = started.welcome.encode_to_vec();
            let joined = receiver.receive(&envelope).unwrap();
            assert_eq!(joined.kind, "joined");
            assert_eq!(joined.restricted_channel, restricted);
            assert_eq!(joined.conversation_id, started.conversation_id);
            let duplicate = receiver.receive(&envelope).unwrap();
            assert_eq!(duplicate.kind, "ignored");
            assert!(!duplicate.restricted_channel);
        }
    }

    #[test]
    fn deletion_bindings_expose_authenticated_fields_and_clear_visible_hashes() {
        let sender_id = vec![1; 32];
        let receiver_id = vec![2; 32];
        let mut sender = Client::new(Device::new(&sender_id).unwrap());
        let mut receiver = Client::new(Device::new(&receiver_id).unwrap());
        let kp = receiver.key_packages(1).unwrap().remove(0);
        let started = sender
            .start_conversation(
                &[JoinPackage {
                    identity: &receiver_id,
                    key_package: &kp,
                }],
                vec![1; 16],
            )
            .unwrap();
        receiver.receive(&started.welcome).unwrap();
        let id = started.conversation_id;
        let mut sender = CoreClient {
            inner: sender,
            last_sent_content_hash: None,
        };
        let mut receiver = CoreClient {
            inner: receiver,
            last_sent_content_hash: None,
        };
        let original = sender
            .send_text(&id, "original".into(), 1.0, vec![2; 16], None, None)
            .unwrap();
        let hash = sender.last_sent_content_hash().unwrap();
        let original_view = receiver.receive(&original).unwrap();
        assert_eq!(original_view.content_hash.as_ref(), Some(&hash));
        let deletion = sender
            .send_deletion(
                &id,
                vec![2; 16],
                hash.clone(),
                vec![1; 16],
                3_600_001.0,
                vec![3; 16],
            )
            .unwrap();
        assert!(sender.last_sent_content_hash().is_none());
        let view = receiver.receive(&deletion).unwrap();
        assert_eq!(view.kind, "message");
        assert_eq!(view.conversation_id, id);
        assert_eq!(view.sender, sender_id);
        assert_eq!(view.sent_at_ms, 3_600_001.0);
        assert_eq!(view.deletion_target, Some(vec![2; 16]));
        assert_eq!(view.deletion_target_hash, Some(hash));
        assert_eq!(view.deletion_target_author, Some(vec![1; 16]));
        assert!(view.content_hash.is_none());
        assert!(view.text.is_none());
        assert!(view.reply_to.is_none());
        assert!(view.reaction.is_none());

        // Bypass sendDeletion to model a malicious peer with a valid MLS key.
        let forged = Content {
            sent_at_ms: 2,
            reply_to: None,
            reply_to_hash: None,
            body: Some(content::Body::Deletion(Deletion {
                target: vec![2; 16],
                target_hash: vec![3; 32],
                target_author: vec![2; 16],
            })),
        };
        let env = sender.inner.send(&id, &forged, vec![4; 16]).unwrap();
        let ignored = receiver.receive(&env.encode_to_vec()).unwrap();
        assert_eq!(ignored.kind, "ignored");
        assert!(ignored.deletion_target.is_none());
        assert!(ignored.deletion_target_hash.is_none());
        assert!(ignored.deletion_target_author.is_none());
        let mut receiver = CoreClient::restore(&receiver.snapshot().unwrap()).unwrap();
        let next = sender
            .send_text(&id, "next".into(), 3.0, vec![5; 16], None, None)
            .unwrap();
        assert_eq!(
            receiver.receive(&next).unwrap().text.as_deref(),
            Some("next")
        );
    }

    #[test]
    fn topic_bindings_use_mls_sender_and_reject_invalid_bodies() {
        let sender_id = vec![1; 32];
        let receiver_id = vec![2; 32];
        let mut sender = Client::new(Device::new(&sender_id).unwrap());
        let mut receiver = Client::new(Device::new(&receiver_id).unwrap());
        let kp = receiver.key_packages(1).unwrap().remove(0);
        let started = sender
            .start_conversation(
                &[JoinPackage {
                    identity: &receiver_id,
                    key_package: &kp,
                }],
                vec![1; 16],
            )
            .unwrap();
        receiver.receive(&started.welcome).unwrap();
        let id = started.conversation_id;
        let mut sender = CoreClient {
            inner: sender,
            last_sent_content_hash: None,
        };
        let mut receiver = CoreClient {
            inner: receiver,
            last_sent_content_hash: None,
        };
        let envelope = sender
            .send_group_topic(&id, String::new(), 7.0, 10.0, vec![2; 16])
            .unwrap();
        let event = receiver.receive(&envelope).unwrap();
        assert_eq!(event.kind, "groupTopic");
        assert_eq!(event.sender, sender_id);
        assert_eq!(event.conversation_id, id);
        assert_eq!(event.group_topic_text.as_deref(), Some(""));
        assert_eq!(event.group_topic_clock, Some(7.0));
        assert!(event.content_hash.is_none());
        for (clock, text) in [
            (0, "ok".to_owned()),
            (9_007_199_254_740_992, "ok".to_owned()),
            (1, "é".repeat(257)),
        ] {
            let content = Content {
                sent_at_ms: 11,
                reply_to: None,
                reply_to_hash: None,
                body: Some(content::Body::GroupTopic(GroupTopic { text, clock })),
            };
            let env = sender.inner.send(&id, &content, vec![3; 16]).unwrap();
            let event = receiver.receive(&env.encode_to_vec()).unwrap();
            assert_eq!(event.kind, "ignored");
            assert!(event.group_topic_clock.is_none());
            assert!(event.group_topic_text.is_none());
        }
        let mut receiver = CoreClient::restore(&receiver.snapshot().unwrap()).unwrap();
        let next = sender
            .send_text(&id, "next".into(), 12.0, vec![4; 16], None, None)
            .unwrap();
        assert_eq!(
            receiver.receive(&next).unwrap().text.as_deref(),
            Some("next")
        );
    }

    #[test]
    fn topic_recovery_preserves_attester_and_claimed_original_ordering() {
        let sender_id = vec![1; 32];
        let receiver_id = vec![2; 32];
        let mut sender = Client::new(Device::new(&sender_id).unwrap());
        let mut receiver = Client::new(Device::new(&receiver_id).unwrap());
        let kp = receiver.key_packages(1).unwrap().remove(0);
        let started = sender
            .start_conversation(
                &[JoinPackage {
                    identity: &receiver_id,
                    key_package: &kp,
                }],
                vec![1; 16],
            )
            .unwrap();
        receiver.receive(&started.welcome).unwrap();
        let id = started.conversation_id;
        let mut sender = CoreClient {
            inner: sender,
            last_sent_content_hash: None,
        };
        let mut receiver = CoreClient {
            inner: receiver,
            last_sent_content_hash: None,
        };
        let request = GroupTopicRequest {
            request_id: vec![7; 16],
            responder_device: sender_id.clone(),
        };
        let envelope = receiver
            .send_group_topic_request(
                &id,
                request.request_id.clone(),
                request.responder_device.clone(),
                10.0,
                vec![2; 16],
            )
            .unwrap();
        let event = sender.receive(&envelope).unwrap();
        assert_eq!(event.kind, "groupTopicRequest");
        assert_eq!(event.sender, receiver_id);
        assert_eq!(
            event.group_topic_recovery_id,
            Some(request.request_id.clone())
        );
        assert_eq!(
            event.group_topic_recovery_target,
            Some(request.responder_device)
        );
        assert!(event.content_hash.is_none());
        let attestation = GroupTopicAttestation {
            request_id: request.request_id,
            recipient_device: receiver_id,
            state: Some(chat_proto::v1::GroupTopicState {
                text: String::new(),
                clock: crate::group_topic::MAX_TOPIC_CLOCK,
                original_author_account: vec![3; 16],
                original_author_device: vec![4; 16],
            }),
        };
        let state = attestation.state.as_ref().unwrap();
        let author = [
            state.original_author_account.as_slice(),
            state.original_author_device.as_slice(),
        ]
        .concat();
        let envelope = sender
            .send_group_topic_attestation(
                &id,
                attestation.request_id.clone(),
                attestation.recipient_device.clone(),
                state.text.clone(),
                state.clock as f64,
                &author,
                11.0,
                vec![3; 16],
            )
            .unwrap();
        let event = receiver.receive(&envelope).unwrap();
        assert_eq!(event.kind, "groupTopicAttestation");
        assert_eq!(event.sender, sender_id);
        assert_eq!(event.conversation_id, id);
        assert_eq!(
            event.group_topic_recovery_id,
            Some(attestation.request_id.clone())
        );
        assert_eq!(
            event.group_topic_recovery_target,
            Some(attestation.recipient_device.clone())
        );
        assert_eq!(event.group_topic_original_author, Some(author));
        assert_eq!(event.group_topic_text.as_deref(), Some(""));
        assert_eq!(event.group_topic_clock, Some(state.clock as f64));
        assert!(event.content_hash.is_none());
        assert!(event.text.is_none());
        // Malicious authenticated peers can bypass the sending validator.
        let mut absent = attestation.clone();
        absent.state = None;
        let mut bad_clock = attestation.clone();
        bad_clock.state.as_mut().unwrap().clock = 0;
        let mut oversized = attestation.clone();
        oversized.state.as_mut().unwrap().text = "é".repeat(257);
        let mut bad_author = attestation.clone();
        bad_author
            .state
            .as_mut()
            .unwrap()
            .original_author_account
            .clear();
        let cases = [
            (content::Body::GroupTopicAttestation(absent), 12, None),
            (content::Body::GroupTopicAttestation(bad_clock), 12, None),
            (content::Body::GroupTopicAttestation(oversized), 12, None),
            (content::Body::GroupTopicAttestation(bad_author), 12, None),
            (
                content::Body::GroupTopicAttestation(attestation.clone()),
                0,
                None,
            ),
            (
                content::Body::GroupTopicAttestation(attestation),
                12,
                Some(vec![1; 16]),
            ),
            (
                content::Body::GroupTopicRequest(GroupTopicRequest::default()),
                12,
                None,
            ),
        ];
        for (body, sent_at_ms, reply_to) in cases {
            let content = Content {
                body: Some(body),
                sent_at_ms,
                reply_to,
                reply_to_hash: None,
            };
            let env = sender.inner.send(&id, &content, vec![4; 16]).unwrap();
            let event = receiver.receive(&env.encode_to_vec()).unwrap();
            assert_eq!(event.kind, "ignored");
            assert!(event.group_topic_recovery_id.is_none());
            assert!(event.group_topic_recovery_target.is_none());
            assert!(event.group_topic_original_author.is_none());
            assert!(event.group_topic_text.is_none());
            assert!(event.content_hash.is_none());
        }
        let mut receiver = CoreClient::restore(&receiver.snapshot().unwrap()).unwrap();
        let next = sender
            .send_text(&id, "next".into(), 13.0, vec![5; 16], None, None)
            .unwrap();
        assert_eq!(
            receiver.receive(&next).unwrap().text.as_deref(),
            Some("next")
        );
    }

    #[test]
    fn restricted_channel_info_validates_ids_and_utf8_bytes() {
        assert!(valid_restricted_channel_info(&[1; 16], &[2; 16], ""));
        assert!(valid_restricted_channel_info(
            &[1; 16],
            &[2; 16],
            &"é".repeat(256)
        ));
        assert!(!valid_restricted_channel_info(&[1; 15], &[2; 16], "ok"));
        assert!(!valid_restricted_channel_info(&[1; 16], &[2; 17], "ok"));
        assert!(!valid_restricted_channel_info(&[1; 16], &[1; 16], "ok"));
        assert!(!valid_restricted_channel_info(
            &[1; 16],
            &[2; 16],
            &"é".repeat(257)
        ));
    }

    #[test]
    fn restricted_channel_info_uses_authenticated_context_and_preserves_ratchet() {
        let sender_id = vec![1; 32];
        let receiver_id = vec![2; 32];
        let mut sender = Client::new(Device::new(&sender_id).unwrap());
        let mut receiver = Client::new(Device::new(&receiver_id).unwrap());
        let kp = receiver.key_packages(1).unwrap().remove(0);
        let started = sender
            .start_conversation(
                &[JoinPackage {
                    identity: &receiver_id,
                    key_package: &kp,
                }],
                vec![1; 16],
            )
            .unwrap();
        receiver.receive(&started.welcome).unwrap();
        let id = started.conversation_id;
        let parent = if id == vec![9; 16] {
            vec![8; 16]
        } else {
            vec![9; 16]
        };
        let mut sender = CoreClient {
            inner: sender,
            last_sent_content_hash: None,
        };
        let mut receiver = CoreClient {
            inner: receiver,
            last_sent_content_hash: None,
        };
        let envelope = sender
            .send_restricted_channel_info(&id, &parent, "private name".into(), 7, 10.0, vec![2; 16])
            .unwrap();
        let event = receiver.receive(&envelope).unwrap();
        assert_eq!(event.kind, "restrictedChannelInfo");
        assert_eq!(event.conversation_id, id);
        assert_eq!(event.sender, sender_id);
        assert_eq!(event.restricted_channel_parent_id, Some(parent.clone()));
        assert_eq!(
            event.restricted_channel_name.as_deref(),
            Some("private name")
        );
        assert_eq!(event.restricted_channel_name_revision, Some(7));
        assert!(event.group_name.is_none());
        assert!(event.group_admins.is_empty());
        assert!(event.content_hash.is_none());
        assert!(event.text.is_none());
        assert!(sender.last_sent_content_hash().is_none());
        for (parent_conversation_id, name, sent_at_ms) in [
            (vec![3; 15], "ok".into(), 11),
            (vec![3; 17], "ok".into(), 11),
            (id.clone(), "ok".into(), 11),
            (parent.clone(), "é".repeat(257), 11),
            (parent.clone(), "ok".into(), 0),
            (parent.clone(), "ok".into(), 9_007_199_254_740_992),
        ] {
            let content = Content {
                sent_at_ms,
                reply_to: None,
                reply_to_hash: None,
                body: Some(content::Body::RestrictedChannelInfo(
                    RestrictedChannelInfo {
                        parent_conversation_id,
                        name,
                        name_revision: 7,
                    },
                )),
            };
            let env = sender.inner.send(&id, &content, vec![3; 16]).unwrap();
            let event = receiver.receive(&env.encode_to_vec()).unwrap();
            assert_eq!(event.kind, "ignored");
            assert!(event.restricted_channel_parent_id.is_none());
            assert!(event.restricted_channel_name.is_none());
        }
        let mut receiver = CoreClient::restore(&receiver.snapshot().unwrap()).unwrap();
        let next = sender
            .send_text(&id, "next".into(), 12.0, vec![4; 16], None, None)
            .unwrap();
        assert_eq!(
            receiver.receive(&next).unwrap().text.as_deref(),
            Some("next")
        );
    }

    #[test]
    fn outgoing_replies_require_an_identifier_and_hash_together() {
        assert!(valid_reply_metadata(None, None));
        assert!(valid_reply_metadata(Some(&[1; 16]), Some(&[2; 32])));
        assert!(!valid_reply_metadata(Some(&[1; 16]), None));
        assert!(!valid_reply_metadata(None, Some(&[2; 32])));
        assert!(!valid_reply_metadata(Some(&[1; 15]), Some(&[2; 32])));
        assert!(!valid_reply_metadata(Some(&[1; 16]), Some(&[2; 31])));
    }

    #[test]
    fn typing_detail_is_bounded_and_falls_back() {
        let check = |a: Option<&str>, t: Option<&str>| {
            valid_typing_detail(a.map(str::to_owned), t.map(str::to_owned))
        };
        assert!(check(Some("thinking"), None).is_some());
        assert!(check(Some("working"), None).is_some());
        assert!(check(Some("using"), Some("tool_1.v:2-test")).is_some());
        assert!(check(Some("using"), Some(&"x".repeat(64))).is_some());
        for (a, t) in [
            (None, None),
            (Some("unknown"), None),
            (Some("using"), None),
            (Some("using"), Some("")),
            (Some("using"), Some("<script>")),
            (Some("thinking"), Some("tool")),
        ] {
            assert!(check(a, t).is_none());
        }
        assert!(check(Some("using"), Some(&"x".repeat(65))).is_none());
    }

    #[test]
    fn decoded_semantic_invalid_typing_keeps_the_valid_lease() {
        for (activity, tool) in [
            (Some("unknown"), None),
            (Some("using"), Some("<script>")),
            (Some("using"), None),
        ] {
            let wire = Typing {
                active: true,
                expires_at_ms: 9000,
                activity: activity.map(str::to_owned),
                tool: tool.map(str::to_owned),
            }
            .encode_to_vec();
            let decoded = Typing::decode(wire.as_slice()).unwrap();
            assert!(decoded.active);
            assert!(valid_typing_times(1000, decoded.expires_at_ms));
            assert!(valid_typing_detail(decoded.activity, decoded.tool).is_none());
        }
    }

    #[test]
    fn typing_timestamps_are_exact_and_bounded() {
        for value in [
            f64::NAN,
            f64::INFINITY,
            -1.0,
            0.0,
            1.5,
            9_007_199_254_740_992.0,
        ] {
            assert_eq!(exact_timestamp(value), None);
        }
        assert_eq!(exact_timestamp(1000.0), Some(1000));
        assert!(valid_typing_times(1000, 1001));
        assert!(valid_typing_times(1000, 11000));
        for (sent, expires) in [
            (0, 1),
            (1000, 999),
            (1000, 1000),
            (1000, 11001),
            (u64::MAX, 1),
            (1, u64::MAX),
        ] {
            assert!(!valid_typing_times(sent, expires));
        }
    }
}

// ---- WebSocket frames (docs/11-api.md) ------------------------------------

fn client_frame(request_id: u32, body: client_frame::Body) -> Vec<u8> {
    ClientFrame {
        request_id: request_id.into(),
        body: Some(body),
    }
    .encode_to_vec()
}

#[wasm_bindgen(js_name = encodeAuthenticate)]
pub fn encode_authenticate(request_id: u32, token: String) -> Vec<u8> {
    client_frame(
        request_id,
        client_frame::Body::Authenticate(Authenticate { token }),
    )
}

/// `members`: for a commit that changes membership, the devices that are
/// members afterwards (ADR-0035); empty for every other frame.
#[wasm_bindgen(js_name = encodeSend)]
pub fn encode_send(
    request_id: u32,
    envelope: &[u8],
    recipients: &Array,
    silent: bool,
    members: &Array,
) -> Result<Vec<u8>, JsError> {
    let envelope = Envelope::decode(envelope).map_err(|e| JsError::new(&e.to_string()))?;
    let send = SendEnvelope {
        envelope: Some(envelope),
        recipient_devices: array_bytes(recipients),
        silent,
        members: array_bytes(members),
        ..Default::default()
    };
    Ok(client_frame(request_id, client_frame::Body::Send(send)))
}

/// Require an exact current epoch and recipient set. Use only after the
/// authenticated relay advertises support on this connection.
#[wasm_bindgen(js_name = encodeExactRosterSend)]
pub fn encode_exact_roster_send(
    request_id: u32,
    envelope: &[u8],
    recipients: &Array,
    silent: bool,
) -> Result<Vec<u8>, JsError> {
    let envelope = Envelope::decode(envelope).map_err(|e| JsError::new(&e.to_string()))?;
    let send = SendEnvelope {
        envelope: Some(envelope),
        recipient_devices: array_bytes(recipients),
        silent,
        require_exact_roster: true,
        ..Default::default()
    };
    Ok(client_frame(request_id, client_frame::Body::Send(send)))
}

/// A commit plus the welcome for the members it adds; the server accepts
/// both together (ADR-0017).
#[wasm_bindgen(js_name = encodeSendWithWelcome)]
pub fn encode_send_with_welcome(
    request_id: u32,
    commit: &[u8],
    recipients: &Array,
    welcome: &[u8],
    welcome_recipients: &Array,
    members: &Array,
) -> Result<Vec<u8>, JsError> {
    let decode = |bytes: &[u8]| Envelope::decode(bytes).map_err(|e| JsError::new(&e.to_string()));
    let send = SendEnvelope {
        envelope: Some(decode(commit)?),
        recipient_devices: array_bytes(recipients),
        welcome: Some(decode(welcome)?),
        welcome_recipients: array_bytes(welcome_recipients),
        silent: false,
        members: array_bytes(members),
        require_exact_roster: false,
    };
    Ok(client_frame(request_id, client_frame::Body::Send(send)))
}

#[wasm_bindgen(js_name = encodeAck)]
pub fn encode_ack(request_id: u32, message_id: Vec<u8>) -> Vec<u8> {
    client_frame(request_id, client_frame::Body::Ack(Ack { message_id }))
}

#[wasm_bindgen(js_name = encodePing)]
pub fn encode_ping(request_id: u32) -> Vec<u8> {
    client_frame(request_id, client_frame::Body::Ping(Ping {}))
}

/// A decoded `ServerFrame`. `kind` is one of `auth`, `deliver`, `devices_changed`,
/// `send_result`, `pong`, `error`, `empty`.
#[wasm_bindgen]
pub struct ServerFrameView {
    #[wasm_bindgen(js_name = requestId)]
    pub request_id: u32,
    #[wasm_bindgen(getter_with_clone)]
    pub kind: String,
    #[wasm_bindgen(getter_with_clone, js_name = deviceId)]
    pub device_id: Vec<u8>,
    /// Encoded `Envelope` for `deliver`.
    #[wasm_bindgen(getter_with_clone)]
    pub envelope: Vec<u8>,
    #[wasm_bindgen(getter_with_clone, js_name = messageId)]
    pub message_id: Vec<u8>,
    /// Conversation of a delivered envelope.
    #[wasm_bindgen(getter_with_clone, js_name = conversationId)]
    pub conversation_id: Vec<u8>,
    /// Whether a delivered envelope is an MLS welcome.
    pub welcome: bool,
    pub accepted: bool,
    #[wasm_bindgen(js_name = epochConflict)]
    pub epoch_conflict: bool,
    #[wasm_bindgen(js_name = rosterConflict)]
    pub roster_conflict: bool,
    /// `auth`: this relay supports conditional application sends.
    #[wasm_bindgen(js_name = exactRosterSends)]
    pub exact_roster_sends: bool,
    #[wasm_bindgen(js_name = errorCode)]
    pub error_code: u32,
    #[wasm_bindgen(getter_with_clone, js_name = errorMessage)]
    pub error_message: String,
    /// `auth`: this device's available key packages.
    #[wasm_bindgen(js_name = keyPackages)]
    pub key_packages: u32,
}

#[wasm_bindgen(js_name = decodeServerFrame)]
pub fn decode_server_frame(bytes: &[u8]) -> Result<ServerFrameView, JsError> {
    let frame = ServerFrame::decode(bytes).map_err(|e| JsError::new(&e.to_string()))?;
    let mut view = ServerFrameView {
        request_id: u32::try_from(frame.request_id).unwrap_or(u32::MAX),
        kind: "empty".to_owned(),
        device_id: Vec::new(),
        envelope: Vec::new(),
        message_id: Vec::new(),
        conversation_id: Vec::new(),
        welcome: false,
        accepted: false,
        epoch_conflict: false,
        roster_conflict: false,
        exact_roster_sends: false,
        error_code: 0,
        error_message: String::new(),
        key_packages: 0,
    };
    match frame.body {
        Some(server_frame::Body::DevicesChanged(_)) => view.kind = "devices_changed".to_owned(),
        Some(server_frame::Body::AuthResult(a)) => {
            view.kind = "auth".to_owned();
            view.device_id = a.device_id;
            view.key_packages = a.key_packages;
            view.exact_roster_sends = a.exact_roster_sends;
        }
        Some(server_frame::Body::Deliver(env)) => {
            view.kind = "deliver".to_owned();
            view.message_id = env.message_id.clone();
            view.conversation_id = env.conversation_id.clone();
            view.welcome = env.content_type == i32::from(ContentType::Welcome);
            view.envelope = env.encode_to_vec();
        }
        Some(server_frame::Body::SendResult(r)) => {
            view.kind = "send_result".to_owned();
            view.accepted = r.accepted;
            view.epoch_conflict = r.epoch_conflict;
            view.roster_conflict = r.roster_conflict;
        }
        Some(server_frame::Body::Pong(_)) => view.kind = "pong".to_owned(),
        Some(server_frame::Body::Error(e)) => {
            view.kind = "error".to_owned();
            view.error_code = e.code;
            view.error_message = e.message;
        }
        None => {}
    }
    Ok(view)
}

// ---- QR codes (ADR-0019) ----------------------------------------------------

/// A QR code's modules: `size` × `size`, row-major, 1 for dark.
#[wasm_bindgen]
pub struct QrView {
    pub size: u32,
    #[wasm_bindgen(getter_with_clone)]
    pub modules: Vec<u8>,
}

#[wasm_bindgen(js_name = encodeQr)]
pub fn encode_qr(text: &str) -> Result<QrView, JsError> {
    let m = crate::qr::encode(text).ok_or_else(|| JsError::new("text too long for a QR code"))?;
    Ok(QrView {
        size: m.size as u32,
        modules: m.dark.into_iter().map(u8::from).collect(),
    })
}

/// Reads the first QR code in an RGBA image (e.g. a camera frame).
#[wasm_bindgen(js_name = decodeQr)]
pub fn decode_qr(rgba: &[u8], width: u32, height: u32) -> Option<String> {
    let luma: Vec<u8> = rgba
        .as_chunks::<4>()
        .0
        .iter()
        .map(|p| ((u16::from(p[0]) * 77 + u16::from(p[1]) * 150 + u16::from(p[2]) * 29) >> 8) as u8)
        .collect();
    crate::qr::decode(&luma, width as usize, height as usize)
}

/// Safety number for two accounts' device signature keys (ADR-0020).
#[wasm_bindgen(js_name = safetyNumber)]
pub fn safety_number(
    my_account: &[u8],
    my_keys: &Array,
    their_account: &[u8],
    their_keys: &Array,
) -> String {
    crate::safety::safety_number(
        my_account,
        &array_bytes(my_keys),
        their_account,
        &array_bytes(their_keys),
    )
}
