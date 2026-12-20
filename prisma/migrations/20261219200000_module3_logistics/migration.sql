-- Module 3: warehouses, inbound stock, transfers, shipments, Retail Points and returns.
-- CreateEnum
CREATE TYPE "InboundStatus" AS ENUM ('SUBMITTED', 'RECEIVING', 'RECEIVED', 'RECEIVED_WITH_DIFFERENCES', 'CANCELLED');

-- CreateEnum
CREATE TYPE "TransferStatus" AS ENUM ('REQUESTED', 'APPROVED', 'REJECTED', 'IN_TRANSIT', 'RECEIVED', 'RECEIVED_WITH_DIFFERENCES', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ShipmentKind" AS ENUM ('VENDOR_PICKUP', 'WAREHOUSE_TO_DC', 'DC_TO_RETAIL_POINT', 'HOME_DELIVERY', 'CUSTOMER_RETURN', 'RETURN_TO_SENDER');

-- CreateEnum
CREATE TYPE "ShipmentStatus" AS ENUM ('CREATED', 'ASSIGNED', 'PICKED_UP', 'IN_TRANSIT', 'ARRIVED', 'DELIVERED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ShipmentProvider" AS ENUM ('MOCK', 'SHIPDAY');

-- CreateEnum
CREATE TYPE "ManifestKind" AS ENUM ('WAREHOUSE_TO_DC', 'DC_TO_RETAIL_POINT');

-- CreateEnum
CREATE TYPE "ManifestStatus" AS ENUM ('OPEN', 'DISPATCHED', 'COMPLETED', 'COMPLETED_WITH_DISCREPANCIES');

-- CreateEnum
CREATE TYPE "DiscrepancyKind" AS ENUM ('MISSING', 'EXTRA', 'DAMAGED');

-- CreateEnum
CREATE TYPE "RetailPointParcelStatus" AS ENUM ('EXPECTED', 'RECEIVED', 'READY', 'COLLECTED', 'RETURNED');

-- CreateEnum
CREATE TYPE "RetailPointFeeType" AS ENUM ('COLLECTION', 'RETURN');

-- CreateEnum
CREATE TYPE "ReturnKind" AS ENUM ('CUSTOMER', 'UNCOLLECTED', 'FAILED_DELIVERY');

-- CreateEnum
CREATE TYPE "ReturnStatus" AS ENUM ('REQUESTED', 'APPROVED', 'REJECTED', 'IN_TRANSIT', 'RECEIVED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ReturnReason" AS ENUM ('CHANGE_OF_MIND', 'FAULTY', 'WRONG_ITEM', 'DAMAGED_ON_ARRIVAL', 'OTHER');

-- CreateEnum
CREATE TYPE "ReturnMethod" AS ENUM ('PICKUP', 'RETAIL_POINT_DROP_OFF');

-- CreateEnum
CREATE TYPE "ReturnOutcome" AS ENUM ('RESTOCK', 'DAMAGED');

-- AlterTable
ALTER TABLE "inventory_movements" ADD COLUMN     "bucket" TEXT NOT NULL DEFAULT 'ON_HAND',
ADD COLUMN     "created_by_role" TEXT,
ADD COLUMN     "quantity_after" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "quantity_before" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "reason" TEXT,
ADD COLUMN     "storage_location_id" UUID;

-- AlterTable
ALTER TABLE "notification_templates" ADD COLUMN     "send_sms" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "sms_body" TEXT;

-- AlterTable
ALTER TABLE "product_variants" ADD COLUMN     "martify_code" TEXT;

-- AlterTable
ALTER TABLE "products" ADD COLUMN     "martify_code" TEXT;

-- AlterTable
ALTER TABLE "vendor_orders" ADD COLUMN     "delivered_at" TIMESTAMP(3),
ADD COLUMN     "delivery_attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "dispatched_at" TIMESTAMP(3),
ADD COLUMN     "package_count" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "packed_at" TIMESTAMP(3),
ADD COLUMN     "packed_by_id" UUID,
ADD COLUMN     "packed_weight_kg" DECIMAL(10,3),
ADD COLUMN     "pick_started_at" TIMESTAMP(3),
ADD COLUMN     "picked_by_id" UUID;

-- CreateTable
CREATE TABLE "inbound_shipments" (
    "id" UUID NOT NULL,
    "reference" TEXT NOT NULL,
    "vendor_id" UUID NOT NULL,
    "warehouse_id" UUID NOT NULL,
    "status" "InboundStatus" NOT NULL DEFAULT 'SUBMITTED',
    "carrier" TEXT,
    "expected_at" TIMESTAMP(3),
    "notes" TEXT,
    "receiving_note" TEXT,
    "created_by_id" UUID,
    "received_by_id" UUID,
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "inbound_shipments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inbound_items" (
    "id" UUID NOT NULL,
    "inbound_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "variant_id" UUID,
    "expected_qty" INTEGER NOT NULL,
    "received_qty" INTEGER NOT NULL DEFAULT 0,
    "damaged_qty" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "inbound_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stock_transfers" (
    "id" UUID NOT NULL,
    "reference" TEXT NOT NULL,
    "from_warehouse_id" UUID NOT NULL,
    "to_warehouse_id" UUID NOT NULL,
    "status" "TransferStatus" NOT NULL DEFAULT 'REQUESTED',
    "reason" TEXT,
    "decision_note" TEXT,
    "requested_by_id" UUID,
    "approved_by_id" UUID,
    "dispatched_by_id" UUID,
    "received_by_id" UUID,
    "requested_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "approved_at" TIMESTAMP(3),
    "dispatched_at" TIMESTAMP(3),
    "received_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "stock_transfers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stock_transfer_items" (
    "id" UUID NOT NULL,
    "transfer_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "variant_id" UUID,
    "quantity" INTEGER NOT NULL,
    "dispatched_qty" INTEGER NOT NULL DEFAULT 0,
    "received_qty" INTEGER NOT NULL DEFAULT 0,
    "damaged_qty" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "stock_transfer_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pick_lines" (
    "id" UUID NOT NULL,
    "vendor_order_id" UUID NOT NULL,
    "order_item_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "variant_id" UUID,
    "inventory_id" UUID,
    "storage_location_code" TEXT,
    "quantity" INTEGER NOT NULL,
    "picked_qty" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "pick_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shipments" (
    "id" UUID NOT NULL,
    "vendor_order_id" UUID NOT NULL,
    "kind" "ShipmentKind" NOT NULL,
    "status" "ShipmentStatus" NOT NULL DEFAULT 'CREATED',
    "provider" "ShipmentProvider" NOT NULL DEFAULT 'MOCK',
    "provider_order_id" TEXT,
    "tracking_url" TEXT,
    "driver_id" UUID,
    "from_label" TEXT NOT NULL,
    "to_label" TEXT NOT NULL,
    "from_warehouse_id" UUID,
    "from_dc_id" UUID,
    "to_dc_id" UUID,
    "to_retail_point_id" UUID,
    "from_retail_point_id" UUID,
    "to_warehouse_id" UUID,
    "manifest_id" UUID,
    "return_request_id" UUID,
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "failure_reason" TEXT,
    "picked_up_at" TIMESTAMP(3),
    "delivered_at" TIMESTAMP(3),
    "pod_name" TEXT,
    "pod_note" TEXT,
    "pod_photo_key" TEXT,
    "pod_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shipments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shipment_events" (
    "id" UUID NOT NULL,
    "vendor_order_id" UUID NOT NULL,
    "shipment_id" UUID,
    "type" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "location" TEXT,
    "source" TEXT NOT NULL,
    "actor_id" UUID,
    "actor_role" TEXT,
    "internal" JSONB,
    "visible" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shipment_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shipment_webhook_events" (
    "id" UUID NOT NULL,
    "event_key" TEXT NOT NULL,
    "provider_order_id" TEXT,
    "event" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "detail" TEXT,
    "payload" JSONB NOT NULL,
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shipment_webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "manifests" (
    "id" UUID NOT NULL,
    "reference" TEXT NOT NULL,
    "kind" "ManifestKind" NOT NULL,
    "status" "ManifestStatus" NOT NULL DEFAULT 'OPEN',
    "from_warehouse_id" UUID,
    "from_dc_id" UUID,
    "to_dc_id" UUID,
    "to_retail_point_id" UUID,
    "route_name" TEXT,
    "driver_id" UUID,
    "created_by_id" UUID,
    "dispatched_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "manifests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "manifest_parcels" (
    "id" UUID NOT NULL,
    "manifest_id" UUID NOT NULL,
    "vendor_order_id" UUID NOT NULL,
    "added_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "received_at" TIMESTAMP(3),

    CONSTRAINT "manifest_parcels_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "manifest_discrepancies" (
    "id" UUID NOT NULL,
    "manifest_id" UUID,
    "vendor_order_id" UUID,
    "tracking_number" TEXT NOT NULL,
    "kind" "DiscrepancyKind" NOT NULL,
    "note" TEXT,
    "at_type" TEXT NOT NULL,
    "at_id" UUID NOT NULL,
    "resolved" BOOLEAN NOT NULL DEFAULT false,
    "resolution_note" TEXT,
    "created_by_id" UUID,
    "resolved_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMP(3),

    CONSTRAINT "manifest_discrepancies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "retail_point_parcels" (
    "id" UUID NOT NULL,
    "vendor_order_id" UUID NOT NULL,
    "retail_point_id" UUID NOT NULL,
    "status" "RetailPointParcelStatus" NOT NULL DEFAULT 'EXPECTED',
    "received_at" TIMESTAMP(3),
    "ready_at" TIMESTAMP(3),
    "hold_until" TIMESTAMP(3),
    "otp_hash" TEXT,
    "otp_expires_at" TIMESTAMP(3),
    "otp_attempts" INTEGER NOT NULL DEFAULT 0,
    "locked_until" TIMESTAMP(3),
    "reminders_sent" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "hold_expired_notice_at" TIMESTAMP(3),
    "collected_at" TIMESTAMP(3),
    "collected_by_id" UUID,
    "returned_at" TIMESTAMP(3),
    "returned_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "retail_point_parcels_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "retail_point_fees" (
    "id" UUID NOT NULL,
    "retail_point_id" UUID NOT NULL,
    "vendor_order_id" UUID,
    "return_request_id" UUID,
    "type" "RetailPointFeeType" NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "created_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "retail_point_fees_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "return_requests" (
    "id" UUID NOT NULL,
    "reference" TEXT NOT NULL,
    "order_id" UUID NOT NULL,
    "vendor_order_id" UUID NOT NULL,
    "kind" "ReturnKind" NOT NULL DEFAULT 'CUSTOMER',
    "status" "ReturnStatus" NOT NULL DEFAULT 'REQUESTED',
    "reason" "ReturnReason",
    "window" TEXT,
    "details" TEXT,
    "method" "ReturnMethod",
    "drop_off_retail_point_id" UUID,
    "pickup_address" JSONB,
    "warehouse_id" UUID,
    "decision_note" TEXT,
    "requested_by_id" UUID,
    "decided_by_id" UUID,
    "received_by_id" UUID,
    "requested_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_at" TIMESTAMP(3),
    "in_transit_at" TIMESTAMP(3),
    "received_at" TIMESTAMP(3),
    "refund_status" TEXT NOT NULL DEFAULT 'NOT_STARTED',
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "return_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "return_items" (
    "id" UUID NOT NULL,
    "return_id" UUID NOT NULL,
    "order_item_id" UUID NOT NULL,
    "quantity" INTEGER NOT NULL,
    "received_qty" INTEGER NOT NULL DEFAULT 0,
    "outcome" "ReturnOutcome",
    "outcome_note" TEXT,

    CONSTRAINT "return_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "inbound_shipments_reference_key" ON "inbound_shipments"("reference");

-- CreateIndex
CREATE INDEX "inbound_shipments_warehouse_id_status_idx" ON "inbound_shipments"("warehouse_id", "status");

-- CreateIndex
CREATE INDEX "inbound_shipments_vendor_id_created_at_idx" ON "inbound_shipments"("vendor_id", "created_at");

-- CreateIndex
CREATE INDEX "inbound_items_inbound_id_idx" ON "inbound_items"("inbound_id");

-- CreateIndex
CREATE UNIQUE INDEX "stock_transfers_reference_key" ON "stock_transfers"("reference");

-- CreateIndex
CREATE INDEX "stock_transfers_status_idx" ON "stock_transfers"("status");

-- CreateIndex
CREATE INDEX "stock_transfer_items_transfer_id_idx" ON "stock_transfer_items"("transfer_id");

-- CreateIndex
CREATE INDEX "pick_lines_vendor_order_id_idx" ON "pick_lines"("vendor_order_id");

-- CreateIndex
CREATE UNIQUE INDEX "shipments_provider_order_id_key" ON "shipments"("provider_order_id");

-- CreateIndex
CREATE INDEX "shipments_vendor_order_id_idx" ON "shipments"("vendor_order_id");

-- CreateIndex
CREATE INDEX "shipments_driver_id_status_idx" ON "shipments"("driver_id", "status");

-- CreateIndex
CREATE INDEX "shipments_status_idx" ON "shipments"("status");

-- CreateIndex
CREATE INDEX "shipment_events_vendor_order_id_created_at_idx" ON "shipment_events"("vendor_order_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "shipment_webhook_events_event_key_key" ON "shipment_webhook_events"("event_key");

-- CreateIndex
CREATE UNIQUE INDEX "manifests_reference_key" ON "manifests"("reference");

-- CreateIndex
CREATE INDEX "manifests_status_kind_idx" ON "manifests"("status", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "manifest_parcels_manifest_id_vendor_order_id_key" ON "manifest_parcels"("manifest_id", "vendor_order_id");

-- CreateIndex
CREATE INDEX "manifest_discrepancies_at_type_at_id_resolved_idx" ON "manifest_discrepancies"("at_type", "at_id", "resolved");

-- CreateIndex
CREATE UNIQUE INDEX "retail_point_parcels_vendor_order_id_key" ON "retail_point_parcels"("vendor_order_id");

-- CreateIndex
CREATE INDEX "retail_point_parcels_retail_point_id_status_idx" ON "retail_point_parcels"("retail_point_id", "status");

-- CreateIndex
CREATE INDEX "retail_point_parcels_status_hold_until_idx" ON "retail_point_parcels"("status", "hold_until");

-- CreateIndex
CREATE INDEX "retail_point_fees_retail_point_id_created_at_idx" ON "retail_point_fees"("retail_point_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "return_requests_reference_key" ON "return_requests"("reference");

-- CreateIndex
CREATE INDEX "return_requests_status_idx" ON "return_requests"("status");

-- CreateIndex
CREATE INDEX "return_requests_vendor_order_id_idx" ON "return_requests"("vendor_order_id");

-- CreateIndex
CREATE INDEX "return_items_return_id_idx" ON "return_items"("return_id");

-- CreateIndex
CREATE INDEX "inventory_movements_created_at_idx" ON "inventory_movements"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "product_variants_martify_code_key" ON "product_variants"("martify_code");

-- CreateIndex
CREATE UNIQUE INDEX "products_martify_code_key" ON "products"("martify_code");

-- AddForeignKey
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inbound_shipments" ADD CONSTRAINT "inbound_shipments_vendor_id_fkey" FOREIGN KEY ("vendor_id") REFERENCES "vendors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inbound_shipments" ADD CONSTRAINT "inbound_shipments_warehouse_id_fkey" FOREIGN KEY ("warehouse_id") REFERENCES "warehouses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inbound_items" ADD CONSTRAINT "inbound_items_inbound_id_fkey" FOREIGN KEY ("inbound_id") REFERENCES "inbound_shipments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inbound_items" ADD CONSTRAINT "inbound_items_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inbound_items" ADD CONSTRAINT "inbound_items_variant_id_fkey" FOREIGN KEY ("variant_id") REFERENCES "product_variants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_transfers" ADD CONSTRAINT "stock_transfers_from_warehouse_id_fkey" FOREIGN KEY ("from_warehouse_id") REFERENCES "warehouses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_transfers" ADD CONSTRAINT "stock_transfers_to_warehouse_id_fkey" FOREIGN KEY ("to_warehouse_id") REFERENCES "warehouses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_transfer_items" ADD CONSTRAINT "stock_transfer_items_transfer_id_fkey" FOREIGN KEY ("transfer_id") REFERENCES "stock_transfers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_transfer_items" ADD CONSTRAINT "stock_transfer_items_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_transfer_items" ADD CONSTRAINT "stock_transfer_items_variant_id_fkey" FOREIGN KEY ("variant_id") REFERENCES "product_variants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pick_lines" ADD CONSTRAINT "pick_lines_vendor_order_id_fkey" FOREIGN KEY ("vendor_order_id") REFERENCES "vendor_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pick_lines" ADD CONSTRAINT "pick_lines_order_item_id_fkey" FOREIGN KEY ("order_item_id") REFERENCES "order_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shipments" ADD CONSTRAINT "shipments_vendor_order_id_fkey" FOREIGN KEY ("vendor_order_id") REFERENCES "vendor_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shipments" ADD CONSTRAINT "shipments_driver_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "delivery_partners"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shipment_events" ADD CONSTRAINT "shipment_events_vendor_order_id_fkey" FOREIGN KEY ("vendor_order_id") REFERENCES "vendor_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shipment_events" ADD CONSTRAINT "shipment_events_shipment_id_fkey" FOREIGN KEY ("shipment_id") REFERENCES "shipments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "manifests" ADD CONSTRAINT "manifests_from_dc_id_fkey" FOREIGN KEY ("from_dc_id") REFERENCES "distribution_centres"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "manifests" ADD CONSTRAINT "manifests_to_dc_id_fkey" FOREIGN KEY ("to_dc_id") REFERENCES "distribution_centres"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "manifests" ADD CONSTRAINT "manifests_to_retail_point_id_fkey" FOREIGN KEY ("to_retail_point_id") REFERENCES "retail_points"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "manifest_parcels" ADD CONSTRAINT "manifest_parcels_manifest_id_fkey" FOREIGN KEY ("manifest_id") REFERENCES "manifests"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "manifest_parcels" ADD CONSTRAINT "manifest_parcels_vendor_order_id_fkey" FOREIGN KEY ("vendor_order_id") REFERENCES "vendor_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "manifest_discrepancies" ADD CONSTRAINT "manifest_discrepancies_manifest_id_fkey" FOREIGN KEY ("manifest_id") REFERENCES "manifests"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "retail_point_parcels" ADD CONSTRAINT "retail_point_parcels_vendor_order_id_fkey" FOREIGN KEY ("vendor_order_id") REFERENCES "vendor_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "retail_point_parcels" ADD CONSTRAINT "retail_point_parcels_retail_point_id_fkey" FOREIGN KEY ("retail_point_id") REFERENCES "retail_points"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "retail_point_fees" ADD CONSTRAINT "retail_point_fees_retail_point_id_fkey" FOREIGN KEY ("retail_point_id") REFERENCES "retail_points"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "return_requests" ADD CONSTRAINT "return_requests_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "return_requests" ADD CONSTRAINT "return_requests_vendor_order_id_fkey" FOREIGN KEY ("vendor_order_id") REFERENCES "vendor_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "return_items" ADD CONSTRAINT "return_items_return_id_fkey" FOREIGN KEY ("return_id") REFERENCES "return_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "return_items" ADD CONSTRAINT "return_items_order_item_id_fkey" FOREIGN KEY ("order_item_id") REFERENCES "order_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Safety nets the application also checks: quantities can never go negative.
ALTER TABLE "inbound_items" ADD CONSTRAINT "inbound_items_quantities_valid" CHECK ("expected_qty" > 0 AND "received_qty" >= 0 AND "damaged_qty" >= 0);
ALTER TABLE "stock_transfer_items" ADD CONSTRAINT "stock_transfer_items_quantities_valid" CHECK ("quantity" > 0 AND "dispatched_qty" >= 0 AND "received_qty" >= 0 AND "damaged_qty" >= 0);
ALTER TABLE "pick_lines" ADD CONSTRAINT "pick_lines_quantities_valid" CHECK ("quantity" > 0 AND "picked_qty" >= 0 AND "picked_qty" <= "quantity");
ALTER TABLE "return_items" ADD CONSTRAINT "return_items_quantities_valid" CHECK ("quantity" > 0 AND "received_qty" >= 0 AND "received_qty" <= "quantity");
ALTER TABLE "inventory" ADD CONSTRAINT "inventory_reserved_within_on_hand" CHECK ("quantity_reserved" <= "quantity_on_hand") NOT VALID;
