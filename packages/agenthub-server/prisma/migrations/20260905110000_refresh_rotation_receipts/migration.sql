ALTER TABLE "AuthToken"
ADD COLUMN "rotationTokenCiphertext" BYTEA,
ADD COLUMN "rotationRefreshTokenCiphertext" BYTEA,
ADD COLUMN "rotationResultExpiresAt" TIMESTAMP(3);
