ALTER TABLE "reading_counts" ADD COLUMN "read_count" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "entry_reading_counts" ADD COLUMN "read_count" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "entry_reading_metric_state" ADD COLUMN "read_started_on" date DEFAULT (now() at time zone 'UTC')::date NOT NULL;
