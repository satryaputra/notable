-- 0007_hosted_reserved_names — reserve the Owner public username before
-- general hosted claims.
--
-- Additive only: a new table plus a unique index. The previous Worker
-- ignores this table. Self-hosted installs apply it and leave it empty.
-- `satryaputra` is reserved to the original Owner user ID at link time;
-- it is never an authorization key.

CREATE TABLE `hosted_reserved_names` (
	`name` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `hosted_reserved_names_user_id` ON `hosted_reserved_names` (`user_id`);
