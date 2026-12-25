-- 0012_hosted_publications — live public listings for hosted profiles.
--
-- Additive only. The previous Worker ignores this table. Self-hosted
-- installs apply it and leave it empty. Slugs are unique per owner across
-- files and folders. Pins and positions curate the public collection
-- independently of private workspace order.

CREATE TABLE `hosted_publications` (
	`id` text PRIMARY KEY NOT NULL,
	`owner` text NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text NOT NULL,
	`slug` text NOT NULL,
	`allow_download` integer DEFAULT true NOT NULL,
	`source` text DEFAULT 'direct' NOT NULL,
	`public_pin` integer,
	`public_position` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`owner`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT `hosted_publications_target_type` CHECK (`target_type` IN ('file', 'folder')),
	CONSTRAINT `hosted_publications_source` CHECK (`source` IN ('direct', 'inherited')),
	CONSTRAINT `hosted_publications_allow_download_bool` CHECK (`allow_download` IN (0, 1))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `hosted_publications_owner_slug` ON `hosted_publications` (`owner`, `slug`);
--> statement-breakpoint
CREATE UNIQUE INDEX `hosted_publications_owner_target` ON `hosted_publications` (`owner`, `target_type`, `target_id`);
--> statement-breakpoint
CREATE INDEX `hosted_publications_owner` ON `hosted_publications` (`owner`);
