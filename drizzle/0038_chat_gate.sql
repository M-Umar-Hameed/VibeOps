ALTER TABLE "chat_sessions" ADD COLUMN "freedom" text DEFAULT 'read' NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_sessions" ADD COLUMN "foreign_read" jsonb;--> statement-breakpoint
ALTER TABLE "chat_sessions" ADD COLUMN "trust_lifted" jsonb;--> statement-breakpoint
ALTER TABLE "chat_sessions" ADD COLUMN "always" jsonb DEFAULT '{"edit":false,"commands":[]}'::jsonb NOT NULL;--> statement-breakpoint
UPDATE "chat_sessions" SET "freedom" = 'ask' WHERE "project_id" IS NOT NULL;--> statement-breakpoint
CREATE TABLE "chat_questions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid NOT NULL REFERENCES "chat_sessions"("id"),
	"turn_id" text NOT NULL,
	"tool" text NOT NULL,
	"summary" text NOT NULL,
	"detail" jsonb,
	"last_sentence" text,
	"origins" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"answer_text" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"answered_at" timestamp with time zone
);--> statement-breakpoint
CREATE INDEX "chat_questions_session_idx" ON "chat_questions" USING btree ("session_id");
