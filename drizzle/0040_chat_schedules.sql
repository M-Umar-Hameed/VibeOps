CREATE TABLE "chat_schedules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid NOT NULL REFERENCES "chat_sessions"("id") ON DELETE CASCADE,
	"project_id" uuid REFERENCES "projects"("id"),
	"model" text NOT NULL,
	"freedom" text DEFAULT 'read' NOT NULL,
	"body" text NOT NULL,
	"kind" text NOT NULL,
	"time_of_day" text NOT NULL,
	"weekday" integer,
	"timezone" text NOT NULL,
	"next_at" timestamp with time zone,
	"last_run_at" timestamp with time zone,
	"enabled" boolean DEFAULT true NOT NULL,
	"missed_note" text,
	"runs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX "chat_schedules_session_idx" ON "chat_schedules" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "chat_schedules_next_idx" ON "chat_schedules" USING btree ("enabled", "next_at");
