import * as privacyKit from "privacy-kit";
import { db } from "@/storage/db";
import { log } from "@/utils/log";
import { readVersionedSecrets } from "@/config/versionedSecrets";
import { onShutdown } from "@/utils/shutdown";
import { inTx, type Tx } from "@/storage/inTx";
import { decryptString, encryptString } from "@/modules/encrypt";
import { createHash, randomBytes } from 'node:crypto';

const DEFAULT_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
const CLEANUP_INTERVAL = 60 * 60 * 1000;
const DEFAULT_REFRESH_TOKEN_TTL_SECONDS = 365 * 24 * 60 * 60;
const REFRESH_ROTATION_RECEIPT_TTL_SECONDS = 5 * 60;

export type PairingKind = 'terminal' | 'account';
export type PairingIssueResult = { token: string; refreshToken?: string; response: string };

function hashRefreshToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
}

interface TokenPayload {
    user?: string;
    sub?: string;
    jti?: string;
    uuid?: string;
    exp?: number;
    keyVersion?: number;
    extras?: Record<string, unknown>;
}

interface AuthTokens {
    activeVersion: number;
    generator: Awaited<ReturnType<typeof privacyKit.createPersistentTokenGenerator>>;
    verifiers: Map<number, Awaited<ReturnType<typeof privacyKit.createPersistentTokenVerifier>>>;
}

