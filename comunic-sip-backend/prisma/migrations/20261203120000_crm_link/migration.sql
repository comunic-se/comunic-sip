-- Vínculo da chamada a um card do CRM feito na extensão durante a ligação.
-- O backend anota no card quando a chamada entra no CDR (e a transcrição depois).

-- CreateTable
CREATE TABLE "crm_link" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "actor" JSONB NOT NULL,
    "extension" TEXT,
    "phone" TEXT NOT NULL,
    "direction" TEXT,
    "seen_at" TIMESTAMP(3) NOT NULL,
    "ended_at" TIMESTAMP(3),
    "card_id" TEXT NOT NULL,
    "card_key" TEXT,
    "card_title" TEXT,
    "created_card" BOOLEAN NOT NULL DEFAULT false,
    "note" TEXT,
    "opts" JSONB NOT NULL,
    "base_url" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "call_id" TEXT,
    "error" TEXT,
    "noted_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "crm_link_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "crm_link_status_created_at_idx" ON "crm_link"("status", "created_at");

-- CreateIndex
CREATE INDEX "crm_link_company_id_user_id_idx" ON "crm_link"("company_id", "user_id");
