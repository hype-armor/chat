//! Structural validation for encrypted current-topic recovery.
//!
//! This does not authorize a sender or prove original authorship. Consumers must
//! bind requests to the authenticated group, current membership and pending work.
use chat_proto::v1::{Content, GroupTopicAttestation, GroupTopicRequest};

pub const MAX_TOPIC_CLOCK: u64 = 9_007_199_254_740_991;

pub fn valid_request(request: &GroupTopicRequest) -> bool {
    request.request_id.len() == 16 && request.responder_device.len() == 32
}

pub fn valid_attestation(attestation: &GroupTopicAttestation) -> bool {
    attestation.request_id.len() == 16
        && attestation.recipient_device.len() == 32
        && attestation.state.as_ref().is_some_and(|state| {
            state.text.len() <= 512
                && (1..=MAX_TOPIC_CLOCK).contains(&state.clock)
                && state.original_author_account.len() == 16
                && state.original_author_device.len() == 16
        })
}

/// Recovery controls are not user-visible messages or quote targets.
pub fn valid_control_context(content: &Content) -> bool {
    (1..=MAX_TOPIC_CLOCK).contains(&content.sent_at_ms)
        && content.reply_to.is_none()
        && content.reply_to_hash.is_none()
}

#[cfg(test)]
mod tests {
    use super::*;
    use chat_proto::v1::GroupTopicState;
    use prost::Message;

    fn attestation() -> GroupTopicAttestation {
        GroupTopicAttestation {
            request_id: vec![1; 16],
            recipient_device: vec![2; 32],
            state: Some(GroupTopicState {
                text: String::new(),
                clock: MAX_TOPIC_CLOCK,
                original_author_account: vec![3; 16],
                original_author_device: vec![4; 16],
            }),
        }
    }

    #[test]
    fn explicit_clear_roundtrips_without_losing_ordering() {
        let value = attestation();
        let decoded = GroupTopicAttestation::decode(value.encode_to_vec().as_slice()).unwrap();
        assert_eq!(value, decoded);
        assert!(valid_attestation(&decoded));
        let mut absent = decoded;
        absent.state = None;
        assert!(!valid_attestation(&absent));
    }

    #[test]
    fn malformed_fields_are_rejected() {
        for length in [0, 15, 17, 31, 33] {
            assert!(!valid_request(&GroupTopicRequest {
                request_id: vec![1; length],
                responder_device: vec![2; 32],
            }));
            assert!(!valid_request(&GroupTopicRequest {
                request_id: vec![1; 16],
                responder_device: vec![2; length],
            }));
            let mut value = attestation();
            value.request_id = vec![1; length];
            assert!(!valid_attestation(&value));
            let mut value = attestation();
            value.recipient_device = vec![1; length];
            assert!(!valid_attestation(&value));
            let mut value = attestation();
            value.state.as_mut().unwrap().original_author_account = vec![1; length];
            assert!(!valid_attestation(&value));
            let mut value = attestation();
            value.state.as_mut().unwrap().original_author_device = vec![1; length];
            assert!(!valid_attestation(&value));
        }
        for clock in [0, MAX_TOPIC_CLOCK + 1, u64::MAX] {
            let mut value = attestation();
            value.state.as_mut().unwrap().clock = clock;
            assert!(!valid_attestation(&value));
        }
        let mut value = attestation();
        value.state.as_mut().unwrap().text = "é".repeat(256);
        assert!(valid_attestation(&value));
        value.state.as_mut().unwrap().text.push('é');
        assert!(!valid_attestation(&value));
        assert!(GroupTopicAttestation::decode(&[0x1a, 0xff][..]).is_err());
        // A nested state with a string that is not UTF-8 must fail protobuf decode.
        assert!(GroupTopicAttestation::decode(&[0x1a, 3, 0x0a, 1, 0xff][..]).is_err());
        assert!(!valid_attestation(&GroupTopicAttestation {
            state: Some(GroupTopicState::default()),
            ..attestation()
        }));
    }

    #[test]
    fn control_context_rejects_invalid_times_and_quote_fields() {
        let mut content = Content {
            sent_at_ms: 1,
            ..Content::default()
        };
        assert!(valid_control_context(&content));
        content.sent_at_ms = MAX_TOPIC_CLOCK;
        assert!(valid_control_context(&content));
        for time in [0, MAX_TOPIC_CLOCK + 1, u64::MAX] {
            content.sent_at_ms = time;
            assert!(!valid_control_context(&content));
        }
        content.sent_at_ms = 1;
        content.reply_to = Some(Vec::new());
        assert!(!valid_control_context(&content));
        content.reply_to = None;
        content.reply_to_hash = Some(Vec::new());
        assert!(!valid_control_context(&content));
    }
}
