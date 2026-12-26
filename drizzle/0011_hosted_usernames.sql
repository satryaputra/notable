-- 0011_hosted_usernames — permanent hosted username claims and request
-- throttles for registration and name checks.
--
-- Additive only. The previous Worker ignores these tables. Self-hosted
-- installs apply them and leave them empty. A retired row keeps the name
-- reserved after the workspace user is gone.

CREATE TABLE `hosted_usernames` (
	`name` text PRIMARY KEY NOT NULL,
	`user_id` text,
	`retired_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `hosted_usernames_user_id` ON `hosted_usernames` (`user_id`);
--> statement-breakpoint
CREATE TABLE `hosted_rate_limits` (
	`key` text PRIMARY KEY NOT NULL,
	`window_start` integer NOT NULL,
	`count` integer NOT NULL
);
