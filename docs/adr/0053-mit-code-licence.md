# ADR-0053: MIT for project code

- **Status:** Accepted
- **Date:** 2026-12-03
- **Supersedes:** [ADR-0012](0012-licence.md)

## Context

The planned Capacitor app ships the same web client and Rust/WASM core as the PWA. Distribution through Apple can impose conditions incompatible with AGPL. Changing the wrapper license alone does not change the terms of code it bundles.

## Decision

Use MIT for all first-party project code, including the server, client, protocol implementation, core, and native wrappers. The owner confirmed the project has the required relicensing rights. The [protocol specification](../11-api.md) remains CC BY 4.0. Dependencies, separately licensed data, and other third-party materials retain their own licenses and notices. Earlier releases keep the terms under which they were published.

## Consequences

Recipients may distribute modified or proprietary versions, subject to the MIT notice requirement. The project no longer requires downstream operators to publish hosted modifications under the new grant.

Include the project copyright and license notice in distributed packages. Verify third-party terms and notices against the contents of each native release. Base the native release on a revision that includes the MIT grant; do not infer the license from the name of the native wrapper or from the license on another branch. This decision does not clear unrelated Apple requirements.
