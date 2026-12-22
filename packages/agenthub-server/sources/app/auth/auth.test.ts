import { beforeEach, describe, expect, it, vi } from 'vitest';

const tokenNew = vi.hoisted(() => vi.fn(async () => {
    const payload = Buffer.from(JSON.stringify({
        sub: 'user-1',
        jti: 'issued-token-id',
        exp: Math.floor(Date.now() / 1000) + 3600,
        keyVersion: 1,
    })).toString('base64url');
    return `header.${payload}.signature`;
}));
const tokenVerify = vi.hoisted(() => vi.fn(async () => ({
    user: 'user-1',
    uuid: 'token-id',
    extras: {
        keyVersion: 1,
    },
})));
const privacyKit = vi.hoisted(() => ({
    createPersistentTokenGenerator: vi.fn(async () => ({
        publicKey: new Uint8Array([1, 2, 3]),
        new: tokenNew,
    })),
    createPersistentTokenVerifier: vi.fn(async () => ({
        verify: tokenVerify,
    })),
}));
const db = vi.hoisted(() => ({
    $transaction: vi.fn(async (callback: (tx: any) => unknown) => callback(db)),
    authToken: {
        create: vi.fn(async ({ data }: any) => data),
        update: vi.fn(async ({ data }: any) => data),
        deleteMany: vi.fn(),
        delete: vi.fn(),
        findUnique: vi.fn<any>(async () => ({
            id: 'token-id', accountId: 'user-1', keyVersion: 1,
            expiresAt: new Date(Date.now() + 3600_000), revokedAt: null,
        })),
        updateMany: vi.fn(async () => ({ count: 1 })),
    },
    terminalAuthRequest: {
        findUnique: vi.fn(async () => ({
            id: 'pair-1', pollingSecretHash: 'pairing-secret-hash',
            expiresAt: new Date(Date.now() + 60_000), consumedAt: null,
            response: 'encrypted-pairing-response', responseAccountId: 'user-1',
        })),
        updateMany: vi.fn(async () => ({ count: 1 })),
    },
}));

vi.mock('privacy-kit', () => privacyKit);
vi.mock('@/utils/log', () => ({ log: vi.fn() }));
vi.mock('@/storage/db', () => ({ db }));
vi.mock('@/modules/encrypt', () => ({
    encryptString: (_path: string[], value: string) => Buffer.from(value),
    decryptString: (_path: string[], value: Uint8Array) => Buffer.from(value).toString('utf8'),
}));

