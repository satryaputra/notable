-- 0014_hosted_retired_slugs — previous public addresses stay reserved.
--
-- Additive only. The previous Worker ignores this table. Self-hosted
-- installs apply it and leave it empty. An explicit slug edit or
-- withdrawal retires the URL so it 404s and cannot be claimed by another
-- item. The original target may reclaim its own retired slug.

CREATE TABLE `hosted_retired_slugs` (
	`owner` text NOT NULL,
	`slug` text NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text NOT NULL,
	`retired_at` integer NOT NULL,
	FOREIGN KEY (`owner`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT `hosted_retired_slugs_target_type` CHECK (`target_type` IN ('file', 'folder'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `hosted_retired_slugs_owner_slug` ON `hosted_retired_slugs` (`owner`, `slug`);
--> statement-breakpoint
CREATE INDEX `hosted_retired_slugs_owner` ON `hosted_retired_slugs` (`owner`);
