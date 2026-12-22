ALTER TABLE "TerminalAuthRequest"
ADD COLUMN "issuedTokenCiphertext" BYTEA,
ADD COLUMN "issuedRefreshTokenCiphertext" BYTEA,
ADD COLUMN "issuedResultExpiresAt" TIMESTAMP(3);

ALTER TABLE "AccountAuthRequest"
ADD COLUMN "issuedTokenCiphertext" BYTEA,
ADD COLUMN "issuedResultExpiresAt" TIMESTAMP(3);
