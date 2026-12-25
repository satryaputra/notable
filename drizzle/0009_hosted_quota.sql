-- 0009_hosted_quota — hosted member usage revisions and in-flight holds.
--
-- Additive only. Self-hosted installs apply the tables and leave them
-- empty because quota enforcement is skipped outside hosted member
-- writes. Owner writes are also exempt. Holds expire so a crashed
-- request cannot strand reserved capacity.

CREATE TABLE `hosted_quota_usage` (
	`user_id` text PRIMARY KEY NOT NULL,
	`revision` integer NOT NULL DEFAULT 0,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `hosted_quota_holds` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`bytes` integer NOT NULL DEFAULT 0,
	`files` integer NOT NULL DEFAULT 0,
	`folders` integer NOT NULL DEFAULT 0,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `hosted_quota_holds_user_id` ON `hosted_quota_holds` (`user_id`);
--> statement-breakpoint
CREATE INDEX `hosted_quota_holds_expires_at` ON `hosted_quota_holds` (`expires_at`);
