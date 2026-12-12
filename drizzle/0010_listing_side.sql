ALTER TABLE "listings" ADD COLUMN "brokerbay_ref" text;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "showing_settings" jsonb;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "settings_fetched_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "listing_showings" ADD COLUMN "agent_brokerage" text;--> statement-breakpoint
ALTER TABLE "listing_showings" ADD COLUMN "brokerbay_ref" text;--> statement-breakpoint
ALTER TABLE "listing_showings" ADD COLUMN "duration_min" integer;--> statement-breakpoint
ALTER TABLE "listing_showings" ADD COLUMN "note" text;--> statement-breakpoint
ALTER TABLE "listing_showings" ADD COLUMN "notified_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "listing_showings_brokerbay_ref_unique" ON "listing_showings" USING btree ("brokerbay_ref") WHERE "brokerbay_ref" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "listing_showings_starts_idx" ON "listing_showings" USING btree ("starts_at");
