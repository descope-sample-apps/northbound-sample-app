CREATE TABLE `ucp_checkouts` (
	`id` text PRIMARY KEY NOT NULL,
	`customer_id` integer NOT NULL,
	`agent_id` text NOT NULL,
	`state` text NOT NULL,
	`lines` text NOT NULL,
	`address_id` integer,
	`payment_method_id` integer,
	`quoted_total_cents` integer NOT NULL,
	`approval_id` text,
	`order_number` integer,
	`cancel_code` text,
	`cancel_reason` text,
	`complete_key` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`address_id`) REFERENCES `addresses`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`payment_method_id`) REFERENCES `payment_methods`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`approval_id`) REFERENCES `order_approvals`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `ucp_checkouts_customer_idx` ON `ucp_checkouts` (`customer_id`);--> statement-breakpoint
ALTER TABLE `order_approvals` ADD `source` text DEFAULT 'cart' NOT NULL;