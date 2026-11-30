-- Keep a cancellation fence until normal link-code cleanup.
ALTER TABLE link_requests ADD COLUMN cancelled BOOLEAN NOT NULL DEFAULT FALSE;
