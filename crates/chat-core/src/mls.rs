//! MLS conversations (ADR-0002). Every conversation, including 1:1, is an
//! MLS group. Inputs and outputs are TLS-serialized MLS messages so they can
//! cross the WASM boundary and any transport unchanged.

use openmls::{
    ciphersuite::hash_ref::ProposalRef,
    prelude::{tls_codec::*, *},
};
use openmls_basic_credential::SignatureKeyPair;
use openmls_rust_crypto::{MemoryStorage, RustCrypto};
use openmls_traits::{OpenMlsProvider, storage::StorageProvider as _};
use sha2::{Digest, Sha256};

use crate::{Error, Result, mls_err};

/// X25519 + AES-128-GCM + Ed25519. Replace with a PQ-hybrid suite once
/// OpenMLS ships one (NFR-SEC-4).
pub const CIPHERSUITE: Ciphersuite = Ciphersuite::MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519;

/// Past epochs whose keys are kept, so messages sent just before a
/// membership change (and delivered after it) still decrypt. A small
/// forward-secrecy trade-off: those few epochs' keys live a little longer.
const MAX_PAST_EPOCHS: usize = 5;
/// Private-use MLS extension. Its payload is a version, not a parent identifier.
const RESTRICTED_CHANNEL_EXTENSION: u16 = 0xff01;
const RESTRICTED_CHANNEL_V1: &[u8] = &[1];

fn channel_capabilities() -> Capabilities {
    Capabilities::builder()
        .extensions(vec![ExtensionType::Unknown(RESTRICTED_CHANNEL_EXTENSION)])
        .build()
}

fn restricted_channel(extensions: &Extensions<GroupContext>) -> Result<bool> {
    match extensions.unknown(RESTRICTED_CHANNEL_EXTENSION) {
        None => Ok(false),
        Some(marker) if marker.0 == RESTRICTED_CHANNEL_V1 => Ok(true),
        Some(_) => Err(Error::Malformed("unsupported restricted channel marker")),
    }
}

fn validate_marker_transition(
    current: &Extensions<GroupContext>,
    next: &Extensions<GroupContext>,
) -> Result<()> {
    if restricted_channel(current)? != restricted_channel(next)? {
        return Err(Error::Malformed("restricted channel marker changed"));
    }
    Ok(())
}
/// Lower bounds on serialized sizes, checked before the MLS library parses
/// bytes that came from the server (see `Device::parse_key_package`).
const MIN_KEY_PACKAGE_BYTES: usize = 128;
const MIN_WELCOME_BYTES: usize = 64;
/// An MLS identity: 16-byte account id then 16-byte device id.
pub const IDENTITY_LEN: usize = 32;

/// A key package together with the identity its owner must have (audit H1).
///
/// The key directory hands out packages that their uploader chose, so the
/// caller states who it expects and MLS learns nothing from the package
/// itself: without this check any user could carry another account's id.
pub struct JoinPackage<'a> {
    pub identity: &'a [u8],
    pub key_package: &'a [u8],
}

impl<'a> JoinPackage<'a> {
    /// The package `device` published, with the identity that device must
    /// have. Test and benchmark helper; the client passes the identity it
    /// expects from the directory.
    pub fn of(device: &'a Device, key_package: &'a [u8]) -> Self {
        Self {
            identity: device.identity(),
            key_package,
        }
    }
}

/// Exporter label for group-call frame keys (docs/05-media-and-calling.md §4).
const CALL_KEY_LABEL: &str = "chat call sframe";

/// The app's departure flow accepts only the sender's own leaf removal.
fn is_self_removal(proposal: &QueuedProposal) -> bool {
    matches!(
        (proposal.sender(), proposal.proposal()),
        (Sender::Member(sender), Proposal::Remove(remove)) if *sender == remove.removed()
    )
}

/// OpenMLS provider whose in-memory key store can be exported and restored,
/// so a browser can persist it between sessions.
#[derive(Default)]
pub struct Provider {
    crypto: RustCrypto,
    storage: MemoryStorage,
}

impl OpenMlsProvider for Provider {
    type CryptoProvider = RustCrypto;
    type RandProvider = RustCrypto;
    type StorageProvider = MemoryStorage;

    fn storage(&self) -> &MemoryStorage {
        &self.storage
    }

    fn crypto(&self) -> &RustCrypto {
        &self.crypto
    }

    fn rand(&self) -> &RustCrypto {
        &self.crypto
    }
}

impl Provider {
    pub fn export(&self) -> Vec<(Vec<u8>, Vec<u8>)> {
        let values = self
            .storage
            .values
            .read()
            .unwrap_or_else(|e| e.into_inner());
        values.iter().map(|(k, v)| (k.clone(), v.clone())).collect()
    }

    pub fn import(entries: Vec<(Vec<u8>, Vec<u8>)>) -> Self {
        let provider = Self::default();
        provider
            .storage
            .values
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .extend(entries);
        provider
    }
}

/// A signing key generated before the device has an identity: the public
/// key is registered with the server, which then assigns the identity.
pub struct PendingDevice {
    signer: SignatureKeyPair,
}

impl PendingDevice {
    pub fn generate() -> Result<Self> {
        let signer = SignatureKeyPair::new(CIPHERSUITE.signature_algorithm()).map_err(mls_err)?;
        Ok(Self { signer })
    }

    pub fn public_key(&self) -> &[u8] {
        self.signer.public()
    }

    pub fn into_device(self, identity: &[u8]) -> Result<Device> {
        Device::with_signer(Provider::default(), self.signer, identity)
    }
}

/// One device's MLS identity and key store.
pub struct Device {
    provider: Provider,
    signer: SignatureKeyPair,
    credential: CredentialWithKey,
}

impl Device {
    pub fn new(identity: &[u8]) -> Result<Self> {
        PendingDevice::generate()?.into_device(identity)
    }

