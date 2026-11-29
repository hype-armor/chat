//! Offline mechanics only. This module does not exist in production builds.
//! Fixture authority and fresh fixture signing keys are not a provisioning protocol.

use super::*;
use crate::presence;
use chat_proto::v1::PresenceEvent;
use openmls::prelude::tls_codec::Serialize as _;
use prost::Message;
use serde::{Deserialize, Serialize};

const PURPOSE: u16 = 0xff02;
const PROFILE: &[u8] = b"presence-offline-proof-v1";
const SNAPSHOT_DOMAIN: &[u8] = b"presence-offline-proof-v1\0";

fn capabilities() -> Capabilities {
    Capabilities::builder()
        .extensions(vec![ExtensionType::Unknown(PURPOSE)])
        .build()
}

/// Supplied only by native fixtures. This is not current server authority.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct FixtureAuthorization {
    direct: Vec<u8>,
    child: Vec<u8>,
    sender: Vec<u8>,
    recipient: Vec<u8>,
    grant: u64,
    replacement: u64,
    members: Vec<Vec<u8>>,
}

impl FixtureAuthorization {
    fn validate(&self, device: &Device, group: &Conversation) -> Result<()> {
        let canonical = |ids: &[Vec<u8>]| -> Result<Vec<Vec<u8>>> {
            let mut ids = ids.to_vec();
            ids.sort();
            if ids.is_empty()
                || ids.iter().any(|id| id.len() != IDENTITY_LEN)
                || ids.windows(2).any(|pair| pair[0] == pair[1])
            {
                return Err(Error::Malformed("invalid fixture roster"));
            }
            Ok(ids)
        };
        let expected = canonical(&self.members)?;
        if self.direct.len() != 16
            || self.child.len() != 16
            || self.direct == self.child
            || self.child != group.id()
            || self.sender.len() != IDENTITY_LEN
            || self.recipient.len() != 16
            || self.sender[..16] == self.recipient
            || self.grant == 0
            || self.replacement == 0
            || !self.members.iter().any(|id| id == &self.sender)
            || !self.members.iter().any(|id| id == device.identity())
            || !self.members.iter().any(|id| id[..16] == self.recipient)
            || self.members.iter().any(|id| {
                id.len() != IDENTITY_LEN
                    || (id[..16] != self.sender[..16] && id[..16] != self.recipient)
            })
            || expected != canonical(&group.member_identities())?
        {
            return Err(Error::Malformed("fixture authorization mismatch"));
        }
        Ok(())
    }
}

/// No send, receive, or usable-group snapshot API exists on this candidate type.
struct Candidate {
    device: Device,
    group: Conversation,
}

impl Candidate {
    fn create(identity: &[u8], joins: &[JoinPackage<'_>]) -> Result<Self> {
        let device = Device::new(identity)?;
        for join in joins {
            let package = device.accept_key_package(join)?;
            if !package
                .leaf_node()
                .capabilities()
                .extensions()
                .contains(&ExtensionType::Unknown(PURPOSE))
            {
                return Err(Error::Malformed("missing proof purpose capability"));
            }
        }
        let extensions = Extensions::single(Extension::Unknown(
            PURPOSE,
            UnknownExtension(PROFILE.to_vec()),
        ))
        .map_err(mls_err)?;
        let config = MlsGroupCreateConfig::builder()
            .capabilities(capabilities())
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
        Ok(Self {
            device,
            group: Conversation { group },
        })
    }

    fn join(device: Device, welcome: &[u8]) -> Result<Self> {
        // This fixture-owned device cannot contain ordinary chat state.
        let group = Conversation::join(&device, welcome)?;
        let candidate = Self { device, group };
        candidate.check_profile()?;
        Ok(candidate)
    }

    fn check_profile(&self) -> Result<()> {
        if self.group.is_restricted_channel()?
            || self
                .group
                .group
                .extensions()
                .unknown(PURPOSE)
                .map(|v| v.0.as_slice())
                != Some(PROFILE)
        {
            return Err(Error::Malformed("not a proof presence context"));
        }
        Ok(())
    }

    fn authorize(self, fixture: FixtureAuthorization) -> Result<PresenceContext> {
        self.check_profile()?;
        fixture.validate(&self.device, &self.group)?;
        Ok(PresenceContext {
            candidate: self,
            fixture,
            invalid: false,
        })
    }
}

struct PresenceContext {
    candidate: Candidate,
    fixture: FixtureAuthorization,
    invalid: bool,
}

#[derive(Serialize, Deserialize)]
struct ProofSnapshot {
    identity: Vec<u8>,
    public_key: Vec<u8>,
    storage: Vec<(Vec<u8>, Vec<u8>)>,
    fixture: FixtureAuthorization,
    invalid: bool,
}

impl PresenceContext {
    fn check(&self) -> Result<()> {
        if self.invalid {
            return Err(Error::Malformed("invalid proof context"));
        }
        self.candidate.check_profile()?;
        self.fixture
            .validate(&self.candidate.device, &self.candidate.group)
    }

