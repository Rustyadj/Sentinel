BEGIN;

ALTER TABLE "memory_ingestion_decisions"
    ADD COLUMN "idempotencyKey" TEXT,
    ADD COLUMN "idempotencyVerdict" JSONB;

CREATE UNIQUE INDEX "memory_ingestion_decisions_idempotencyKey_key"
    ON "memory_ingestion_decisions"("idempotencyKey");

COMMIT;
