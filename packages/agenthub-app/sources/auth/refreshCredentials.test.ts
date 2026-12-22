import { describe, expect, it, vi } from 'vitest';
import { refreshCredentialsIfNeeded } from './refreshCredentials';

function token(exp: number): string {
    const payload = Buffer.from(JSON.stringify({ sub: 'user-1', exp })).toString('base64url');
    return `header.${payload}.signature`;
}

describe('refreshCredentialsIfNeeded', () => {
    it('re-authenticates and persists credentials when the stored token is expired', async () => {
        const credentials = { token: token(1_700_000_000), secret: 'AQID' };
        const getToken = vi.fn(async () => 'renewed-token');
        const save = vi.fn(async () => true);

        await expect(
            refreshCredentialsIfNeeded(credentials, {
                now: () => 1_700_000_001_000,
                getToken,
                save,
            }),
        ).resolves.toEqual({ token: 'renewed-token', secret: 'AQID' });

        expect(getToken).toHaveBeenCalledWith(new Uint8Array([1, 2, 3]));
        expect(save).toHaveBeenCalledWith({ token: 'renewed-token', secret: 'AQID' });
    });

    it('proactively renews credentials within seven days of expiry', async () => {
        const now = 1_700_000_000_000;
        const getToken = vi.fn(async () => 'renewed-token');

        await refreshCredentialsIfNeeded(
            { token: token(1_700_086_400), secret: 'AQID' },
            {
                now: () => now,
                getToken,
                save: vi.fn(async () => true),
            },
        );

        expect(getToken).toHaveBeenCalledOnce();
    });

    it('keeps healthy credentials without a network request', async () => {
        const now = 1_700_000_000_000;
        const credentials = { token: token(1_701_000_000), secret: 'AQID' };
        const getToken = vi.fn(async () => 'renewed-token');

        await expect(
            refreshCredentialsIfNeeded(credentials, {
                now: () => now,
                getToken,
                save: vi.fn(async () => true),
            }),
        ).resolves.toBe(credentials);
        expect(getToken).not.toHaveBeenCalled();
    });

    it('fails closed when renewed credentials cannot be persisted', async () => {
        await expect(
            refreshCredentialsIfNeeded(
                { token: token(1), secret: 'AQID' },
                {
                    now: () => 2_000,
                    getToken: vi.fn(async () => 'renewed-token'),
                    save: vi.fn(async () => false),
                },
            ),
        ).rejects.toThrow('Failed to persist renewed credentials');
    });
});

it('decodes URL-safe JWT payloads and preserves the original account on cancellation', async () => {
    const payload = Buffer.from(JSON.stringify({ x: '~~~', exp: 1 })).toString('base64url');
    expect(payload).toMatch(/[-_]/);
    const credentials = { token: 'h.' + payload + '.s', secret: 'AQID' };
    let active = true;
    const save = vi.fn(async () => true);
    const getToken = vi.fn(async () => {
        active = false;
        return 'renewed';
    });
    await expect(
        refreshCredentialsIfNeeded(credentials, { getToken, save, isCurrent: () => active }),
    ).rejects.toThrow();
    expect(getToken).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
});

it('does not reissue a newly minted short-lived token on every reconnect', async () => {
    const payload = Buffer.from(JSON.stringify({ iat: 100, exp: 3700 })).toString('base64url');
    const credentials = { token: 'h.' + payload + '.s', secret: 'AQID' };
    const getToken = vi.fn(async () => 'replacement');
    await refreshCredentialsIfNeeded(credentials, { getToken, save: vi.fn(async () => true), now: () => 101000 });
    expect(getToken).not.toHaveBeenCalled();
});

it('uses the URL-safe account key encoding produced by mobile login and recovery', async () => {
    const bytes = new Uint8Array(32).fill(255);
    const getToken = vi.fn(async () => 'replacement');
    await refreshCredentialsIfNeeded(
        { token: token(1), secret: Buffer.from(bytes).toString('base64url') },
        { getToken, save: vi.fn(async () => true) },
    );
    expect(getToken).toHaveBeenCalledWith(bytes);
});
