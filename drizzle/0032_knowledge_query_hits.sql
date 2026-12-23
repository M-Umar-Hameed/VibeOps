ALTER TABLE "knowledge_query_logs" ADD COLUMN "hits" jsonb;--> statement-breakpoint
ALTER TABLE "knowledge_query_logs" ADD COLUMN "run_id" uuid;