CREATE TABLE "mind_connections" (
	"org_id" text PRIMARY KEY NOT NULL,
	"api_key_enc" text NOT NULL,
	"key_hint" text NOT NULL,
	"calendar_aware" boolean DEFAULT true NOT NULL,
	"connected_by" text,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_tested_at" timestamp with time zone,
	"last_sync_at" timestamp with time zone,
	"last_sync_status" text,
	"last_error" text
);
--> statement-breakpoint
CREATE TABLE "mind_sync" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" serial NOT NULL,
	"org_id" text NOT NULL,
	"file_id" text,
	"envelope_id" text,
	"event" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"progress" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_error" text,
	"next_attempt_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN "mind_contact_id" text;--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN "mind_brief" jsonb;--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN "mind_brief_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mind_connections" ADD CONSTRAINT "mind_connections_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mind_connections" ADD CONSTRAINT "mind_connections_connected_by_users_id_fk" FOREIGN KEY ("connected_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mind_sync" ADD CONSTRAINT "mind_sync_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mind_sync" ADD CONSTRAINT "mind_sync_file_id_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."files"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mind_sync" ADD CONSTRAINT "mind_sync_envelope_id_envelopes_id_fk" FOREIGN KEY ("envelope_id") REFERENCES "public"."envelopes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mind_sync_pending_idx" ON "mind_sync" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "mind_sync_file_idx" ON "mind_sync" USING btree ("org_id","file_id","seq");