CREATE TABLE `order_approvals` (
	`id` text PRIMARY KEY NOT NULL,
	`customer_id` integer NOT NULL,
	`agent_id` text NOT NULL,
	`status` text NOT NULL,
	`auth_req_id` text NOT NULL,
	`code` text NOT NULL,
	`binding_message` text NOT NULL,
	`items` text NOT NULL,
	`total_cents` integer NOT NULL,
	`address_id` integer NOT NULL,
	`payment_method_id` integer NOT NULL,
	`interval_seconds` integer NOT NULL,
	`next_poll_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`decided_at` integer,
	`order_number` integer,
	`approved_by` text,
	`failure` text,
	`failure_description` text,
	FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`address_id`) REFERENCES `addresses`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`payment_method_id`) REFERENCES `payment_methods`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `order_approvals_customer_idx` ON `order_approvals` (`customer_id`);