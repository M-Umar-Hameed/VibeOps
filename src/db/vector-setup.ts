import { sql as dsql } from "drizzle-orm";
import { db } from "./client.js";

export async function ensureExtension(): Promise<void> {
  await db.execute(dsql`CREATE EXTENSION IF NOT EXISTS vector`);
  // Same as in migration 0031: db:push creates no functions, and embeddings_terms_idx needs this one.
  await db.execute(dsql`CREATE OR REPLACE FUNCTION is_document_kind(anyenum) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT $1::text <> 'session' $$`);
}

export async function ensureIndex(): Promise<void> {
  try {
    await db.execute(dsql`CREATE INDEX IF NOT EXISTS embeddings_embedding_idx
      ON embeddings USING hnsw (embedding vector_cosine_ops)`);
  } catch (e) {
    console.warn("hnsw index unavailable; continuing unindexed:", (e as Error).message);
  }
}
