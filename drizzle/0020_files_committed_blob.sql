-- One authoritative, version-committed JSON blob per file. Each successful
-- save claims a unique `committed/<id>/<nonce>.json` object before updating
-- the D1 row and swaps `committed_key` in the same CAS commit, so failed
-- staging cleanup cannot block later saves and readers never fall back to a
-- stale canonical mirror. Purge/account deletion sweeps the whole prefix.
ALTER TABLE files ADD COLUMN committed_key TEXT;
