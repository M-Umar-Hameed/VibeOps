CREATE TABLE "session_names" (
	"source_ref" text PRIMARY KEY NOT NULL,
	"title" text,
	"asked" text,
	"program" text,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"messages" integer,
	"size" bigint
);
