CREATE TABLE "AttachmentUpload" (
 "id" TEXT PRIMARY KEY, "accountId" TEXT NOT NULL, "sessionId" TEXT NOT NULL,
 "ref" TEXT NOT NULL UNIQUE, "stagingRef" TEXT, "declaredBytes" INTEGER NOT NULL CHECK ("declaredBytes" >= 0),
 "purpose" TEXT NOT NULL DEFAULT 'attachment-upload', "nonceHash" TEXT NOT NULL,
 "status" TEXT NOT NULL DEFAULT 'reserved' CHECK ("status" IN ('reserved','uploading','committed','deleting')),
 "expiresAt" TIMESTAMP(3) NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "AttachmentUpload_accountId_status_idx" ON "AttachmentUpload"("accountId", "status");
CREATE INDEX "AttachmentUpload_sessionId_idx" ON "AttachmentUpload"("sessionId");
CREATE INDEX "AttachmentUpload_status_expiresAt_idx" ON "AttachmentUpload"("status", "expiresAt");
CREATE TABLE "AttachmentAccountInventory" ("accountId" TEXT PRIMARY KEY, "reconciledAt" TIMESTAMP(3), "sessionCursor" TEXT);
CREATE TABLE "StorageCleanupTask" (
 "id" TEXT PRIMARY KEY, "kind" TEXT NOT NULL, "target" TEXT NOT NULL,
 "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "leaseUntil" TIMESTAMP(3), "leaseToken" TEXT,
 "attempts" INTEGER NOT NULL DEFAULT 0, "lastError" TEXT,
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "StorageCleanupTask_availableAt_leaseUntil_idx" ON "StorageCleanupTask"("availableAt", "leaseUntil");
