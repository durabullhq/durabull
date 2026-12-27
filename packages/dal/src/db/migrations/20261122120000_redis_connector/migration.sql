-- Token and state of a connection that is reached through the private-network connector. Additive:
-- "redis_connection" is unchanged, and releases that do not know these tables never read them.
CREATE TABLE IF NOT EXISTS "redis_connector" (
	"connection_id" uuid PRIMARY KEY NOT NULL REFERENCES "redis_connection"("id") ON DELETE CASCADE,
	"token_hash" text,
	"token_created_at" timestamp with time zone,
	"connector_version" text,
	"last_seen_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- One row per running process with connectors turned on, so that connectors can reach each of them
-- during a deploy. "revision" grows whenever access to any connector changed.
CREATE TABLE IF NOT EXISTS "connector_instance" (
	"id" text PRIMARY KEY NOT NULL,
	"revision" bigint DEFAULT 0 NOT NULL,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