    fn encrypt(&mut self, event: &PresenceEvent, now: u64) -> Result<Vec<u8>> {
        self.check()?;
        if self.candidate.device.identity() != self.fixture.sender
            || !presence::valid_event(
                event,
                &self.fixture.sender,
                &self.fixture.members,
                &self.fixture.child,
                &self.fixture.recipient,
                self.fixture.grant,
                now,
            )
        {
            return Err(Error::Malformed("invalid proof event"));
        }
        self.candidate
            .group
            .encrypt(&self.candidate.device, &event.encode_to_vec())
    }

    fn receive(&mut self, bytes: &[u8], now: u64) -> Result<Option<PresenceEvent>> {
        self.check()?;
        let received = self.candidate.group.receive(&self.candidate.device, bytes);
        if self.check().is_err() {
            self.invalid = true;
            return Err(Error::Malformed("proof authorization changed"));
        }
        let Received::Application { sender, data } = received? else {
            return Ok(None);
        };
        let Ok(event) = PresenceEvent::decode(data.as_slice()) else {
            return Ok(None);
        };
        if sender != self.fixture.sender
            || !presence::valid_event(
                &event,
                &sender,
                &self.candidate.group.member_identities(),
                &self.fixture.child,
                &self.fixture.recipient,
                self.fixture.grant,
                now,
            )
        {
            return Ok(None);
        }
        Ok(Some(event))
    }

    fn snapshot(&self) -> Result<Vec<u8>> {
        let snapshot = ProofSnapshot {
            identity: self.candidate.device.identity().to_vec(),
            public_key: self.candidate.device.public_key().to_vec(),
            storage: self.candidate.device.provider().export(),
            fixture: self.fixture.clone(),
            invalid: self.invalid,
        };
        let mut bytes = SNAPSHOT_DOMAIN.to_vec();
        bytes.extend(
            postcard::to_allocvec(&snapshot).map_err(|_| Error::Malformed("proof snapshot"))?,
        );
        Ok(bytes)
    }

