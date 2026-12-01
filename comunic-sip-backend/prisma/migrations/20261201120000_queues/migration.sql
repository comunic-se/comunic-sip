-- Fase 1 do controle de filas: vínculo empresa -> fila do PBX. O número da fila
-- é validado contra o bloco de números da empresa (extension_range), que no
-- Yeastar vale para ramais, filas, grupos e demais objetos.

-- CreateTable
CREATE TABLE "queue_link" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "pbx_id" TEXT NOT NULL,
    "pbx_queue_id" INTEGER NOT NULL,
    "queue_number" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "created_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "queue_link_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "queue_link_company_id_idx" ON "queue_link"("company_id");

-- CreateIndex
CREATE UNIQUE INDEX "queue_link_pbx_id_pbx_queue_id_key" ON "queue_link"("pbx_id", "pbx_queue_id");

-- CreateIndex
CREATE UNIQUE INDEX "queue_link_pbx_id_queue_number_key" ON "queue_link"("pbx_id", "queue_number");

-- AddForeignKey
ALTER TABLE "queue_link" ADD CONSTRAINT "queue_link_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "queue_link" ADD CONSTRAINT "queue_link_pbx_id_fkey" FOREIGN KEY ("pbx_id") REFERENCES "pbx"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
