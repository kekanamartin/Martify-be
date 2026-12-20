-- Module 4B: retention runs, API clients, integration logs, and protection of financial records.
-- CreateTable
CREATE TABLE "retention_runs" (
    "id" UUID NOT NULL,
    "job" TEXT NOT NULL,
    "dry_run" BOOLEAN NOT NULL,
    "cutoff" TIMESTAMP(3) NOT NULL,
    "found" INTEGER NOT NULL,
    "removed" INTEGER NOT NULL,
    "items" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "retention_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "api_clients" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "key_hash" TEXT NOT NULL,
    "scopes" TEXT[],
    "created_by_id" UUID,
    "last_used_at" TIMESTAMP(3),
    "revoked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "api_clients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "integration_logs" (
    "id" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "reference" TEXT,
    "payload" JSONB,
    "detail" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "last_attempt_at" TIMESTAMP(3),
    "retried_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "integration_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "retention_runs_job_created_at_idx" ON "retention_runs"("job", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "api_clients_prefix_key" ON "api_clients"("prefix");

-- CreateIndex
CREATE UNIQUE INDEX "api_clients_key_hash_key" ON "api_clients"("key_hash");

-- CreateIndex
CREATE INDEX "integration_logs_provider_created_at_idx" ON "integration_logs"("provider", "created_at");

-- CreateIndex
CREATE INDEX "integration_logs_status_created_at_idx" ON "integration_logs"("status", "created_at");

-- CreateIndex
CREATE INDEX "integration_logs_reference_idx" ON "integration_logs"("reference");


-- Orders, payments, refunds, invoices, settlements and commission records are kept for the number of years in the setting
-- "retention.financial_records_years" (5 by default). Until then the database refuses to delete them, whatever screen or script tries.
-- A deliberate purge after the retention period sets martify.allow_financial_delete = 'on' for its own transaction.
CREATE OR REPLACE FUNCTION refuse_early_financial_delete() RETURNS trigger AS $$
DECLARE
  years numeric;
  made timestamp;
BEGIN
  IF current_setting('martify.allow_financial_delete', true) = 'on' THEN
    RETURN OLD;
  END IF;
  SELECT COALESCE((SELECT (value #>> '{}')::numeric FROM settings WHERE key = 'retention.financial_records_years'), 5) INTO years;
  made := (to_jsonb(OLD) ->> TG_ARGV[0])::timestamp;
  IF made > (now() AT TIME ZONE 'UTC') - make_interval(years => years::int) THEN
    RAISE EXCEPTION 'Order and financial records must be kept for % years. This record cannot be deleted yet.', years;
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

DO $$
DECLARE
  pair text[];
  pairs text[][] := ARRAY[
    ['orders', 'created_at'], ['vendor_orders', 'created_at'], ['order_items', 'created_at'], ['payments', 'created_at'], ['refunds', 'created_at'],
    ['invoices', 'issued_at'], ['settlements', 'created_at'], ['commission_entries', 'created_at'], ['wallet_top_ups', 'created_at'], ['payout_runs', 'created_at']
  ];
BEGIN
  FOREACH pair SLICE 1 IN ARRAY pairs LOOP
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = pair[1] AND column_name = pair[2]) THEN
      EXECUTE format('CREATE TRIGGER %I BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION refuse_early_financial_delete(%L)', pair[1] || '_keep_records', pair[1], pair[2]);
    END IF;
  END LOOP;
END $$;
