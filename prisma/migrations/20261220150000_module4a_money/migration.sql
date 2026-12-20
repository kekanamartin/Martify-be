-- CreateEnum
CREATE TYPE "WalletType" AS ENUM ('CUSTOMER', 'VENDOR', 'RETAIL_POINT', 'DELIVERY_PARTNER', 'MARTIFY');

-- CreateEnum
CREATE TYPE "LedgerBucket" AS ENUM ('AVAILABLE', 'PENDING', 'RESERVED');

-- CreateEnum
CREATE TYPE "PayoutRunStatus" AS ENUM ('DRAFT', 'APPROVED', 'PAID', 'CANCELLED');

-- CreateEnum
CREATE TYPE "SettlementStatus" AS ENUM ('CREATED', 'APPROVED', 'PAID', 'CARRIED_OVER', 'ON_HOLD');

-- CreateEnum
CREATE TYPE "TopUpStatus" AS ENUM ('PENDING', 'COMPLETE', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "DisputeStatus" AS ENUM ('OPEN', 'REFUNDED', 'PARTIALLY_REFUNDED', 'REJECTED');

-- AlterTable
ALTER TABLE "order_items" ADD COLUMN     "commission_rule_id" UUID;

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "wallet_amount" DECIMAL(12,2) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "refunds" ADD COLUMN     "commission_reverse" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN     "delivery_amount" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN     "destination" TEXT NOT NULL DEFAULT 'ORIGINAL',
ADD COLUMN     "dispute_id" UUID,
ADD COLUMN     "goods_amount" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN     "martify_reverse" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN     "return_request_id" UUID,
ADD COLUMN     "vendor_reverse" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN     "wallet_amount" DECIMAL(12,2) NOT NULL DEFAULT 0,
ALTER COLUMN "payment_id" DROP NOT NULL;

-- AlterTable
ALTER TABLE "retail_point_fees" ADD COLUMN     "reversed_amount" DECIMAL(12,2) NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "refund_items" (
    "id" UUID NOT NULL,
    "refund_id" UUID NOT NULL,
    "order_item_id" UUID NOT NULL,
    "quantity" INTEGER NOT NULL,
    "goods_amount" DECIMAL(12,2) NOT NULL,
    "vendor_amount" DECIMAL(12,2) NOT NULL,
    "commission_amount" DECIMAL(12,2) NOT NULL,

    CONSTRAINT "refund_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wallets" (
    "id" UUID NOT NULL,
    "type" "WalletType" NOT NULL,
    "owner_id" UUID,
    "owner_key" TEXT NOT NULL,
    "available" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "pending" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "reserved" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "top_up_total" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "wallets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_postings" (
    "id" UUID NOT NULL,
    "reference" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "source_type" TEXT NOT NULL,
    "source_id" TEXT,
    "order_id" UUID,
    "created_by_id" UUID,
    "created_by_role" TEXT NOT NULL DEFAULT 'SYSTEM',
    "reverses_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_postings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_lines" (
    "id" UUID NOT NULL,
    "posting_id" UUID NOT NULL,
    "wallet_id" UUID,
    "bucket" "LedgerBucket",
    "external" TEXT,
    "direction" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "memo" TEXT,
    "vendor_order_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ledger_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "commission_rules" (
    "id" UUID NOT NULL,
    "category_id" UUID,
    "vendor_id" UUID,
    "rate_pct" DECIMAL(5,2) NOT NULL,
    "effective_from" TIMESTAMP(3) NOT NULL,
    "effective_to" TIMESTAMP(3),
    "note" TEXT,
    "created_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "commission_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "commission_entries" (
    "id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "order_id" UUID NOT NULL,
    "vendor_order_id" UUID NOT NULL,
    "vendor_id" UUID NOT NULL,
    "order_item_id" UUID NOT NULL,
    "refund_id" UUID,
    "rule_id" UUID,
    "rule_label" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "rate_pct" DECIMAL(5,2) NOT NULL,
    "base_amount" DECIMAL(12,2) NOT NULL,
    "commission_amount" DECIMAL(12,2) NOT NULL,
    "commission_vat" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "sales_vat" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "commission_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payout_runs" (
    "id" UUID NOT NULL,
    "reference" TEXT NOT NULL,
    "status" "PayoutRunStatus" NOT NULL DEFAULT 'DRAFT',
    "cutoff_at" TIMESTAMP(3) NOT NULL,
    "created_by_id" UUID,
    "approved_by_id" UUID,
    "approved_at" TIMESTAMP(3),
    "paid_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payout_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "settlements" (
    "id" UUID NOT NULL,
    "reference" TEXT NOT NULL,
    "run_id" UUID NOT NULL,
    "vendor_id" UUID NOT NULL,
    "status" "SettlementStatus" NOT NULL DEFAULT 'CREATED',
    "sales_amount" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "commission_amount" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "commission_vat" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "sales_vat" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "refund_amount" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "other_amount" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "net_amount" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "vat_registered" BOOLEAN NOT NULL DEFAULT false,
    "bank_verified" BOOLEAN NOT NULL DEFAULT false,
    "note" TEXT,
    "paid_reference" TEXT,
    "paid_at" TIMESTAMP(3),
    "paid_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "settlements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "settlement_lines" (
    "id" UUID NOT NULL,
    "settlement_id" UUID NOT NULL,
    "vendor_order_id" UUID,
    "kind" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,

    CONSTRAINT "settlement_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wallet_top_ups" (
    "id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "reference" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "fee_amount" DECIMAL(12,2),
    "status" "TopUpStatus" NOT NULL DEFAULT 'PENDING',
    "provider_payment_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMP(3),

    CONSTRAINT "wallet_top_ups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "disputes" (
    "id" UUID NOT NULL,
    "ticket_id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "vendor_order_id" UUID,
    "status" "DisputeStatus" NOT NULL DEFAULT 'OPEN',
    "decision_note" TEXT,
    "refund_id" UUID,
    "decided_by_id" UUID,
    "decided_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "disputes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "refund_items_refund_id_idx" ON "refund_items"("refund_id");

-- CreateIndex
CREATE INDEX "refund_items_order_item_id_idx" ON "refund_items"("order_item_id");

-- CreateIndex
CREATE UNIQUE INDEX "wallets_owner_key_key" ON "wallets"("owner_key");

-- CreateIndex
CREATE INDEX "wallets_type_idx" ON "wallets"("type");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_postings_reference_key" ON "ledger_postings"("reference");

-- CreateIndex
CREATE UNIQUE INDEX "ledger_postings_reverses_id_key" ON "ledger_postings"("reverses_id");

-- CreateIndex
CREATE INDEX "ledger_postings_source_type_source_id_idx" ON "ledger_postings"("source_type", "source_id");

-- CreateIndex
CREATE INDEX "ledger_postings_order_id_idx" ON "ledger_postings"("order_id");

-- CreateIndex
CREATE INDEX "ledger_postings_created_at_idx" ON "ledger_postings"("created_at");

-- CreateIndex
CREATE INDEX "ledger_lines_wallet_id_bucket_created_at_idx" ON "ledger_lines"("wallet_id", "bucket", "created_at");

-- CreateIndex
CREATE INDEX "ledger_lines_posting_id_idx" ON "ledger_lines"("posting_id");

-- CreateIndex
CREATE INDEX "ledger_lines_vendor_order_id_idx" ON "ledger_lines"("vendor_order_id");

-- CreateIndex
CREATE INDEX "commission_rules_category_id_vendor_id_effective_from_idx" ON "commission_rules"("category_id", "vendor_id", "effective_from");

-- CreateIndex
CREATE INDEX "commission_entries_vendor_id_created_at_idx" ON "commission_entries"("vendor_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "commission_entries_order_item_id_kind_refund_id_key" ON "commission_entries"("order_item_id", "kind", "refund_id");

-- CreateIndex
CREATE UNIQUE INDEX "payout_runs_reference_key" ON "payout_runs"("reference");

-- CreateIndex
CREATE INDEX "payout_runs_status_created_at_idx" ON "payout_runs"("status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "settlements_reference_key" ON "settlements"("reference");

-- CreateIndex
CREATE INDEX "settlements_vendor_id_created_at_idx" ON "settlements"("vendor_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "settlements_run_id_vendor_id_key" ON "settlements"("run_id", "vendor_id");

-- CreateIndex
CREATE INDEX "settlement_lines_settlement_id_idx" ON "settlement_lines"("settlement_id");

-- CreateIndex
CREATE INDEX "settlement_lines_vendor_order_id_idx" ON "settlement_lines"("vendor_order_id");

-- CreateIndex
CREATE UNIQUE INDEX "wallet_top_ups_reference_key" ON "wallet_top_ups"("reference");

-- CreateIndex
CREATE UNIQUE INDEX "wallet_top_ups_provider_payment_id_key" ON "wallet_top_ups"("provider_payment_id");

-- CreateIndex
CREATE INDEX "wallet_top_ups_customer_id_created_at_idx" ON "wallet_top_ups"("customer_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "disputes_ticket_id_key" ON "disputes"("ticket_id");

-- CreateIndex
CREATE INDEX "disputes_status_idx" ON "disputes"("status");

-- CreateIndex
CREATE UNIQUE INDEX "refunds_return_request_id_key" ON "refunds"("return_request_id");

-- CreateIndex
CREATE INDEX "refunds_vendor_order_id_idx" ON "refunds"("vendor_order_id");

-- AddForeignKey
ALTER TABLE "refund_items" ADD CONSTRAINT "refund_items_refund_id_fkey" FOREIGN KEY ("refund_id") REFERENCES "refunds"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refund_items" ADD CONSTRAINT "refund_items_order_item_id_fkey" FOREIGN KEY ("order_item_id") REFERENCES "order_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_lines" ADD CONSTRAINT "ledger_lines_posting_id_fkey" FOREIGN KEY ("posting_id") REFERENCES "ledger_postings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_lines" ADD CONSTRAINT "ledger_lines_wallet_id_fkey" FOREIGN KEY ("wallet_id") REFERENCES "wallets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_lines" ADD CONSTRAINT "ledger_lines_vendor_order_id_fkey" FOREIGN KEY ("vendor_order_id") REFERENCES "vendor_orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commission_rules" ADD CONSTRAINT "commission_rules_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commission_rules" ADD CONSTRAINT "commission_rules_vendor_id_fkey" FOREIGN KEY ("vendor_id") REFERENCES "vendors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commission_entries" ADD CONSTRAINT "commission_entries_order_item_id_fkey" FOREIGN KEY ("order_item_id") REFERENCES "order_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commission_entries" ADD CONSTRAINT "commission_entries_vendor_order_id_fkey" FOREIGN KEY ("vendor_order_id") REFERENCES "vendor_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "settlements" ADD CONSTRAINT "settlements_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "payout_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "settlements" ADD CONSTRAINT "settlements_vendor_id_fkey" FOREIGN KEY ("vendor_id") REFERENCES "vendors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "settlement_lines" ADD CONSTRAINT "settlement_lines_settlement_id_fkey" FOREIGN KEY ("settlement_id") REFERENCES "settlements"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- The ledger is append-only: a posting or a line can never be changed or removed. Mistakes are fixed with a reversing posting.
CREATE OR REPLACE FUNCTION ledger_refuse_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'The ledger cannot be changed or deleted. Post a reversing entry instead.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER ledger_postings_append_only BEFORE UPDATE OR DELETE ON "ledger_postings" FOR EACH ROW EXECUTE FUNCTION ledger_refuse_change();
CREATE TRIGGER ledger_lines_append_only BEFORE UPDATE OR DELETE ON "ledger_lines" FOR EACH ROW EXECUTE FUNCTION ledger_refuse_change();

-- A line belongs to exactly one account (a wallet bucket or an outside account) and has a positive amount.
ALTER TABLE "ledger_lines" ADD CONSTRAINT "ledger_lines_one_account" CHECK (
  (("wallet_id" IS NOT NULL AND "bucket" IS NOT NULL AND "external" IS NULL) OR ("wallet_id" IS NULL AND "bucket" IS NULL AND "external" IS NOT NULL))
  AND "amount" > 0 AND "direction" IN ('DEBIT', 'CREDIT')
);

-- CreateTable
CREATE TABLE "reconciliation_runs" (
    "id" UUID NOT NULL,
    "ok" BOOLEAN NOT NULL,
    "difference_cents" BIGINT NOT NULL DEFAULT 0,
    "details" JSONB NOT NULL,
    "ran_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "reconciliation_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "reconciliation_runs_created_at_idx" ON "reconciliation_runs"("created_at");