    fn restore(bytes: &[u8], current_fixture: &FixtureAuthorization) -> Result<Self> {
        let bytes = bytes
            .strip_prefix(SNAPSHOT_DOMAIN)
            .ok_or(Error::Malformed("proof snapshot domain"))?;
        let snapshot: ProofSnapshot =
            postcard::from_bytes(bytes).map_err(|_| Error::Malformed("proof snapshot"))?;
        if snapshot.invalid || &snapshot.fixture != current_fixture {
            return Err(Error::Malformed("stale proof authorization"));
        }
        let device = Device::restore(
            Provider::import(snapshot.storage),
            &snapshot.identity,
            &snapshot.public_key,
        )?;
        let group = Conversation::load(&device, &snapshot.fixture.child)?
            .ok_or(Error::Malformed("proof group missing"))?;
        Candidate { device, group }.authorize(snapshot.fixture)
    }
}

fn fixture_device(identity: &[u8]) -> Device {
    Device::new(identity).unwrap()
}

fn fixture_package(device: &Device) -> Vec<u8> {
    KeyPackage::builder()
        .leaf_node_capabilities(capabilities())
        .build(
            CIPHERSUITE,
            &device.provider,
            &device.signer,
            device.credential.clone(),
        )
        .unwrap()
        .key_package()
        .tls_serialize_detached()
        .unwrap()
}

const ALICE: [u8; 32] = [1; 32];
const BOB: [u8; 32] = [2; 32];
const BOB_LINKED: [u8; 32] = [
    2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3,
];

fn setup(direct: &[u8]) -> (PresenceContext, PresenceContext, PresenceContext) {
    let bob = fixture_device(&BOB);
    let linked = fixture_device(&BOB_LINKED);
    let bob_key = fixture_package(&bob);
    let linked_key = fixture_package(&linked);
    let joins = [
        JoinPackage {
            identity: &BOB,
            key_package: &bob_key,
        },
        JoinPackage {
            identity: &BOB_LINKED,
            key_package: &linked_key,
        },
    ];
    let mut alice = Candidate::create(&ALICE, &joins).unwrap();
    let welcome = alice
        .group
        .add_members(&alice.device, &joins)
        .unwrap()
        .welcome;
    let fixture = FixtureAuthorization {
        direct: direct.to_vec(),
        child: alice.group.id(),
        sender: ALICE.to_vec(),
        recipient: BOB[..16].to_vec(),
        grant: 7,
        replacement: 1,
        members: vec![ALICE.to_vec(), BOB.to_vec(), BOB_LINKED.to_vec()],
    };
    (
        alice.authorize(fixture.clone()).unwrap(),
        Candidate::join(bob, &welcome)
            .unwrap()
            .authorize(fixture.clone())
            .unwrap(),
        Candidate::join(linked, &welcome)
            .unwrap()
            .authorize(fixture)
            .unwrap(),
    )
}

fn event(context: &PresenceContext) -> PresenceEvent {
    PresenceEvent {
        conversation_id: context.fixture.child.clone(),
        recipient_account: BOB[..16].to_vec(),
        consent_generation: 7,
        state: chat_proto::v1::presence_event::State::Online as i32,
        sent_at_ms: 1000,
        expires_at_ms: 61000,
    }
}

#[test]
fn typed_context_loss_and_restore_leave_chat_unchanged() {
    use crate::client::{Client, Event};
    use chat_proto::v1::{Content, Text, content};
    let mut alice_chat = Client::new(fixture_device(&ALICE));
    let mut bob_chat = Client::new(fixture_device(&BOB));
    let mut linked_chat = Client::new(fixture_device(&BOB_LINKED));
    let bob_key = bob_chat.key_packages(1).unwrap().remove(0);
    let linked_key = linked_chat.key_packages(1).unwrap().remove(0);
    let started = alice_chat
        .start_conversation(
            &[
                JoinPackage {
                    identity: &BOB,
                    key_package: &bob_key,
                },
                JoinPackage {
                    identity: &BOB_LINKED,
                    key_package: &linked_key,
                },
            ],
            vec![1],
        )
        .unwrap();
    bob_chat.receive(&started.welcome).unwrap();
    linked_chat.receive(&started.welcome).unwrap();
    let content = Content {
        sent_at_ms: 1000,
        body: Some(content::Body::Text(Text {
            body: "ordinary".into(),
        })),
        reply_to: None,
        reply_to_hash: None,
    };
    let held = alice_chat
        .send(&started.conversation_id, &content, vec![2])
        .unwrap();
    let snapshots = [
        alice_chat.snapshot().unwrap(),
        bob_chat.snapshot().unwrap(),
        linked_chat.snapshot().unwrap(),
    ];
    let (mut alice, mut bob, mut linked) = setup(&started.conversation_id);
    let payload = event(&alice);
    let mut latest = Vec::new();
    for _ in 0..1002 {
        latest = alice.encrypt(&payload, 1001).unwrap();
    }
    assert!(bob.receive(&latest, 1001).is_err());
    assert!(linked.receive(&latest, 1001).is_err());
    bob = PresenceContext::restore(&bob.snapshot().unwrap(), &bob.fixture).unwrap();
    linked = PresenceContext::restore(&linked.snapshot().unwrap(), &linked.fixture).unwrap();
    assert!(bob.receive(&latest, 1001).is_err());
    assert!(linked.receive(&latest, 1001).is_err());
    assert_eq!(
        snapshots,
        [
            alice_chat.snapshot().unwrap(),
            bob_chat.snapshot().unwrap(),
            linked_chat.snapshot().unwrap()
        ]
    );
    alice_chat = Client::restore(&snapshots[0]).unwrap();
    bob_chat = Client::restore(&snapshots[1]).unwrap();
    linked_chat = Client::restore(&snapshots[2]).unwrap();
    for recipient in [&mut bob_chat, &mut linked_chat] {
        assert!(
            matches!(recipient.receive(&held).unwrap(), Event::Message { content: actual, .. } if actual == content)
        );
        assert!(!recipient.conversation_ids().contains(&alice.fixture.child));
    }
    let next = alice_chat
        .send(&started.conversation_id, &content, vec![3])
        .unwrap();
    assert!(matches!(
        bob_chat.receive(&next).unwrap(),
        Event::Message { .. }
    ));
    assert!(matches!(
        linked_chat.receive(&next).unwrap(),
        Event::Message { .. }
    ));
}

#[test]
fn snapshots_and_ciphertext_cannot_cross_contexts() {
    use crate::client::Client;
    use chat_proto::v1::{Content, Text, content};
    let (mut alice, mut bob, _) = setup(&[9; 16]);
    let payload = event(&alice);
    let ciphertext = alice.encrypt(&payload, 1001).unwrap();
    let mut wrong_id = payload.clone();
    wrong_id.conversation_id = vec![9; 16];
    assert!(alice.encrypt(&wrong_id, 1001).is_err());
    let mut chat = Client::new(fixture_device(&BOB));
    assert!(PresenceContext::restore(&chat.snapshot().unwrap(), &bob.fixture).is_err());
    assert!(Client::restore(&bob.snapshot().unwrap()).is_err());
    let (_, mut other, _) = setup(&[8; 16]);
    assert!(other.receive(&ciphertext, 1001).is_err());
    assert_eq!(
        bob.receive(&ciphertext, 1001).unwrap(),
        Some(payload.clone())
    );
    bob = PresenceContext::restore(&bob.snapshot().unwrap(), &bob.fixture).unwrap();
    assert!(bob.receive(&ciphertext, 1001).is_err());
    let fresh = alice.encrypt(&payload, 1001).unwrap();
    assert_eq!(bob.receive(&fresh, 1001).unwrap(), Some(payload.clone()));
    alice = PresenceContext::restore(&alice.snapshot().unwrap(), &alice.fixture).unwrap();
    let fresh = alice.encrypt(&payload, 1001).unwrap();
    assert_eq!(bob.receive(&fresh, 1001).unwrap(), Some(payload));

    let mut chat_sender = Client::new(fixture_device(&ALICE));
    let key = chat.key_packages(1).unwrap().remove(0);
    let started = chat_sender
        .start_conversation(
            &[JoinPackage {
                identity: &BOB,
                key_package: &key,
            }],
            vec![1],
        )
        .unwrap();
    chat.receive(&started.welcome).unwrap();
    let content = Content {
        sent_at_ms: 1000,
        body: Some(content::Body::Text(Text {
            body: "ordinary".into(),
        })),
        reply_to: None,
        reply_to_hash: None,
    };
    let ordinary_envelope = chat_sender
        .send(&started.conversation_id, &content, vec![2])
        .unwrap();
    assert!(bob.receive(&ordinary_envelope.ciphertext, 1001).is_err());
    let before = chat.snapshot().unwrap();
    let mut crossed = ordinary_envelope.clone();
    crossed.ciphertext = fresh;
    assert!(chat.receive(&crossed).is_err());
    assert_eq!(chat.snapshot().unwrap(), before);
    assert!(matches!(
        chat.receive(&ordinary_envelope).unwrap(),
        crate::client::Event::Message { .. }
    ));
    // A dedicated candidate must not accept an unmarked Welcome.
    let peer = fixture_device(&ALICE);
    let isolated_bob = fixture_device(&BOB);
    let kp = isolated_bob.key_package().unwrap();
    let mut ordinary = Conversation::create(&peer).unwrap();
    let welcome = ordinary
        .add_members(
            &peer,
            &[JoinPackage {
                identity: &BOB,
                key_package: &kp,
            }],
        )
        .unwrap();
    // A dedicated candidate must not accept this unmarked Welcome.
    assert!(Candidate::join(isolated_bob, &welcome.welcome).is_err());
}

#[test]
fn fixture_authorization_rejects_unchecked_rosters_and_stale_restore() {
    let (alice, _, _) = setup(&[9; 16]);
    let snapshot = alice.snapshot().unwrap();
    let fixture = alice.fixture.clone();
    let mut invalid = Vec::new();
    let mut wrong = fixture.clone();
    wrong.members.pop();
    invalid.push(wrong);
    let mut wrong = fixture.clone();
    wrong.members.push(BOB.to_vec());
    invalid.push(wrong);
    let mut wrong = fixture.clone();
    wrong.members.push(vec![3; 32]);
    invalid.push(wrong);
    let mut wrong = fixture.clone();
    wrong.members[1] = vec![2; 31];
    invalid.push(wrong);
    let mut wrong = fixture.clone();
    wrong.direct = wrong.child.clone();
    invalid.push(wrong);
    let mut wrong = fixture.clone();
    wrong.child = vec![8; 16];
    invalid.push(wrong);
    let mut wrong = fixture.clone();
    wrong.sender = BOB.to_vec();
    invalid.push(wrong);
    let mut wrong = fixture.clone();
    wrong.recipient = vec![3; 16];
    invalid.push(wrong);
    let mut wrong = fixture.clone();
    wrong.grant = 0;
    invalid.push(wrong);
    let mut wrong = fixture.clone();
    wrong.replacement = 0;
    invalid.push(wrong);
    for wrong in invalid {
        // A rejected consumed candidate cannot expose a PresenceContext API.
        let fresh = PresenceContext::restore(&snapshot, &fixture).unwrap();
        assert!(fresh.candidate.authorize(wrong.clone()).is_err());
        assert!(PresenceContext::restore(&snapshot, &wrong).is_err());
        // Rejection cannot change the established serialized state.
        assert!(PresenceContext::restore(&snapshot, &fixture).is_ok());
    }
    let mut regrant = fixture.clone();
    regrant.grant += 1;
    assert!(PresenceContext::restore(&snapshot, &regrant).is_err());
}

#[test]
fn ordinary_channel_capability_is_not_proof_presence_capability() {
    let bob = fixture_device(&BOB);
    let key = bob.key_package().unwrap();
    assert!(
        Candidate::create(
            &ALICE,
            &[JoinPackage {
                identity: &BOB,
                key_package: &key
            }]
        )
        .is_err()
    );
    let alice = fixture_device(&ALICE);
    let mut channel = Conversation::create_restricted(
        &alice,
        &[JoinPackage {
            identity: &BOB,
            key_package: &key,
        }],
    )
    .unwrap();
    let welcome = channel
        .add_members(
            &alice,
            &[JoinPackage {
                identity: &BOB,
                key_package: &key,
            }],
        )
        .unwrap();
    assert!(Candidate::join(bob, &welcome.welcome).is_err());
}

#[test]
fn post_join_add_and_remove_invalidate_old_fixture_even_after_restore() {
    for add in [true, false] {
        let (mut alice, mut bob, _) = setup(&[9; 16]);
        let payload = event(&alice);
        let old_ciphertext = alice.encrypt(&payload, 1001).unwrap();
        let commit = if add {
            let mut extra_identity = ALICE;
            extra_identity[16] = 4;
            let extra = fixture_device(&extra_identity);
            let key = fixture_package(&extra);
            alice
                .candidate
                .group
                .add_members(
                    &alice.candidate.device,
                    &[JoinPackage {
                        identity: &extra_identity,
                        key_package: &key,
                    }],
                )
                .unwrap()
                .commit
        } else {
            let commit = alice
                .candidate
                .group
                .stage_remove_members(&alice.candidate.device, &[&BOB_LINKED])
                .unwrap();
            alice
                .candidate
                .group
                .merge_pending_commit(&alice.candidate.device)
                .unwrap();
            commit
        };
        assert!(alice.encrypt(&payload, 1001).is_err());
        assert!(PresenceContext::restore(&alice.snapshot().unwrap(), &alice.fixture).is_err());
        assert!(bob.receive(&commit, 1001).is_err());
        assert!(bob.receive(&old_ciphertext, 1001).is_err());
        assert!(PresenceContext::restore(&bob.snapshot().unwrap(), &bob.fixture).is_err());
    }
}
