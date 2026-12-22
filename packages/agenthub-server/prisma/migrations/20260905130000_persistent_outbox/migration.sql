CREATE TABLE "OutboxEvent" (
 "id" TEXT NOT NULL,
 "kind" TEXT NOT NULL,
 "payload" JSONB NOT NULL,
 "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "leaseUntil" TIMESTAMP(3),
 "leaseToken" TEXT,
 "attempts" INTEGER NOT NULL DEFAULT 0,
 "deliveredAt" TIMESTAMP(3),
 "lastError" TEXT,
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT "OutboxEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "OutboxEvent_deliveredAt_availableAt_leaseUntil_idx" ON "OutboxEvent"("deliveredAt", "availableAt", "leaseUntil");
