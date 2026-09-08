CREATE TABLE "operator_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chat_key" text NOT NULL,
	"role" text NOT NULL,
	"content" jsonb NOT NULL,
	"text" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "showing_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chat_key" text,
	"batch_id" uuid,
	"stop_index" integer,
	"property_address" text NOT NULL,
	"mls_number" text,
	"listing_ref" text,
	"client_name" text,
	"lead_id" uuid,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"travel_minutes_from_prev" integer,
	"note" text,
	"status" text DEFAULT 'planned' NOT NULL,
	"brokerbay_ref" text,
	"lockbox_code" text,
	"instructions" text,
	"gcal_event_id" text,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "showing_requests" ADD CONSTRAINT "showing_requests_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "operator_messages_chat_created_idx" ON "operator_messages" USING btree ("chat_key","created_at");--> statement-breakpoint
CREATE INDEX "showing_requests_starts_idx" ON "showing_requests" USING btree ("starts_at");--> statement-breakpoint
CREATE INDEX "showing_requests_batch_idx" ON "showing_requests" USING btree ("batch_id");
