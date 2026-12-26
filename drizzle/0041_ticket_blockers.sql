CREATE TABLE "ticket_blockers" (
	"ticket_id" uuid NOT NULL REFERENCES "tickets"("id") ON DELETE CASCADE,
	"blocked_by_id" uuid NOT NULL REFERENCES "tickets"("id") ON DELETE CASCADE,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ticket_blockers_pkey" PRIMARY KEY("ticket_id","blocked_by_id"),
	CONSTRAINT "ticket_blockers_no_self_ck" CHECK ("ticket_id" <> "blocked_by_id")
);--> statement-breakpoint
CREATE INDEX "ticket_blockers_blocked_by_idx" ON "ticket_blockers" USING btree ("blocked_by_id");--> statement-breakpoint
CREATE TABLE "forge_waiting_starts" (
	"ticket_id" uuid PRIMARY KEY NOT NULL REFERENCES "tickets"("id") ON DELETE CASCADE,
	"actor_id" uuid NOT NULL,
	"opts" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
