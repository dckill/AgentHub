ALTER TABLE "AttachmentAccountInventory"
    ADD COLUMN "sessionCursorCreatedAt" TIMESTAMP(3),
    ADD COLUMN "sessionHighWaterId" TEXT,
    ADD COLUMN "sessionHighWaterCreatedAt" TIMESTAMP(3);
