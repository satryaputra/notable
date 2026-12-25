-- 0005_read_only_shares - visitor links are read-only in both editions.
--
-- Preserves token URLs, targets, ownership, labels, expiry, revocation and
-- download settings; only normalizes legacy "write" grants to "read".
-- The Worker also enforces read-only at runtime, so an unmigrated or legacy
-- row can never write even before this migration runs.

UPDATE `shares` SET `permission` = 'read' WHERE `permission` <> 'read';
