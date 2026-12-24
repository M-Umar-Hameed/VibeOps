ALTER TABLE "chat_messages" ADD COLUMN "meta" jsonb;--> statement-breakpoint
ALTER TABLE "chat_sessions" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
UPDATE "chat_sessions" s SET "updated_at" = date_trunc('milliseconds', COALESCE((SELECT max(m."created_at") FROM "chat_messages" m WHERE m."session_id" = s."id"), s."created_at"));--> statement-breakpoint
CREATE INDEX "chat_sessions_updated_idx" ON "chat_sessions" USING btree ("updated_at");
