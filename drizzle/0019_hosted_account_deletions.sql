CREATE TABLE `hosted_account_deletions` (
	`user_id` text PRIMARY KEY NOT NULL,
	`request_id` text NOT NULL DEFAULT (lower(hex(randomblob(16)))),
	`requested_at` integer NOT NULL,
	`recovery_deadline` integer NOT NULL,
	`cleanup_started_at` integer,
	`attempts` integer NOT NULL DEFAULT 0,
	`phase` text NOT NULL DEFAULT 'pending',
	`objects_cursor` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT `hosted_account_deletions_phase` CHECK (`phase` IN ('pending', 'objects_deleted', 'clerk_deleted'))
);
--> statement-breakpoint
CREATE INDEX `hosted_account_deletions_deadline` ON `hosted_account_deletions` (`recovery_deadline`, `cleanup_started_at`);
--> statement-breakpoint
CREATE INDEX `hosted_account_deletions_fair_queue` ON `hosted_account_deletions` (`cleanup_started_at`, `attempts`, `recovery_deadline`, `user_id`);
