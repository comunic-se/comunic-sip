-- Funcionalidades habilitadas por empresa (chave ausente = habilitada).
ALTER TABLE "company" ADD COLUMN "features" JSONB NOT NULL DEFAULT '{}';
