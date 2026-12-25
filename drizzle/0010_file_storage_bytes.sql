-- 0010_file_storage_bytes — per-file thumbnail and note-attachment sizes.
--
-- Additive only. A missing row means the size is unknown (preexisting
-- files) and hosted quota measurement backfills from R2 once. New writes
-- store 0 or the committed byte count. Self-hosted installs apply the
-- table and keep serving files if a row is still absent.

CREATE TABLE `file_storage_bytes` (
	`file_id` text PRIMARY KEY NOT NULL,
	`thumb_bytes` integer,
	`attachment_bytes` integer,
	FOREIGN KEY (`file_id`) REFERENCES `files`(`id`) ON UPDATE no action ON DELETE cascade
);
