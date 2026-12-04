# Design Documentation

Planning documents for the chat service: a web/PWA-first, fully open-source,
end-to-end encrypted messenger. Technology choices are recorded as
Architecture Decision Records (ADRs) under [`adr/`](adr/).

| # | Document | Purpose |
|---|----------|---------|
| 01 | [Vision & Scope](01-vision-and-scope.md) | What we are building, for whom, and what is out of scope |
| 02 | [Requirements](02-requirements.md) | Functional and non-functional requirements with IDs and priorities |
| 03 | [System Architecture](03-architecture.md) | Technology-agnostic component model and data flows |
| 04 | [Security & Cryptography](04-security-and-cryptography.md) | Threat model and end-to-end encryption design |
| 05 | [Media & Calling](05-media-and-calling.md) | Attachments, 1:1 and group voice/video |
| 06 | [Location Sharing](06-location-sharing.md) | One-shot and live location |
| 07 | [Offline / Serverless Mode](07-offline-mesh.md) | Local-network mode (web) and Bluetooth/Wi-Fi mesh (native) |
| 08 | [Technology Stack](08-technology-stack.md) | Chosen technologies and why |
| 09 | [Roadmap & Open Questions](09-roadmap-and-open-questions.md) | Phasing, milestones, and decisions we need from stakeholders |
| 10 | [Deployment: Kubernetes](10-deployment-kubernetes.md) | Cluster layout, security baseline, US hosting notes |
| 11 | [Server API](11-api.md) | REST endpoints and WebSocket protocol |
| 12 | [Performance](12-performance.md) | Delivery latency load test, results and server metrics |
| — | [Chat interaction comparison](ui-feature-comparison.md) | Scoped reference-app comparison, UI gaps, and regression coverage |
| — | [UI quality-of-life review](ui-quality-of-life-review.md) | Navigation focus, viewport-safe menus, history retry, disconnected feedback, and media fallbacks |
| — | [Development caches](dev-caches.md) | Shared worktree caches, setup, and isolation overrides |
| — | [Fail-fast CI](ci.md) | Validation stages, shared CI, generated type contract, and gated image publication |
| — | [Pre-topic WASM compatibility](testing-topic-legacy-wasm.md) | Opt-in genuine old/current WASM ratchet and ignored-topic check |
| — | [WebKit navigation diagnostic](testing-webkit-navigation.md) | Targeted signup-stall capture, baseline comparison, and artifact privacy |
| — | [Server management](server-management.md) | Storage quotas, account limits, operator commands, and user usage view |
| — | [SeaweedFS recovery validation](seaweedfs-recovery-validation.md) | Source review, migration duties, and outstanding recovery tests |
| — | [Username migration deployment](username-migration-deployment.md) | Required maintenance window and old-server compatibility limits |
| — | [Browser permissions](browser-permissions.md) | Browser-controlled grants, capture cleanup, and security headers |
| — | [Bot social world](bot-social-world.md) | Offline 100-bot social graph, personalities, and scoped conversation fixtures |
| — | [Synthetic and opt-in AI bots](ai-bots.md) | Local random-text traffic, optional free inference, room consent, and operator setup |
| — | [ADR index](adr/README.md) | Decision log |

Invite-only group features, presence, and username changes are proposed in
[ADR-0051](adr/0051-invite-only-groups-and-presence.md). Its privacy and security
questions must be resolved before stronger group moderation ships.
The draft [presence account-registry transition](presence-account-registry-transition.md)
compares recovery-safe replay ownership and legacy normalization. It does not enable presence.

Message reactions use [ADR-0047](adr/0047-encrypted-message-reactions.md): verified
original bindings, encrypted durable updates, deterministic account ordering, and removal tombstones.

Message deletion uses [ADR-0048](adr/0048-encrypted-message-deletion.md): encrypted
own-device suppression (device-only fallback for unverified originals) and
authenticated own-message deletion requests for everyone within 1 hour.

## Conventions

- Requirement IDs: `FR-<AREA>-<n>` (functional), `NFR-<AREA>-<n>` (non-functional).
- Priority uses MoSCoW: **M**ust, **S**hould, **C**ould, **W**on't (this release).
- Statements marked **[ASSUMPTION]** are placeholders we picked to make the
  design concrete; they need confirmation and are collected in doc 09.
- Each doc has a status line: `Draft` → `In review` → `Accepted`.