describe('auth module identity', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.clearAllMocks();
        process.env.AGENTHUB_MASTER_SECRET = 'test-secret';
        process.env.AGENTHUB_TOKEN_TTL_SECONDS = '3600';
    });

    it('initializes privacy-kit tokens with the AgentHub service name', async () => {
        const { auth } = await import('./auth');

        await auth.init();

        expect(privacyKit.createPersistentTokenGenerator).toHaveBeenCalledWith({
            service: 'agenthub',
            seed: 'test-secret',
        });
        expect(privacyKit.createPersistentTokenVerifier).toHaveBeenCalledWith({
            service: 'agenthub',
            publicKey: new Uint8Array([1, 2, 3]),
        });
    });

    it('issues an expiring versioned token backed by a persistent jti record', async () => {
        const { auth } = await import('./auth');
        await auth.init();

        await auth.createToken('user-1');

        expect(tokenNew).toHaveBeenCalledWith(expect.objectContaining({
            user: 'user-1',
            extras: expect.objectContaining({
                exp: expect.any(Number),
                keyVersion: 1,
            }),
        }));
        expect(db.authToken.create).toHaveBeenCalledWith({ data: expect.objectContaining({
            accountId: 'user-1',
            id: 'issued-token-id',
            keyVersion: 1,
            expiresAt: expect.any(Date),
        }) });
    });

    it('rejects a cryptographically valid token after persistent revocation', async () => {
        db.authToken.findUnique.mockResolvedValueOnce({
            id: 'token-id', accountId: 'user-1', keyVersion: 1,
            expiresAt: new Date(Date.now() + 3600_000), revokedAt: new Date(),
        });
        const { auth } = await import('./auth');
        await auth.init();

        await expect(auth.verifyToken('signed-token')).resolves.toBeNull();
    });

    it('issues a hashed, rotating refresh credential for approved terminals', async () => {
        const { auth } = await import('./auth');
        await auth.init();

        const issued = await auth.createTerminalToken('user-1');

        expect(issued.refreshToken).toHaveLength(43);
        expect(db.authToken.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                id: 'issued-token-id',
                refreshTokenHash: expect.stringMatching(/^[a-f0-9]{64}$/),
                refreshExpiresAt: expect.any(Date),
            }),
        });
        expect(db.authToken.create.mock.calls[0][0].data.refreshTokenHash).not.toBe(issued.refreshToken);
    });

    it('rotates a refresh credential exactly once', async () => {
        db.authToken.findUnique.mockResolvedValueOnce({
            id: 'old-token-id', accountId: 'user-1', revokedAt: null,
            refreshExpiresAt: new Date(Date.now() + 3600_000),
        });
        const { auth } = await import('./auth');
        await auth.init();

        await expect(auth.refreshTerminalToken('r'.repeat(43))).resolves.toEqual({
            token: expect.any(String),
            refreshToken: expect.any(String),
        });
        expect(db.authToken.updateMany).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({
                revokedAt: expect.any(Date),
                rotationTokenCiphertext: expect.any(Buffer),
                rotationRefreshTokenCiphertext: expect.any(Buffer),
                rotationResultExpiresAt: expect.any(Date),
            }),
        }));
    });

    it('atomically consumes an approved terminal pairing while persisting its encrypted result', async () => {
        const { auth } = await import('./auth');
        await auth.init();

        await expect(auth.claimPairingToken('terminal', 'pairing-public-key', 'pairing-secret-hash')).resolves.toEqual({
            token: expect.any(String),
            refreshToken: expect.any(String),
            response: 'encrypted-pairing-response',
        });
        expect(db.authToken.create).toHaveBeenCalledWith({ data: expect.objectContaining({
            accountId: 'user-1', refreshTokenHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        }) });
        expect(db.terminalAuthRequest.updateMany).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({
                consumedAt: expect.any(Date),
                issuedTokenCiphertext: expect.any(Buffer),
                issuedRefreshTokenCiphertext: expect.any(Buffer),
            }),
        }));
    });

    it('returns a terminal pairing receipt after the caller loses the committed response', async () => {
        db.terminalAuthRequest.findUnique.mockResolvedValueOnce({
            id: 'pair-1', pollingSecretHash: 'pairing-secret-hash',
            expiresAt: new Date(Date.now() + 60_000), consumedAt: new Date(),
            response: 'encrypted-pairing-response', responseAccountId: 'user-1',
            issuedResultExpiresAt: new Date(Date.now() + 60_000),
            issuedTokenCiphertext: Buffer.from('replacement-token'),
            issuedRefreshTokenCiphertext: Buffer.from('replacement-refresh'),
        } as any);
        const { auth } = await import('./auth');
        await auth.init();

        await expect(auth.claimPairingToken('terminal', 'pairing-public-key', 'pairing-secret-hash')).resolves.toEqual({
            token: 'replacement-token', refreshToken: 'replacement-refresh', response: 'encrypted-pairing-response',
        });
        expect(db.authToken.create).not.toHaveBeenCalled();
    });

    it('returns the same short-lived receipt when a refresh response was lost after commit', async () => {
        const now = new Date();
        db.authToken.findUnique
            .mockResolvedValueOnce({
                id: 'old-token-id', accountId: 'user-1', revokedAt: null,
                refreshExpiresAt: new Date(now.getTime() + 3600_000),
            })
            .mockResolvedValueOnce({
                id: 'old-token-id', accountId: 'user-1', revokedAt: now,
                refreshExpiresAt: new Date(now.getTime() + 3600_000),
                rotationResultExpiresAt: new Date(now.getTime() + 60_000),
                rotationTokenCiphertext: Buffer.from('replacement-token'),
                rotationRefreshTokenCiphertext: Buffer.from('replacement-refresh'),
            }).mockResolvedValueOnce({
                accountId:'user-1',revokedAt:null,expiresAt:new Date(now.getTime()+3600000),
                refreshExpiresAt:new Date(now.getTime()+3600000),
            });
        const { auth } = await import('./auth');
        await auth.init();

        await auth.refreshTerminalToken('r'.repeat(43));
        await expect(auth.refreshTerminalToken('r'.repeat(43))).resolves.toEqual({
            token: 'replacement-token',
            refreshToken: 'replacement-refresh',
        });
        expect(db.authToken.create).toHaveBeenCalledTimes(1);
    });

    it('refuses a rotation receipt after the replacement credential has been revoked', async () => {
        const now = new Date();
        db.authToken.findUnique.mockResolvedValueOnce({
            id:'previous', accountId:'user-1', revokedAt:now,refreshExpiresAt:new Date(Date.now()+3600000),
            rotationResultExpiresAt:new Date(Date.now()+120000),
            rotationTokenCiphertext:Buffer.from('replacement-token'),
            rotationRefreshTokenCiphertext:Buffer.from('replacement-refresh'),
        }).mockResolvedValueOnce({accountId:'user-1',revokedAt:now});
        const {auth}=await import('./auth');
        await auth.init();
        expect(await auth.refreshTerminalToken('r'.repeat(43))).toBeNull();
    });

    it('accepts privacy-kit verified user/uuid claims and returns extras', async () => {
        const { auth } = await import('./auth');
        await auth.init();

        await expect(auth.verifyToken('signed-token')).resolves.toEqual({
            userId: 'user-1',
            extras: { keyVersion: 1 },
        });
    });

    it('stops the expiry cleanup timer during shutdown', async () => {
        vi.useFakeTimers();
        try {
            const { auth } = await import('./auth');
            await auth.init();
            await auth.shutdown();

            vi.advanceTimersByTime(60 * 60 * 1000);
            expect(db.authToken.deleteMany).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });
});
