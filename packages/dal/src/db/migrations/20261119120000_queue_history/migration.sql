-- One row per connection and sample, holding all of its queues, so the row count does not grow
-- with the number of queues. Hourly rows (resolution 60) are built from the five-minute ones.
CREATE TABLE IF NOT EXISTS "queue_history" (
	"connection_id" uuid NOT NULL,
	"resolution_minutes" smallint NOT NULL,
	"captured_at" timestamp with time zone NOT NULL,
	"source" text NOT NULL,
	"sample_count" smallint DEFAULT 1 NOT NULL,
	"counted_seconds" integer DEFAULT 0 NOT NULL,
	"queue_count" integer NOT NULL,
	"sampled_queues" integer NOT NULL,
	"sampled_through" text,
	"waiting" bigint NOT NULL,
	"delayed" bigint NOT NULL,
	"active" bigint NOT NULL,
	"failed" bigint NOT NULL,
	"oldest_waiting_seconds" bigint,
	"added" bigint,
	"completed" bigint,
	"failures" bigint,
	"added_seconds" integer DEFAULT 0 NOT NULL,
	"completed_seconds" integer DEFAULT 0 NOT NULL,
	"failures_seconds" integer DEFAULT 0 NOT NULL,
	"added_unknown_queues" integer DEFAULT 0 NOT NULL,
	"completed_unknown_queues" integer DEFAULT 0 NOT NULL,
	"failures_unknown_queues" integer DEFAULT 0 NOT NULL,
	"queues" jsonb NOT NULL,
	CONSTRAINT "queue_history_pkey" PRIMARY KEY("connection_id","resolution_minutes","captured_at")
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "queue_history" ADD CONSTRAINT "queue_history_connection_id_redis_connection_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."redis_connection"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "queue_history_resolution_captured_at_idx" ON "queue_history" USING btree ("resolution_minutes","captured_at");
