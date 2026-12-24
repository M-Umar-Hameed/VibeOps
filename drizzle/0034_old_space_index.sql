DROP INDEX "embeddings_local_idx";--> statement-breakpoint
CREATE INDEX "embeddings_old_space_idx" ON "embeddings" USING btree ("source_kind","id") WHERE "dim" <> 2048;