function positiveInteger(value: string | undefined, fallback: number): number {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function decodeGeneratedTokenPayload(token: string): { jti: string; exp: number; keyVersion: number } {
    const encodedPayload = token.split('.')[1];
    if (!encodedPayload) throw new Error('Generated token is missing a payload');

    let payload: unknown;
    try {
        payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
    } catch {
        throw new Error('Generated token payload is not valid JSON');
    }

    if (!payload || typeof payload !== 'object') throw new Error('Generated token payload is not an object');
    const candidate = payload as Partial<TokenPayload>;
    if (typeof candidate.jti !== 'string' || typeof candidate.exp !== 'number' || typeof candidate.keyVersion !== 'number') {
        throw new Error('Generated token payload is missing persistent claims');
    }
    return { jti: candidate.jti, exp: candidate.exp, keyVersion: candidate.keyVersion };
}

class AuthModule {
    private tokens: AuthTokens | null = null;
    private cleanupTimer: ReturnType<typeof setInterval> | null = null;
    private unsubscribeShutdown: (() => void) | null = null;

    async init(): Promise<void> {
        if (this.tokens) return;

        log({ module: 'auth' }, 'Initializing auth module...');
        const { activeVersion, keys } = readVersionedSecrets({
            keysEnv: 'AGENTHUB_TOKEN_KEYS',
            activeVersionEnv: 'AGENTHUB_TOKEN_KEY_VERSION',
            fallbackSecret: process.env.NODE_ENV === 'production' ? undefined : process.env.AGENTHUB_MASTER_SECRET,
        });
        const verifiers = new Map<number, Awaited<ReturnType<typeof privacyKit.createPersistentTokenVerifier>>>();
        let activeGenerator: Awaited<ReturnType<typeof privacyKit.createPersistentTokenGenerator>> | null = null;

        for (const [version, seed] of keys) {
            const generator = await privacyKit.createPersistentTokenGenerator({ service: 'agenthub', seed });
            const verifier = await privacyKit.createPersistentTokenVerifier({
                service: 'agenthub',
                publicKey: Uint8Array.from(generator.publicKey),
            });
            verifiers.set(version, verifier);
            if (version === activeVersion) activeGenerator = generator;
        }
        if (!activeGenerator) throw new Error('Active token generator is unavailable');
        this.tokens = { activeVersion, generator: activeGenerator, verifiers };

        this.cleanupTimer = setInterval(() => {
            void this.cleanup().catch(error => log({ module: 'auth', level: 'error' }, `Token cleanup failed: ${error}`));
        }, CLEANUP_INTERVAL);
        if (typeof this.cleanupTimer === 'object' && this.cleanupTimer && 'unref' in this.cleanupTimer) {
            (this.cleanupTimer as { unref: () => void }).unref();
        }
        this.unsubscribeShutdown = onShutdown('auth', async () => this.shutdown());
        log({ module: 'auth' }, `Auth module initialized with key version ${activeVersion}`);
    }

    async shutdown(): Promise<void> {
        if (this.cleanupTimer) {
            clearInterval(this.cleanupTimer);
            this.cleanupTimer = null;
        }
        this.unsubscribeShutdown?.();
        this.unsubscribeShutdown = null;
        this.tokens = null;
    }

    private async generateToken(userId: string, extras?: Record<string, unknown>): Promise<{ token: string; jti: string; expiresAt: Date; keyVersion: number }> {
        if (!this.tokens) throw new Error('Auth module not initialized');

        const exp = Math.floor(Date.now() / 1000) + positiveInteger(process.env.AGENTHUB_TOKEN_TTL_SECONDS, DEFAULT_TOKEN_TTL_SECONDS);
        const token = await this.tokens.generator.new({
            user: userId,
            extras: {
                ...(extras ?? {}),
                exp,
                keyVersion: this.tokens.activeVersion,
            },
        } as any);
        const generatedClaims = decodeGeneratedTokenPayload(token);
        if (generatedClaims.exp !== exp || generatedClaims.keyVersion !== this.tokens.activeVersion) {
            throw new Error('Generated token claims do not match the active auth policy');
        }

        return {
            token,
            jti: generatedClaims.jti,
            expiresAt: new Date(generatedClaims.exp * 1000),
            keyVersion: this.tokens.activeVersion,
        };
    }

    private async persistToken(tx: Pick<Tx, 'authToken'>, userId: string, generated: { jti: string; expiresAt: Date; keyVersion: number }, refreshToken?: string): Promise<void> {
        const refreshExpiresAt = refreshToken
            ? new Date(Date.now() + positiveInteger(process.env.AGENTHUB_REFRESH_TOKEN_TTL_SECONDS, DEFAULT_REFRESH_TOKEN_TTL_SECONDS) * 1000)
            : undefined;
        await tx.authToken.create({ data: {
            id: generated.jti,
            accountId: userId,
            keyVersion: generated.keyVersion,
            expiresAt: generated.expiresAt,
            ...(refreshToken ? { refreshTokenHash: hashRefreshToken(refreshToken), refreshExpiresAt } : {}),
        } });
    }

    async createToken(userId: string, extras?: Record<string, unknown>): Promise<string> {
        const generated = await this.generateToken(userId, extras);
        await this.persistToken(db, userId, generated);
        return generated.token;
    }

    async createTerminalToken(userId: string, extras?: Record<string, unknown>): Promise<{ token: string; refreshToken: string }> {
        const generated = await this.generateToken(userId, extras);
        const refreshToken = randomBytes(32).toString('base64url');
        await inTx(tx => this.persistToken(tx, userId, generated, refreshToken));
        return { token: generated.token, refreshToken };
    }

    async claimPairingToken(kind: PairingKind, publicKey: string, pollingSecretHash: string): Promise<PairingIssueResult | null> {
        return inTx(async tx => {
            const pairing = (kind === 'terminal' ? tx.terminalAuthRequest : tx.accountAuthRequest) as any;
            const record = await pairing.findUnique({ where: { publicKey } });
            const now = new Date();
            if (!record || record.pollingSecretHash !== pollingSecretHash || record.expiresAt <= now ||
                !record.response || !record.responseAccountId) return null;

            if (record.consumedAt) {
                if (!record.issuedTokenCiphertext || !record.issuedResultExpiresAt || record.issuedResultExpiresAt <= now) return null;
                const result: PairingIssueResult = {
                    token: decryptString(['auth', 'pairing', kind, record.id, 'token'], record.issuedTokenCiphertext),
                    response: record.response,
                };
                if (kind === 'terminal') {
                    if (!record.issuedRefreshTokenCiphertext) return null;
                    result.refreshToken = decryptString(['auth', 'pairing', kind, record.id, 'refresh'], record.issuedRefreshTokenCiphertext);
                }
                return result;
            }

            const generated = await this.generateToken(record.responseAccountId, { session: record.id });
            const refreshToken = kind === 'terminal' ? randomBytes(32).toString('base64url') : undefined;
            await this.persistToken(tx, record.responseAccountId, generated, refreshToken);
            const resultExpiresAt = new Date(Math.min(
                record.expiresAt.getTime(),
                now.getTime() + REFRESH_ROTATION_RECEIPT_TTL_SECONDS * 1000,
            ));
            const claimed = await pairing.updateMany({
                where: {
                    id: record.id,
                    pollingSecretHash,
                    consumedAt: null,
                    expiresAt: { gt: now },
                    response: { not: null },
                    responseAccountId: { not: null },
                },
                data: {
                    consumedAt: now,
                    issuedTokenCiphertext: encryptString(['auth', 'pairing', kind, record.id, 'token'], generated.token),
                    ...(refreshToken ? {
                        issuedRefreshTokenCiphertext: encryptString(['auth', 'pairing', kind, record.id, 'refresh'], refreshToken),
                    } : {}),
                    issuedResultExpiresAt: resultExpiresAt,
                },
            });
            if (claimed.count !== 1) throw new Error('Pairing request claim was lost during a serializable transaction');
            return { token: generated.token, ...(refreshToken ? { refreshToken } : {}), response: record.response };
        });
    }

    async refreshTerminalToken(refreshToken: string): Promise<{ token: string; refreshToken: string } | null> {
        const refreshTokenHash = hashRefreshToken(refreshToken);
        const issuedRefreshToken = randomBytes(32).toString('base64url');
        return inTx(async tx => {
            const existing = await tx.authToken.findUnique({ where: { refreshTokenHash } });
            const now = new Date();
            if (!existing || !existing.refreshExpiresAt || existing.refreshExpiresAt <= now) return null;

            if (existing.revokedAt) {
                if (!existing.rotationResultExpiresAt || existing.rotationResultExpiresAt <= now ||
                    !existing.rotationTokenCiphertext || !existing.rotationRefreshTokenCiphertext) return null;
                const replacement = decryptString(['auth', 'refresh-rotation', existing.id, 'refresh'], existing.rotationRefreshTokenCiphertext);
                const target = await tx.authToken.findUnique({
                    where: { refreshTokenHash: hashRefreshToken(replacement) },
                    select: { accountId: true, revokedAt: true, expiresAt: true, refreshExpiresAt: true },
                });
                if (!target || target.accountId !== existing.accountId || target.revokedAt ||
                    target.expiresAt <= now || !target.refreshExpiresAt || target.refreshExpiresAt <= now) return null;
                return {
                    token: decryptString(['auth', 'refresh-rotation', existing.id, 'token'], existing.rotationTokenCiphertext),
                    refreshToken: replacement,
                };
            }

            const generated = await this.generateToken(existing.accountId);
            await this.persistToken(tx, existing.accountId, generated, issuedRefreshToken);
            const receiptExpiresAt = new Date(now.getTime() + REFRESH_ROTATION_RECEIPT_TTL_SECONDS * 1000);
            const claimed = await tx.authToken.updateMany({
                where: { id: existing.id, refreshTokenHash, revokedAt: null, refreshExpiresAt: { gt: now } },
                data: {
                    revokedAt: now,
                    rotationTokenCiphertext: encryptString(['auth', 'refresh-rotation', existing.id, 'token'], generated.token),
                    rotationRefreshTokenCiphertext: encryptString(['auth', 'refresh-rotation', existing.id, 'refresh'], issuedRefreshToken),
                    rotationResultExpiresAt: receiptExpiresAt,
                },
            });
            if (claimed.count !== 1) throw new Error('Refresh credential claim was lost during a serializable transaction');
            return { token: generated.token, refreshToken: issuedRefreshToken };
        });
    }

    async verifyToken(token: string): Promise<{ userId: string; extras?: any } | null> {
        if (!this.tokens) throw new Error('Auth module not initialized');

        for (const [version, verifier] of this.tokens.verifiers) {
            try {
                const verified = await verifier.verify(token) as TokenPayload | null;
                const userId = verified?.user ?? verified?.sub;
                const tokenId = verified?.uuid ?? verified?.jti;
                const keyVersion = verified?.keyVersion ?? verified?.extras?.keyVersion;
                if (!verified || keyVersion !== version || typeof userId !== 'string' ||
                    typeof tokenId !== 'string') {
                    continue;
                }
                // privacy-kit delegates JWT validation (including exp) to jose.jwtVerify;
                // its normalized result intentionally omits standard exp/jti fields.
                const record = await db.authToken.findUnique({ where: { id: tokenId } });
                if (!record || record.accountId !== userId || record.keyVersion !== version ||
                    record.revokedAt || record.expiresAt.getTime() <= Date.now()) {
                    return null;
                }
                return { userId, extras: verified.extras };
            } catch {
                // A token may be signed by another configured key version.
            }
        }
        return null;
    }

    async invalidateUserTokens(userId: string): Promise<void> {
        await db.authToken.updateMany({ where: { accountId: userId, revokedAt: null }, data: { revokedAt: new Date() } });
        log({ module: 'auth' }, `Invalidated tokens for user: ${userId}`);
    }

    async invalidateToken(token: string): Promise<void> {
        if (!this.tokens) throw new Error('Auth module not initialized');
        for (const [version, verifier] of this.tokens.verifiers) {
            try {
                const verified = await verifier.verify(token) as TokenPayload | null;
                const tokenId = verified?.uuid ?? verified?.jti;
                const keyVersion = verified?.keyVersion ?? verified?.extras?.keyVersion;
                if (keyVersion === version && typeof tokenId === 'string') {
                    await db.authToken.updateMany({ where: { id: tokenId, revokedAt: null }, data: { revokedAt: new Date() } });
                    return;
                }
            } catch { /* try the next configured key */ }
        }
    }

    getCacheStats(): { size: number; oldestEntry: number | null } {
        return { size: 0, oldestEntry: null };
    }

    async cleanup(): Promise<void> {
        const now = new Date();
        await db.authToken.updateMany({ where: {
            rotationResultExpiresAt: { lt: now },
            OR: [{ rotationTokenCiphertext: { not: null } }, { rotationRefreshTokenCiphertext: { not: null } }],
        }, data: {
            rotationTokenCiphertext: null,
            rotationRefreshTokenCiphertext: null,
            rotationResultExpiresAt: null,
        } });
        await db.authToken.deleteMany({ where: {
            expiresAt: { lt: now },
            OR: [{ refreshExpiresAt: null }, { refreshExpiresAt: { lt: now } }],
        } });
    }
}

export const auth = new AuthModule();
