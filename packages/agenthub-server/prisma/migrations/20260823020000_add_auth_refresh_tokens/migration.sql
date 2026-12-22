ALTER TABLE "AuthToken"
ADD COLUMN "refreshTokenHash" TEXT,
ADD COLUMN "refreshExpiresAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "AuthToken_refreshTokenHash_key" ON "AuthToken"("refreshTokenHash");
