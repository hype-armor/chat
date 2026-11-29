-- Internal experiment only. No routes or activation changes.
-- NULL means legacy provenance is unknown. Never backfill from current grants:
-- a revoke/regrant could otherwise authorize a pre-revocation group again.
ALTER TABLE presence_replacement_scopes
    ADD COLUMN consent_generation BIGINT
    CHECK (consent_generation BETWEEN 1 AND 9007199254740991);
ALTER TABLE presence_replacement_history
    ADD COLUMN consent_generation BIGINT
    CHECK (consent_generation BETWEEN 1 AND 9007199254740991);
