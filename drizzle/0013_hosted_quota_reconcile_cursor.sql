-- 0013_hosted_quota_reconcile_cursor — durable progress for hosted
-- storage reconciliation.
--
-- Additive only. Self-hosted installs apply the table and leave it
-- unused because scheduled reconciliation runs only in hosted mode.
-- A single row remembers the last (owner, file) examined so each cron
-- run can continue and wrap around instead of restarting at the first
-- files of every account.

CREATE TABLE `hosted_quota_reconcile_cursor` (
	`id` integer PRIMARY KEY NOT NULL,
	`last_owner` text,
	`last_file_id` text,
	CONSTRAINT `hosted_quota_reconcile_cursor_singleton` CHECK (`id` = 1)
);
--> statement-breakpoint
INSERT INTO `hosted_quota_reconcile_cursor` (`id`, `last_owner`, `last_file_id`) VALUES (1, NULL, NULL);