    fn with_signer(provider: Provider, signer: SignatureKeyPair, identity: &[u8]) -> Result<Self> {
        signer.store(provider.storage()).map_err(mls_err)?;
        let credential = CredentialWithKey {
            credential: BasicCredential::new(identity.to_vec()).into(),
            signature_key: signer.public().into(),
        };
        Ok(Self {
            provider,
            signer,
            credential,
        })
    }

    /// Rebuilds a device from an exported key store.
    pub fn restore(provider: Provider, identity: &[u8], public_key: &[u8]) -> Result<Self> {
        let signer = SignatureKeyPair::read(
            provider.storage(),
            public_key,
            CIPHERSUITE.signature_algorithm(),
        )
        .ok_or(Error::Malformed("signing key missing from snapshot"))?;
        Self::with_signer(provider, signer, identity)
    }

    pub fn identity(&self) -> &[u8] {
        credential_identity(&self.credential.credential)
    }

    pub fn public_key(&self) -> &[u8] {
        self.signer.public()
    }

    pub fn provider(&self) -> &Provider {
        &self.provider
    }

    /// A fresh single-use key package, as uploaded to the key directory.
    pub fn key_package(&self) -> Result<Vec<u8>> {
        let bundle = KeyPackage::builder()
            .leaf_node_capabilities(channel_capabilities())
            .build(
                CIPHERSUITE,
                &self.provider,
                &self.signer,
                self.credential.clone(),
            )
            .map_err(mls_err)?;
        bundle
            .key_package()
            .tls_serialize_detached()
            .map_err(mls_err)
    }

    /// The identity inside a key package, checked for length only; used to
    /// pre-check a claimed package before it is staged into a group.
    pub fn key_package_identity(&self, bytes: &[u8]) -> Result<Vec<u8>> {
        let package = self.parse_key_package(bytes)?;
        Ok(credential_identity(package.leaf_node().credential()).to_vec())
    }

    pub(crate) fn key_package_signing_key(&self, bytes: &[u8]) -> Result<Vec<u8>> {
        let package = self.parse_key_package(bytes)?;
        Ok(package.leaf_node().signature_key().as_slice().to_vec())
    }

    /// Parses a package and refuses it unless it carries `join.identity`
    /// (audit H1: the package owner chooses the identity bytes).
    fn accept_key_package(&self, join: &JoinPackage<'_>) -> Result<KeyPackage> {
        // The equality check is the fix; the 32-byte shape of that identity is
        // enforced where identities are made (the browser: `makeIdentity`, and
        // the WASM boundary). Native tests and the echo bot may use shorter
        // ids, and they state the expected one explicitly too.
        let package = self.parse_key_package(join.key_package)?;
        if credential_identity(package.leaf_node().credential()) != join.identity {
            return Err(Error::Malformed("key package identity mismatch"));
        }
        Ok(package)
    }

    fn parse_key_package(&self, bytes: &[u8]) -> Result<KeyPackage> {
        // Checked before the library sees the bytes: libcrux 0.0.7 panics on
        // buffers shorter than the hybrid key types it decodes
        // (RUSTSEC-2026-0331, RUSTSEC-2026-0124), and these bytes come from
        // the key directory. A real package is well over 500 bytes.
        if bytes.len() < MIN_KEY_PACKAGE_BYTES {
            return Err(Error::Malformed("key package too short"));
        }
        KeyPackageIn::tls_deserialize_exact(bytes)
            .map_err(mls_err)?
            .validate(self.provider.crypto(), ProtocolVersion::Mls10)
            .map_err(mls_err)
    }
}

fn accept_restricted_package(device: &Device, join: &JoinPackage<'_>) -> Result<KeyPackage> {
    let package = device.accept_key_package(join)?;
    if !package
        .leaf_node()
        .capabilities()
        .extensions()
        .contains(&ExtensionType::Unknown(RESTRICTED_CHANNEL_EXTENSION))
    {
        return Err(Error::Malformed(
            "key package lacks restricted channel capability",
        ));
    }
    Ok(package)
}

fn credential_identity(credential: &Credential) -> &[u8] {
    // Only basic credentials are ever created; others have no identity.
    match credential.credential_type() {
        CredentialType::Basic => credential.serialized_content(),
        _ => &[],
    }
}

/// Output of a membership change: broadcast `commit` to existing members,
/// send `welcome` to the new ones.
pub struct MembershipChange {
    pub commit: Vec<u8>,
    pub welcome: Vec<u8>,
}

/// What an incoming message turned out to be.
#[derive(Debug, PartialEq, Eq)]
pub enum Received {
    Application {
        sender: Vec<u8>,
        data: Vec<u8>,
    },
    /// A commit from another member was applied; the epoch advanced.
    EpochChanged(u64),
    /// A proposal was stored for a later commit (e.g. `sender` is leaving).
    Proposal {
        sender: Vec<u8>,
    },
}

pub struct Conversation {
    group: MlsGroup,
}

impl Conversation {
    pub fn create(device: &Device) -> Result<Self> {
        Self::create_with_classification(device, false)
    }

