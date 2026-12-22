-- One row names the process that runs the background jobs. It expires, so a crashed owner
-- cannot block its successor, and "epoch" grows with every takeover to fence off stale owners.
CREATE TABLE IF NOT EXISTS "background_lease" (
	"name" text PRIMARY KEY NOT NULL,
	"holder" text NOT NULL,
	"epoch" bigint NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
