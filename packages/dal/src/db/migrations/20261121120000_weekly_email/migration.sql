CREATE TABLE IF NOT EXISTS "weekly_email_opt_out" (
	"user_id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "weekly_email_delivery" (
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"week_start" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'claimed' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "weekly_email_delivery_pkey" PRIMARY KEY("organization_id","user_id","week_start")
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "weekly_email_opt_out" ADD CONSTRAINT "weekly_email_opt_out_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "weekly_email_delivery" ADD CONSTRAINT "weekly_email_delivery_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "weekly_email_delivery" ADD CONSTRAINT "weekly_email_delivery_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "weekly_email_delivery_user_idx" ON "weekly_email_delivery" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "weekly_email_delivery_week_start_idx" ON "weekly_email_delivery" USING btree ("week_start");
