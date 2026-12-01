-- Transcrição e resumo por IA do PBX (cdr/aidownload v2.0), um registro por trecho (leg)
-- da chamada, só de chamadas já gravadas em "calls". pbx.ai_synced_at = última coleta.

-- AlterTable
ALTER TABLE "pbx" ADD COLUMN     "ai_synced_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "call_transcript" (
    "id" TEXT NOT NULL,
    "call_id" TEXT NOT NULL,
    "pbx_id" TEXT NOT NULL,
    "leg_id" TEXT NOT NULL,
    "leg_time" TIMESTAMP(3),
    "segments" JSONB NOT NULL,
    "summary" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "call_transcript_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "call_transcript_call_id_idx" ON "call_transcript"("call_id");

-- CreateIndex
CREATE UNIQUE INDEX "call_transcript_pbx_id_leg_id_key" ON "call_transcript"("pbx_id", "leg_id");

-- AddForeignKey
ALTER TABLE "call_transcript" ADD CONSTRAINT "call_transcript_call_id_fkey" FOREIGN KEY ("call_id") REFERENCES "calls"("id") ON DELETE CASCADE ON UPDATE CASCADE;

