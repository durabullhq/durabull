-- How long the Redis behind a connection could not be reached, and since when Durabull stopped
-- trying. All nullable, so releases that do not know these columns keep working; such a release
-- polls a suspended connection again until the next one takes over.
ALTER TABLE "redis_connection" ADD COLUMN IF NOT EXISTS "unreachable_since" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "redis_connection" ADD COLUMN IF NOT EXISTS "unreachable_checked_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "redis_connection" ADD COLUMN IF NOT EXISTS "unreachable_warned_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "redis_connection" ADD COLUMN IF NOT EXISTS "unreachable_suspended_at" timestamp with time zone;
