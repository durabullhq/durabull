-- Who did what in an organization. Names are copied in, so an entry stays readable after the
-- person, connection or queue is gone. Only the organization itself takes its entries with it.
CREATE TABLE IF NOT EXISTS "organization_activity" (
	"id" uuid PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"organization_id" text NOT NULL REFERENCES "organization"("id") ON DELETE CASCADE,
	"source" text NOT NULL,
	"actor_id" text,
	"actor_name" text,
	"action" text NOT NULL,
	"outcome" text DEFAULT 'success' NOT NULL,
	"connection_id" text,
	"connection_name" text,
	"queue_name" text,
	"target_id" text,
	"target_name" text,
	"count" integer,
	"detail" jsonb
);
--> statement-breakpoint
-- Ids are UUIDv7, so this lists newest first. The primary key serves the age-based cleanup.
CREATE INDEX IF NOT EXISTS "organization_activity_org_id_idx" ON "organization_activity" ("organization_id","id");
--> statement-breakpoint
-- Changes made over MCP are listed from their existing audit rows, never stored twice. These
-- columns are only filled for changes, and only rows that have them enter the index.
ALTER TABLE "mcp_audit_event" ADD COLUMN IF NOT EXISTS "actor_name" text;
--> statement-breakpoint
ALTER TABLE "mcp_audit_event" ADD COLUMN IF NOT EXISTS "client_name" text;
--> statement-breakpoint
ALTER TABLE "mcp_audit_event" ADD COLUMN IF NOT EXISTS "connection_name" text;
--> statement-breakpoint
ALTER TABLE "mcp_audit_event" ADD COLUMN IF NOT EXISTS "queue_name" text;
--> statement-breakpoint
ALTER TABLE "mcp_audit_event" ADD COLUMN IF NOT EXISTS "target_id" text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mcp_audit_event_org_change_idx" ON "mcp_audit_event" ("organization_id","id") WHERE "actor_name" IS NOT NULL;
