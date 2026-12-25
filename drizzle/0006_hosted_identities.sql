-- 0006_hosted_identities — Clerk subject and verified GitHub provider ID
-- bound to the original workspace user.
--
-- Additive only: a new table plus unique indexes. The previous Worker
-- keeps reading `users` and never needs these columns. Self-hosted
-- installs apply the table and leave it empty.
--
-- Authorization keys:
--   * clerk_user_id — Clerk subject (`sub`)
--   * github_id     — verified GitHub provider user ID
--   * user_id       — original D1 workspace user
-- Username, email and GitHub login are attributes, never ownership keys.

CREATE TABLE `hosted_identities` (
	`user_id` text PRIMARY KEY NOT NULL,
	`clerk_user_id` text NOT NULL,
	`github_id` text NOT NULL,
	`github_login` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `hosted_identities_clerk_user_id` ON `hosted_identities` (`clerk_user_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `hosted_identities_github_id` ON `hosted_identities` (`github_id`);
