ALTER TABLE "oauth_grants" ADD COLUMN "all_workspaces" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_tokens" ADD COLUMN "all_workspaces" boolean DEFAULT false NOT NULL;