    pub fn create_restricted(device: &Device, joins: &[JoinPackage<'_>]) -> Result<Self> {
        // Validate before creating persistent MLS state.
        for join in joins {
            accept_restricted_package(device, join)?;
        }
        Self::create_with_classification(device, true)
    }

    fn create_with_classification(device: &Device, restricted: bool) -> Result<Self> {
        let extensions = if restricted {
            Extensions::single(Extension::Unknown(
                RESTRICTED_CHANNEL_EXTENSION,
                UnknownExtension(RESTRICTED_CHANNEL_V1.to_vec()),
            ))
            .map_err(mls_err)?
        } else {
            Extensions::default()
        };
        let config = MlsGroupCreateConfig::builder()
            .capabilities(channel_capabilities())
            .with_group_context_extensions(extensions)
            .ciphersuite(CIPHERSUITE)
            .use_ratchet_tree_extension(true)
            .max_past_epochs(MAX_PAST_EPOCHS)
            .build();
        let group = MlsGroup::new(
            &device.provider,
            &device.signer,
            &config,
            device.credential.clone(),
        )
        .map_err(mls_err)?;
        Ok(Self { group })
    }

    pub fn join(device: &Device, welcome: &[u8]) -> Result<Self> {
        Self::join_checked(device, welcome, None)
    }

    pub(crate) fn join_checked(
        device: &Device,
        welcome: &[u8],
        expected_id: Option<&[u8]>,
    ) -> Result<Self> {
        // Same reason as `parse_key_package`: a welcome is attacker-supplied
        // bytes that reach the HPKE/KEM code.
        if welcome.len() < MIN_WELCOME_BYTES {
            return Err(Error::Malformed("welcome too short"));
        }
        let MlsMessageBodyIn::Welcome(welcome) = MlsMessageIn::tls_deserialize_exact(welcome)
            .map_err(mls_err)?
            .extract()
        else {
            return Err(Error::Malformed("expected a welcome message"));
        };
        let config = MlsGroupJoinConfig::builder()
            .use_ratchet_tree_extension(true)
            .max_past_epochs(MAX_PAST_EPOCHS)
            .build();
        // OpenMLS consumes the matching KeyPackage while staging. Validate on
        // isolated storage first, so altered relay metadata cannot burn it.
        // Restage accepted Welcomes on live storage to retain OpenMLS's normal
        // single-use semantics without replacing unrelated provider entries.
        let isolated = Provider::import(device.provider.export());
        let checked = StagedWelcome::new_from_welcome(&isolated, &config, welcome.clone(), None)
            .map_err(mls_err)?;
        if expected_id.is_some_and(|id| checked.group_context().group_id().as_slice() != id) {
            return Err(Error::Malformed("welcome group id mismatch"));
        }
        restricted_channel(checked.group_context().extensions())?;
        drop(checked);
        drop(isolated);
        let group = StagedWelcome::new_from_welcome(&device.provider, &config, welcome, None)
            .map_err(mls_err)?
            .into_group(&device.provider)
            .map_err(mls_err)?;
        Ok(Self { group })
    }

    pub(crate) fn is_rejoin_source(&self, device: &Device) -> bool {
        // Under the pinned OpenMLS release `Inactive` is persisted only on a
        // commit whose staged public state records self-removal. This is the
        // original device's encrypted local state, not a relay or app flag.
        !self.is_active()
            && matches!(self.is_restricted_channel(), Ok(false))
            && !self.has_pending_commit()
            && !self.group.members().any(|member| {
                credential_identity(&member.credential) == device.identity()
                    || member.signature_key == device.public_key()
            })
    }

    /// Stage a previously user-verified Welcome on an owned, detached client only.
    /// This consumes its KeyPackage and can change storage even on error. The caller
    /// must discard this whole client on failure, and persist it before publishing.
    pub(crate) fn replace_verified_on_detached(
        &self,
        detached: &Device,
        welcome: &[u8],
        epoch: u64,
        package_hash: &[u8; 32],
        verifier: &[u8; IDENTITY_LEN],
        verifier_key_hash: &[u8; 32],
    ) -> Result<Self> {
        if !self.is_rejoin_source(detached) || self.epoch() >= epoch {
            return Err(Error::Malformed("no eligible prior MLS removal"));
        }
        if welcome.len() < MIN_WELCOME_BYTES {
            return Err(Error::Malformed("welcome too short"));
        }
        let MlsMessageBodyIn::Welcome(welcome) = MlsMessageIn::tls_deserialize_exact(welcome)
            .map_err(mls_err)?
            .extract()
        else {
            return Err(Error::Malformed("expected a welcome message"));
        };
        let [secret] = welcome.secrets() else {
            return Err(Error::Malformed("expected a single rejoin recipient"));
        };
        let reference = secret.new_member();
        let bundle: KeyPackageBundle = detached
            .provider
            .storage()
            .key_package(&reference)
            .map_err(mls_err)?
            .ok_or(Error::Malformed("rejoin key package unavailable"))?;
        let package = bundle.key_package();
        let leaf = package.leaf_node();
        if package.last_resort()
            || package
                .hash_ref(detached.provider.crypto())
                .map_err(mls_err)?
                != reference
            || Sha256::digest(package.tls_serialize_detached().map_err(mls_err)?).as_slice()
                != package_hash
            || credential_identity(leaf.credential()) != detached.identity()
            || leaf.signature_key().as_slice() != detached.public_key()
        {
            return Err(Error::Malformed("rejoin key package mismatch"));
        }
        let config = MlsGroupJoinConfig::builder()
            .use_ratchet_tree_extension(true)
            .max_past_epochs(MAX_PAST_EPOCHS)
            .build();
        let staged = StagedWelcome::build_from_welcome(&detached.provider, &config, welcome)
            .map_err(mls_err)?
            .replace_old_group()
            .build()
            .map_err(mls_err)?;
        let context = staged.group_context();
        let sender = staged.welcome_sender().map_err(mls_err)?;
        if context.group_id() != self.group.group_id()
            || context.epoch().as_u64() != epoch
            || restricted_channel(context.extensions())?
            || credential_identity(sender.credential()) != verifier
            || Sha256::digest(sender.signature_key().as_slice()).as_slice() != verifier_key_hash
            || staged
                .members()
                .filter(|member| credential_identity(&member.credential) == detached.identity())
                .map(|member| member.signature_key)
                .collect::<Vec<_>>()
                .as_slice()
                != [detached.public_key().to_vec()]
        {
            return Err(Error::Malformed("verified welcome does not match"));
        }
        // On self-removal OpenMLS can retain old cached proposals. Loading a
        // replacement would load that same queue unless we clear it in the copy.
        detached
            .provider
            .storage()
            .clear_proposal_queue::<GroupId, ProposalRef>(self.group.group_id())
            .map_err(mls_err)?;
        let group = staged.into_group(&detached.provider).map_err(mls_err)?;
        Ok(Self { group })
    }

    /// Reloads a conversation from the device's key store.
    pub fn load(device: &Device, id: &[u8]) -> Result<Option<Self>> {
        let group =
            MlsGroup::load(device.provider.storage(), &GroupId::from_slice(id)).map_err(mls_err)?;
        group
            .map(|group| {
                restricted_channel(group.extensions())?;
                Ok(Self { group })
            })
            .transpose()
    }

    pub fn id(&self) -> Vec<u8> {
        self.group.group_id().as_slice().to_vec()
    }

    pub fn is_restricted_channel(&self) -> Result<bool> {
        restricted_channel(self.group.extensions())
    }

    pub fn epoch(&self) -> u64 {
        self.group.epoch().as_u64()
    }

    pub fn member_count(&self) -> usize {
        self.group.members().count()
    }

    /// Identities of all members, including this device.
    /// (identity, signature public key) of each member, in leaf order.
    pub fn member_keys(&self) -> Vec<(Vec<u8>, Vec<u8>)> {
        self.group
            .members()
            .map(|m| (credential_identity(&m.credential).to_vec(), m.signature_key))
            .collect()
    }

    pub fn member_identities(&self) -> Vec<Vec<u8>> {
        self.group
            .members()
            .map(|m| credential_identity(&m.credential).to_vec())
            .collect()
    }

    /// Adds members and applies the commit at once. Only safe when nobody
    /// else can commit concurrently, e.g. a group no one has joined yet.
    pub fn add_members(
        &mut self,
        device: &Device,
        joins: &[JoinPackage<'_>],
    ) -> Result<MembershipChange> {
        let change = self.stage_add_members(device, joins)?;
        self.merge_pending_commit(device)?;
        Ok(change)
    }

    /// Creates an add-members commit without applying it. Send the commit,
    /// then call [`Self::merge_pending_commit`] if the delivery service
    /// accepts it, or [`Self::clear_pending_commit`] if another commit won
    /// the epoch (docs/03-architecture.md §5.3).
    pub fn stage_add_members(
        &mut self,
        device: &Device,
        joins: &[JoinPackage<'_>],
    ) -> Result<MembershipChange> {
        let key_packages = joins
            .iter()
            .map(|join| {
                if self.is_restricted_channel()? {
                    accept_restricted_package(device, join)
                } else {
                    device.accept_key_package(join)
                }
            })
            .collect::<Result<Vec<_>>>()?;
        let (commit, welcome, _group_info) = self
            .group
            .add_members(&device.provider, &device.signer, &key_packages)
            .map_err(mls_err)?;
        Ok(MembershipChange {
            commit: commit.tls_serialize_detached().map_err(mls_err)?,
            welcome: welcome.tls_serialize_detached().map_err(mls_err)?,
        })
    }

    pub fn has_pending_commit(&self) -> bool {
        self.group.pending_commit().is_some()
    }

    pub fn merge_pending_commit(&mut self, device: &Device) -> Result<()> {
        if let Some(commit) = self.group.pending_commit() {
            validate_marker_transition(
                self.group.extensions(),
                commit.group_context().extensions(),
            )?;
        }
        self.group
            .merge_pending_commit(&device.provider)
            .map_err(mls_err)
    }

    pub fn clear_pending_commit(&mut self, device: &Device) -> Result<()> {
        self.group
            .clear_pending_commit(device.provider.storage())
            .map_err(mls_err)
    }

    /// Stages a commit removing every member whose identity starts with
    /// one of `prefixes` (an account id covers all of its devices).
    pub fn stage_remove_members(&mut self, device: &Device, prefixes: &[&[u8]]) -> Result<Vec<u8>> {
        let leaves: Vec<LeafNodeIndex> = self
            .group
            .members()
            .filter(|m| {
                let id = credential_identity(&m.credential);
                prefixes.iter().any(|p| !p.is_empty() && id.starts_with(p))
            })
            .map(|m| m.index)
            .collect();
        if leaves.is_empty() {
            return Err(Error::Malformed("no matching members to remove"));
        }
        let (commit, _welcome, _group_info) = self
            .group
            .remove_members(&device.provider, &device.signer, &leaves)
            .map_err(mls_err)?;
        commit.tls_serialize_detached().map_err(mls_err)
    }

    /// A proposal to remove this device; another member commits it.
    pub fn leave(&mut self, device: &Device) -> Result<Vec<u8>> {
        self.group
            .leave_group(&device.provider, &device.signer)
            .map_err(mls_err)?
            .tls_serialize_detached()
            .map_err(mls_err)
    }

    pub fn has_pending_proposals(&self) -> bool {
        self.group.has_pending_proposals()
    }

    /// Stages only authenticated self-removal proposals, including proposals
    /// restored from storage by older clients.
    pub fn stage_commit_proposals(&mut self, device: &Device) -> Result<Vec<u8>> {
        if !self.group.proposal_store().proposals().all(is_self_removal) {
            return Err(Error::Malformed("unexpected pending MLS proposal"));
        }
        let (commit, _welcome, _group_info) = self
            .group
            .commit_to_pending_proposals(&device.provider, &device.signer)
            .map_err(mls_err)?;
        commit.tls_serialize_detached().map_err(mls_err)
    }

    /// False once this device has been removed from the group.
    pub fn is_active(&self) -> bool {
        self.group.is_active()
    }

    /// Rotates this device's leaf key (post-compromise security).
    pub fn self_update(&mut self, device: &Device) -> Result<Vec<u8>> {
        let bundle = self
            .group
            .self_update(
                &device.provider,
                &device.signer,
                LeafNodeParameters::default(),
            )
            .map_err(mls_err)?;
        self.merge_pending_commit(device)?;
        bundle.commit().tls_serialize_detached().map_err(mls_err)
    }

    pub fn encrypt(&mut self, device: &Device, plaintext: &[u8]) -> Result<Vec<u8>> {
        self.group
            .create_message(&device.provider, &device.signer, plaintext)
            .map_err(mls_err)?
            .tls_serialize_detached()
            .map_err(mls_err)
    }

    pub fn receive(&mut self, device: &Device, message: &[u8]) -> Result<Received> {
        self.receive_with_epoch(device, message)
            .map(|(received, _)| received)
    }

    /// Read the unauthenticated MLS header only to decide whether to defer.
    /// A match does not authorize processing, persistence or acknowledgement.
    pub(crate) fn has_future_header(&self, bytes: &[u8]) -> bool {
        self.unauthenticated_header_epoch(bytes)
            .is_some_and(|epoch| epoch > self.epoch())
    }

    pub(crate) fn unauthenticated_header_epoch(&self, bytes: &[u8]) -> Option<u64> {
        let message = MlsMessageIn::tls_deserialize_exact(bytes)
            .ok()?
            .try_into_protocol_message()
            .ok()?;
        (message.group_id() == self.group.group_id()).then(|| message.epoch().as_u64())
    }

    /// Epoch of the successfully authenticated MLS message, not relay metadata.
    pub(crate) fn receive_with_epoch(
        &mut self,
        device: &Device,
        message: &[u8],
    ) -> Result<(Received, u64)> {
        let message = MlsMessageIn::tls_deserialize_exact(message)
            .map_err(mls_err)?
            .try_into_protocol_message()
            .map_err(mls_err)?;
        let processed = self
            .group
            .process_message(&device.provider, message)
            .map_err(mls_err)?;
        let sender = credential_identity(processed.credential()).to_vec();
        let epoch = processed.epoch().as_u64();
        let received = match processed.into_content() {
            ProcessedMessageContent::ApplicationMessage(app) => Received::Application {
                sender,
                data: app.into_bytes(),
            },
            ProcessedMessageContent::StagedCommitMessage(commit) => {
                validate_marker_transition(
                    self.group.extensions(),
                    commit.group_context().extensions(),
                )?;
                self.group
                    .merge_staged_commit(&device.provider, *commit)
                    .map_err(mls_err)?;
                Received::EpochChanged(self.epoch())
            }
            ProcessedMessageContent::ProposalMessage(proposal) => {
                // The app treats every proposal as a voluntary departure. Do
                // not queue another type or a removal of a different leaf.
                if !is_self_removal(&proposal) {
                    return Err(Error::Malformed("expected self-removal proposal"));
                }
                self.group
                    .store_pending_proposal(device.provider.storage(), *proposal)
                    .map_err(mls_err)?;
                Received::Proposal { sender }
            }
            // Only members propose in this app; ignore external joins.
            ProcessedMessageContent::ExternalJoinProposalMessage(_) => {
                Received::Proposal { sender }
            }
        };
        Ok((received, epoch))
    }

    /// Every member's identity with its leaf index (the SFrame sender index).
    pub fn member_leaves(&self) -> Vec<(Vec<u8>, u32)> {
        self.group
            .members()
            .map(|m| (credential_identity(&m.credential).to_vec(), m.index.u32()))
            .collect()
    }

    pub fn own_leaf(&self) -> u32 {
        self.group.own_leaf_index().u32()
    }

    /// Per-call SFrame base key, bound to the current epoch.
    pub fn export_call_key(&self, device: &Device, call_id: &[u8]) -> Result<Vec<u8>> {
        self.group
            .export_secret(device.provider.crypto(), CALL_KEY_LABEL, call_id, 32)
            .map_err(mls_err)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn marker(bytes: &[u8]) -> Extensions<GroupContext> {
        Extensions::single(Extension::Unknown(
            RESTRICTED_CHANNEL_EXTENSION,
            UnknownExtension(bytes.to_vec()),
        ))
        .unwrap()
    }

    #[test]
    fn restricted_marker_survives_welcome_membership_and_reload() {
        let alice = Device::new(b"alice").unwrap();
        let bob = Device::new(b"bob").unwrap();
        let kp = bob.key_package().unwrap();
        let joins = [JoinPackage::of(&bob, &kp)];
        let mut conv = Conversation::create_restricted(&alice, &joins).unwrap();
        assert!(conv.is_restricted_channel().unwrap());
        let welcome = conv.add_members(&alice, &joins).unwrap().welcome;
        let mut joined = Conversation::join_checked(&bob, &welcome, Some(&conv.id())).unwrap();
        assert!(joined.is_restricted_channel().unwrap());
        let carol = Device::new(b"carol").unwrap();
        let kp = carol.key_package().unwrap();
        let added = conv
            .stage_add_members(&alice, &[JoinPackage::of(&carol, &kp)])
            .unwrap();
        conv.merge_pending_commit(&alice).unwrap();
        joined.receive(&bob, &added.commit).unwrap();
        assert!(joined.is_restricted_channel().unwrap());
        let update = conv.self_update(&alice).unwrap();
        joined.receive(&bob, &update).unwrap();
        assert!(joined.is_restricted_channel().unwrap());
        let remove = conv.stage_remove_members(&alice, &[b"carol"]).unwrap();
        conv.merge_pending_commit(&alice).unwrap();
        joined.receive(&bob, &remove).unwrap();
        assert!(joined.is_restricted_channel().unwrap());
        assert_eq!(joined.member_count(), 2);
        assert!(
            Conversation::load(&bob, &conv.id())
                .unwrap()
                .unwrap()
                .is_restricted_channel()
                .unwrap()
        );
        assert!(
            !Conversation::create(&alice)
                .unwrap()
                .is_restricted_channel()
                .unwrap()
        );
    }

    #[test]
    fn restricted_creation_and_add_refuse_incapable_packages() {
        let alice = Device::new(b"alice").unwrap();
        let bob = Device::new(b"bob").unwrap();
        // Model a legacy client that does not advertise the private extension.
        let kp = KeyPackage::builder()
            .build(
                CIPHERSUITE,
                &bob.provider,
                &bob.signer,
                bob.credential.clone(),
            )
            .unwrap()
            .key_package()
            .tls_serialize_detached()
            .unwrap();
        let joins = [JoinPackage::of(&bob, &kp)];
        let before = alice.provider.export().len();
        assert!(Conversation::create_restricted(&alice, &joins).is_err());
        assert_eq!(alice.provider.export().len(), before);
        let mut marked = Conversation::create_restricted(&alice, &[]).unwrap();
        assert!(marked.stage_add_members(&alice, &joins).is_err());
        assert!(!marked.has_pending_commit());
        assert_eq!(marked.member_count(), 1);
        // Legacy packages remain valid for ordinary groups.
        Conversation::create(&alice)
            .unwrap()
            .add_members(&alice, &joins)
            .unwrap();
    }

    #[test]
    fn malformed_and_unsupported_markers_are_rejected() {
        for bytes in [&[][..], &[0][..], &[2][..], &[1, 0][..]] {
            assert!(restricted_channel(&marker(bytes)).is_err());
            assert!(validate_marker_transition(&marker(&[1]), &marker(bytes)).is_err());
        }
        assert!(validate_marker_transition(&marker(&[1]), &Extensions::default()).is_err());
        assert!(validate_marker_transition(&Extensions::default(), &marker(&[1])).is_err());
    }

    #[test]
    fn authenticated_marker_changes_are_rejected_before_merge() {
        for bytes in [None, Some(&[2][..]), Some(&[1, 0][..])] {
            let mut next = bytes.map(marker).unwrap_or_default();
            let expected = if bytes.is_some() {
                // OpenMLS requires a private extension in an update to also
                // appear in RequiredCapabilities before it can stage the commit.
                next.add(Extension::RequiredCapabilities(
                    RequiredCapabilitiesExtension::new(
                        &[ExtensionType::Unknown(RESTRICTED_CHANNEL_EXTENSION)],
                        &[],
                        &[],
                    ),
                ))
                .unwrap();
                "unsupported restricted channel marker"
            } else {
                "restricted channel marker changed"
            };
            let alice = Device::new(b"alice").unwrap();
            let bob = Device::new(b"bob").unwrap();
            let kp = bob.key_package().unwrap();
            let joins = [JoinPackage::of(&bob, &kp)];
            let mut conv = Conversation::create_restricted(&alice, &joins).unwrap();
            let welcome = conv.add_members(&alice, &joins).unwrap().welcome;
            let mut joined = Conversation::join(&bob, &welcome).unwrap();
            let epoch = joined.epoch();
            let (commit, _, _) = conv
                .group
                .update_group_context_extensions(&alice.provider, next, &alice.signer)
                .unwrap();
            assert!(matches!(
                conv.merge_pending_commit(&alice),
                Err(Error::Malformed(reason)) if reason == expected
            ));
            assert!(matches!(
                joined.receive(&bob, &commit.tls_serialize_detached().unwrap()),
                Err(Error::Malformed(reason)) if reason == expected
            ));
            assert_eq!(joined.epoch(), epoch);
            assert_eq!(joined.member_count(), 2);
            assert!(joined.is_restricted_channel().unwrap());
            assert_eq!(
                Conversation::load(&bob, &joined.id())
                    .unwrap()
                    .unwrap()
                    .epoch(),
                epoch
            );
            conv.clear_pending_commit(&alice).unwrap();
            let message = conv.encrypt(&alice, b"still valid").unwrap();
            assert!(matches!(
                joined.receive(&bob, &message).unwrap(),
                Received::Application { .. }
            ));
        }
    }

    #[test]
    fn unsupported_welcome_marker_is_not_installed() {
        let alice = Device::new(b"alice").unwrap();
        let bob = Device::new(b"bob").unwrap();
        let kp = bob.key_package().unwrap();
        let config = MlsGroupCreateConfig::builder()
            .ciphersuite(CIPHERSUITE)
            .use_ratchet_tree_extension(true)
            .capabilities(channel_capabilities())
            .with_group_context_extensions(marker(&[2]))
            .build();
        let mut group = MlsGroup::new(
            &alice.provider,
            &alice.signer,
            &config,
            alice.credential.clone(),
        )
        .unwrap();
        let package = alice
            .accept_key_package(&JoinPackage::of(&bob, &kp))
            .unwrap();
        let (_, welcome, _) = group
            .add_members(&alice.provider, &alice.signer, &[package])
            .unwrap();
        let id = group.group_id().as_slice().to_vec();
        assert!(
            Conversation::join_checked(&bob, &welcome.tls_serialize_detached().unwrap(), Some(&id))
                .is_err()
        );
        assert!(Conversation::load(&bob, &id).unwrap().is_none());
    }

    #[test]
    fn welcome_outer_id_must_match_before_install() {
        let alice = Device::new(b"alice").unwrap();
        let bob = Device::new(b"bob").unwrap();
        let kp = bob.key_package().unwrap();
        let mut conv = Conversation::create(&alice).unwrap();
        let welcome = conv
            .add_members(&alice, &[JoinPackage::of(&bob, &kp)])
            .unwrap()
            .welcome;
        assert!(Conversation::join_checked(&bob, &welcome, Some(b"wrong")).is_err());
        assert!(Conversation::load(&bob, &conv.id()).unwrap().is_none());
        let joined = Conversation::join_checked(&bob, &welcome, Some(&conv.id())).unwrap();
        assert_eq!(joined.id(), conv.id());
        assert!(Conversation::join_checked(&bob, &welcome, Some(&conv.id())).is_err());
    }

    #[test]
    fn a_package_must_carry_the_identity_its_owner_was_asked_for() {
        // Audit H1: the key directory hands out packages that their uploader
        // chose, so a package can carry any identity bytes. Staging an add
        // refuses it unless the identity is the one the caller expected.
        let alice = Device::new(b"alice").unwrap();
        let mallory = Device::new(b"mallory").unwrap();
        let mut conversation = Conversation::create(&alice).unwrap();
        let package = mallory.key_package().unwrap();

        // Claiming to be Carol.
        let forged = JoinPackage {
            identity: b"carol",
            key_package: &package,
        };
        assert!(conversation.add_members(&alice, &[forged]).is_err());
        assert_eq!(conversation.member_count(), 1);

        // The same package with Mallory's real identity is accepted.
        assert_eq!(
            mallory.key_package_identity(&package).unwrap(),
            mallory.identity()
        );
        conversation
            .add_members(&alice, &[JoinPackage::of(&mallory, &package)])
            .unwrap();
        assert_eq!(conversation.member_count(), 2);
    }

    #[test]
    fn short_server_bytes_are_rejected_before_the_library_sees_them() {
        // Key packages, welcomes and their HPKE/KEM contents come from the
        // server. Too-short buffers must be an error, never a panic in the
        // dependency's decode paths (RUSTSEC-2026-0331, -0124).
        let alice = Device::new(b"alice").unwrap();
        let mut conversation = Conversation::create(&alice).unwrap();
        let nobody = Device::new(b"nobody").unwrap();
        let empty: &[u8] = &[];
        let short: &[u8] = &[0u8; 16];
        let almost: &[u8] = &[1u8; 127];
        assert!(
            conversation
                .stage_add_members(&alice, &[JoinPackage::of(&nobody, empty)])
                .is_err()
        );
        assert!(
            conversation
                .stage_add_members(&alice, &[JoinPackage::of(&nobody, short)])
                .is_err()
        );
        assert!(
            conversation
                .add_members(&alice, &[JoinPackage::of(&nobody, almost)])
                .is_err()
        );
        assert!(Conversation::join(&alice, &[]).is_err());
        assert!(Conversation::join(&alice, &[0u8; 63]).is_err());
        // A real package and welcome still work.
        let bob = Device::new(b"bob").unwrap();
        let package = bob.key_package().unwrap();
        assert!(package.len() > MIN_KEY_PACKAGE_BYTES);
        let change = conversation
            .add_members(&alice, &[JoinPackage::of(&bob, &package)])
            .unwrap();
        assert!(Conversation::join(&bob, &change.welcome).is_ok());
    }

    fn app(sender: &[u8], data: &[u8]) -> Received {
        Received::Application {
            sender: sender.to_vec(),
            data: data.to_vec(),
        }
    }

    fn pair() -> (Device, Conversation, Device, Conversation) {
        let alice = Device::new(b"alice").unwrap();
        let bob = Device::new(b"bob").unwrap();
        let mut a = Conversation::create(&alice).unwrap();
        let bob_package = bob.key_package().unwrap();
        let change = a
            .add_members(&alice, &[JoinPackage::of(&bob, &bob_package)])
            .unwrap();
        let b = Conversation::join(&bob, &change.welcome).unwrap();
        (alice, a, bob, b)
    }

    #[test]
    fn two_devices_exchange_messages() {
        let (alice, mut a, bob, mut b) = pair();
        assert_eq!(a.id(), b.id());
        assert_eq!(a.epoch(), b.epoch());

        let ct = a.encrypt(&alice, b"hello bob").unwrap();
        assert_eq!(b.receive(&bob, &ct).unwrap(), app(b"alice", b"hello bob"));
        let ct = b.encrypt(&bob, b"hi alice").unwrap();
        assert_eq!(a.receive(&alice, &ct).unwrap(), app(b"bob", b"hi alice"));

        assert_eq!(
            a.export_call_key(&alice, b"call-1").unwrap(),
            b.export_call_key(&bob, b"call-1").unwrap(),
        );
        let mut members = b.member_identities();
        members.sort();
        assert_eq!(members, vec![b"alice".to_vec(), b"bob".to_vec()]);
    }

    #[test]
    fn self_update_advances_epoch_for_everyone() {
        let (alice, mut a, bob, mut b) = pair();
        let old_key = a.export_call_key(&alice, b"c").unwrap();
        let commit = b.self_update(&bob).unwrap();
        assert_eq!(
            a.receive(&alice, &commit).unwrap(),
            Received::EpochChanged(b.epoch())
        );
        assert_ne!(a.export_call_key(&alice, b"c").unwrap(), old_key);
    }

    #[test]
    fn fifty_member_group() {
        let creator = Device::new(b"creator").unwrap();
        let others: Vec<Device> = (1..50)
            .map(|i| Device::new(format!("m{i}").as_bytes()).unwrap())
            .collect();
        let kps: Vec<Vec<u8>> = others.iter().map(|d| d.key_package().unwrap()).collect();
        let joins: Vec<JoinPackage<'_>> = others
            .iter()
            .zip(&kps)
            .map(|(device, package)| JoinPackage::of(device, package))
            .collect();

        let mut conv = Conversation::create(&creator).unwrap();
        let change = conv.add_members(&creator, &joins).unwrap();
        assert_eq!(conv.member_count(), 50);

        let mut last = Conversation::join(&others[48], &change.welcome).unwrap();
        let ct = conv.encrypt(&creator, b"to all").unwrap();
        assert_eq!(
            last.receive(&others[48], &ct).unwrap(),
            app(b"creator", b"to all")
        );
    }

    #[test]
    fn device_and_conversation_survive_export_and_import() {
        let (alice, mut a, bob, b) = pair();
        let id = b.id();
        let epoch = b.epoch();
        let public_key = bob.public_key().to_vec();
        let stored = bob.provider().export();
        drop((bob, b));

        let bob = Device::restore(Provider::import(stored), b"bob", &public_key).unwrap();
        assert_eq!(bob.identity(), b"bob");
        let mut b = Conversation::load(&bob, &id)
            .unwrap()
            .expect("conversation restored");
        assert_eq!(b.epoch(), epoch);
        let ct = a.encrypt(&alice, b"after restart").unwrap();
        assert_eq!(
            b.receive(&bob, &ct).unwrap(),
            app(b"alice", b"after restart")
        );
    }

    #[test]
    fn staged_commit_applies_only_when_merged() {
        let (alice, mut a, bob, mut b) = pair();
        let carol = Device::new(b"carol").unwrap();
        let epoch = a.epoch();

        // Rejected by the delivery service: discard, nothing changes.
        let carol_package = carol.key_package().unwrap();
        a.stage_add_members(&alice, &[JoinPackage::of(&carol, &carol_package)])
            .unwrap();
        assert!(a.has_pending_commit());
        a.clear_pending_commit(&alice).unwrap();
        assert!(!a.has_pending_commit());
        assert_eq!((a.epoch(), a.member_count()), (epoch, 2));

        // Accepted: merge locally; Bob applies the same commit.
        let change = a
            .stage_add_members(&alice, &[JoinPackage::of(&carol, &carol_package)])
            .unwrap();
        a.merge_pending_commit(&alice).unwrap();
        assert_eq!(
            b.receive(&bob, &change.commit).unwrap(),
            Received::EpochChanged(a.epoch())
        );
        let mut c = Conversation::join(&carol, &change.welcome).unwrap();
        assert_eq!(b.member_count(), 3);
        let ct = b.encrypt(&bob, b"hi carol").unwrap();
        assert_eq!(c.receive(&carol, &ct).unwrap(), app(b"bob", b"hi carol"));
        let ct = c.encrypt(&carol, b"hi all").unwrap();
        assert_eq!(a.receive(&alice, &ct).unwrap(), app(b"carol", b"hi all"));
    }

    #[test]
    fn message_from_the_previous_epoch_still_decrypts() {
        let (alice, mut a, bob, mut b) = pair();
        let in_flight = b.encrypt(&bob, b"sent before the commit").unwrap();
        let commit = a.self_update(&alice).unwrap();
        b.receive(&bob, &commit).unwrap();
        assert_eq!(
            a.receive(&alice, &in_flight).unwrap(),
            app(b"bob", b"sent before the commit")
        );
    }

    #[test]
    fn remove_and_leave() {
        let alice = Device::new(b"alice-1").unwrap();
        let bob = Device::new(b"bob-1").unwrap();
        let bob2 = Device::new(b"bob-2").unwrap();
        let carol = Device::new(b"carol-1").unwrap();
        let mut a = Conversation::create(&alice).unwrap();
        let kps: Vec<Vec<u8>> = [&bob, &bob2, &carol]
            .iter()
            .map(|d| d.key_package().unwrap())
            .collect();
        let joins: Vec<JoinPackage<'_>> = [&bob, &bob2, &carol]
            .iter()
            .zip(&kps)
            .map(|(device, package)| JoinPackage::of(device, package))
            .collect();
        let change = a.add_members(&alice, &joins).unwrap();
        let mut b = Conversation::join(&bob, &change.welcome).unwrap();
        let mut c = Conversation::join(&carol, &change.welcome).unwrap();

        // Removing "bob" removes both of his devices.
        let commit = a.stage_remove_members(&alice, &[b"bob"]).unwrap();
        a.merge_pending_commit(&alice).unwrap();
        assert_eq!(a.member_count(), 2);
        assert!(matches!(
            b.receive(&bob, &commit).unwrap(),
            Received::EpochChanged(_)
        ));
        assert!(!b.is_active(), "bob was removed");
        c.receive(&carol, &commit).unwrap();
        assert!(a.stage_remove_members(&alice, &[b"nobody"]).is_err());

        // Carol leaves: her proposal is committed by Alice.
        let proposal = c.leave(&carol).unwrap();
        assert_eq!(
            a.receive(&alice, &proposal).unwrap(),
            Received::Proposal {
                sender: b"carol-1".to_vec()
            }
        );
        assert!(a.has_pending_proposals());
        let commit = a.stage_commit_proposals(&alice).unwrap();
        a.merge_pending_commit(&alice).unwrap();
        assert_eq!(a.member_count(), 1);
        c.receive(&carol, &commit).unwrap();
        assert!(!c.is_active(), "carol has left");
    }

    #[test]
    fn rejects_removal_proposed_by_another_member() {
        let alice = Device::new(b"alice").unwrap();
        let bob = Device::new(b"bob").unwrap();
        let carol = Device::new(b"carol").unwrap();
        let mut a = Conversation::create(&alice).unwrap();
        let bob_kp = bob.key_package().unwrap();
        let carol_kp = carol.key_package().unwrap();
        let change = a
            .add_members(
                &alice,
                &[
                    JoinPackage::of(&bob, &bob_kp),
                    JoinPackage::of(&carol, &carol_kp),
                ],
            )
            .unwrap();
        let mut b = Conversation::join(&bob, &change.welcome).unwrap();
        let mut c = Conversation::join(&carol, &change.welcome).unwrap();

        let carol_leaf = b
            .group
            .members()
            .find(|m| credential_identity(&m.credential) == b"carol")
            .unwrap()
            .index;
        let (forged, _) = b
            .group
            .propose_remove_member(&bob.provider, &bob.signer, carol_leaf)
            .unwrap();
        let forged = forged.tls_serialize_detached().unwrap();
        assert!(a.receive(&alice, &forged).is_err());
        assert!(!a.has_pending_proposals());

        // A rejected proposal must not prevent a later genuine departure.
        let leave = c.leave(&carol).unwrap();
        assert!(matches!(
            a.receive(&alice, &leave),
            Ok(Received::Proposal { .. })
        ));
        let commit = a.stage_commit_proposals(&alice).unwrap();
        a.merge_pending_commit(&alice).unwrap();
        c.receive(&carol, &commit).unwrap();
        assert!(!c.is_active());
        assert_eq!(a.member_count(), 2);
    }

    #[test]
    fn rejects_garbage() {
        let alice = Device::new(b"alice").unwrap();
        assert!(Conversation::join(&alice, b"not mls").is_err());
        let mut conv = Conversation::create(&alice).unwrap();
        assert!(conv.receive(&alice, &[0u8; 8]).is_err());
    }
}
