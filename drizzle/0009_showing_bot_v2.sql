CREATE TABLE "showing_tours" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chat_key" text,
	"client_name" text,
	"tour_date" text NOT NULL,
	"origin" text,
	"window_start" timestamp with time zone NOT NULL,
	"window_end" timestamp with time zone,
	"status" text DEFAULT 'planned' NOT NULL,
	"brokerbay_tour_ref" text,
	"total_drive_minutes" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "brokerbay_listings" (
	"ref" text PRIMARY KEY NOT NULL,
	"mls_number" text,
	"address" text NOT NULL,
	"list_price" integer,
	"year_built" integer,
	"approximate_age" text,
	"size" text,
	"bedrooms" text,
	"bathrooms" text,
	"property_type" text,
	"listing_agent" text,
	"listing_agent_phone" text,
	"listing_office" text,
	"showing_instructions" text,
	"access_instructions" text,
	"notice_minutes" integer,
	"max_duration_min" integer,
	"auto_confirm" boolean,
	"restrictions" text,
	"raw" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pending_actions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chat_key" text NOT NULL,
	"kind" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"summary" text NOT NULL,
	"summary_html" text,
	"status" text DEFAULT 'proposed' NOT NULL,
	"prompt_message_ref" text,
	"proposed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"decided_at" timestamp with time zone,
	"decided_via" text,
	"decided_by" text,
	"executed_at" timestamp with time zone,
	"result" text,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "showing_requests" ADD COLUMN "tour_id" uuid;--> statement-breakpoint
CREATE INDEX "showing_tours_date_idx" ON "showing_tours" USING btree ("tour_date");--> statement-breakpoint
CREATE INDEX "pending_actions_chat_status_idx" ON "pending_actions" USING btree ("chat_key","status");--> statement-breakpoint
CREATE INDEX "showing_requests_tour_idx" ON "showing_requests" USING btree ("tour_id");
