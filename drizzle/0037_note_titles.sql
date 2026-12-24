-- The title of a note is now part of what is searched. The sweep writes the marked notes anew.
UPDATE "notes" SET "indexed" = false WHERE coalesce("title", '') <> '' AND "deleted_at" IS NULL;
