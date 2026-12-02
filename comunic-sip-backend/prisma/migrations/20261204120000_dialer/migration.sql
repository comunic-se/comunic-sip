-- Disparador de ligações: fila do disparador por ramal, campanhas e números.

-- CreateTable
CREATE TABLE "dialer_queue" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "pbx_id" TEXT NOT NULL,
    "extension" TEXT NOT NULL,
    "pbx_queue_id" INTEGER NOT NULL,
    "queue_number" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dialer_queue_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dial_campaign" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "owner_user_id" TEXT NOT NULL,
    "extension" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'READY',
    "ring_seconds" INTEGER NOT NULL DEFAULT 30,
    "interval_sec" INTEGER NOT NULL DEFAULT 3,
    "hour_start" TEXT,
    "hour_end" TEXT,
    "dial_prefix" TEXT NOT NULL DEFAULT '',
    "crm_panel_id" TEXT,
    "crm_panel_title" TEXT,
    "crm_step_id" TEXT,
    "crm_step_title" TEXT,
    "crm_opts" JSONB,
    "started_by" JSONB,
    "last_error" TEXT,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "started_at" TIMESTAMP(3),
    "finished_at" TIMESTAMP(3),

    CONSTRAINT "dial_campaign_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dial_target" (
    "id" TEXT NOT NULL,
    "campaign_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "phone" TEXT NOT NULL,
    "name" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "detail" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_at" TIMESTAMP(3),
    "answered_at" TIMESTAMP(3),
    "talk_seconds" INTEGER,
    "pbx_call_id" TEXT,
    "card_id" TEXT,
    "card_key" TEXT,
    "card_error" TEXT,

    CONSTRAINT "dial_target_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "dialer_queue_pbx_id_extension_key" ON "dialer_queue"("pbx_id", "extension");

-- CreateIndex
CREATE UNIQUE INDEX "dialer_queue_pbx_id_queue_number_key" ON "dialer_queue"("pbx_id", "queue_number");

-- CreateIndex
CREATE INDEX "dialer_queue_company_id_idx" ON "dialer_queue"("company_id");

-- CreateIndex
CREATE INDEX "dial_campaign_company_id_created_at_idx" ON "dial_campaign"("company_id", "created_at");

-- CreateIndex
CREATE INDEX "dial_campaign_status_idx" ON "dial_campaign"("status");

-- CreateIndex
CREATE UNIQUE INDEX "dial_target_campaign_id_phone_key" ON "dial_target"("campaign_id", "phone");

-- CreateIndex
CREATE INDEX "dial_target_campaign_id_status_position_idx" ON "dial_target"("campaign_id", "status", "position");

-- AddForeignKey
ALTER TABLE "dial_target" ADD CONSTRAINT "dial_target_campaign_id_fkey" FOREIGN KEY ("campaign_id") REFERENCES "dial_campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;
