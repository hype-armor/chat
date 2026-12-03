# ADR-0012: Licence: AGPL-3.0-or-later (code), CC BY 4.0 (spec)

- **Status:** Superseded by [ADR-0053](0053-mit-code-licence.md)
- **Date:** 2026-10-28
- **Related requirements:** NFR-SEC-8

## Context
The project is fully open. We want modifications to hosted servers to remain open.

## Options considered
1. **AGPL-3.0**: modifications offered as a network service must be shared; compatible with libsignal if ever needed.
2. **Apache-2.0 / MIT**: maximum adoption, but allows closed forks of the service.
3. **Split**: AGPL for server/app, Apache-2.0 for the core library to encourage third-party clients.

## Decision
AGPL-3.0-or-later for all code (server, client, core), CC BY 4.0 for the protocol spec. The licence text is in the repository root `LICENSE`.

## Consequences
Some companies won't use AGPL code.

## Validation
Stakeholder sign-off received 2026-10-29.
