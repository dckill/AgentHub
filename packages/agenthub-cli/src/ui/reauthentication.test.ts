import { beforeEach, expect, it, vi } from 'vitest';
import { authAndSetupMachineIfNeeded } from './auth';

const mocks = vi.hoisted(() => ({ read: vi.fn(), save: vi.fn(), update: vi.fn(), post: vi.fn(), qr: vi.fn() }));
vi.mock('@/persistence', () => ({
    readCredentials: mocks.read,
    writeCredentials: mocks.save,
    updateSettings: mocks.update,
}));
vi.mock('axios', () => ({ default: { post: mocks.post, isAxiosError: (e: any) => e?.isAxiosError === true } }));
vi.mock('./qrcode', () => ({ displayQRCode: mocks.qr }));
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn() } }));
vi.mock('@/configuration', () => ({
    configuration: { serverUrl: 'https://local.test', currentCliVersion: 'test' },
}));

const expired = {
    token: 'header.eyJleHAiOjF9.signature',
    refreshToken: 'invalid',
    encryption: { type: 'legacy', secret: new Uint8Array(32) },
};
const rejected = { isAxiosError: true, response: { status: 401 } };
beforeEach(() => {
    vi.resetAllMocks();
    mocks.read.mockResolvedValue(expired);
});
it('offers pairing after a rejected refresh without clearing the old key or machine ID on cancellation', async () => {
    mocks.post.mockRejectedValueOnce(rejected).mockRejectedValueOnce(new Error('pairing unavailable'));
    await expect(authAndSetupMachineIfNeeded({ allowInteractiveReauthentication: true })).rejects.toThrow(
        'Authentication failed',
    );
    expect(mocks.post.mock.calls.map(([url]) => url)).toEqual([
        'https://local.test/v1/auth/refresh',
        'https://local.test/v1/auth/request',
    ]);
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
});
it('requires login without spawning an interactive prompt on daemon startup', async () => {
    mocks.post.mockRejectedValueOnce(rejected);
    await expect(authAndSetupMachineIfNeeded()).rejects.toThrow('agenthub auth login');
    expect(mocks.post).toHaveBeenCalledOnce();
    expect(mocks.qr).not.toHaveBeenCalled();
});
it('does not replace credentials or open pairing on a transient error', async () => {
    const timeout = new Error('timeout');
    mocks.post.mockRejectedValueOnce(timeout);
    await expect(authAndSetupMachineIfNeeded({ allowInteractiveReauthentication: true })).rejects.toBe(timeout);
    expect(mocks.post).toHaveBeenCalledOnce();
    expect(mocks.save).not.toHaveBeenCalled();
});

it('does not attempt to create pairing requests in an unattended daemon without a key', async () => {
    mocks.read.mockResolvedValue(null);
    await expect(authAndSetupMachineIfNeeded({ allowInteractiveReauthentication: false })).rejects.toThrow(
        'agenthub auth login',
    );
    expect(mocks.post).not.toHaveBeenCalled();
});
it('restores the same machine ID and machine key after mobile approval following 401', async () => {
    const { default: nacl } = await import('tweetnacl');
    const publicKey = new Uint8Array(32).fill(5);
    const machineKey = new Uint8Array(32).fill(6);
    mocks.read.mockResolvedValue({ ...expired, encryption: { type: 'dataKey', publicKey, machineKey } });
    mocks.update.mockImplementation(async (update) => update({ machineId: 'existing' }));
    mocks.post
        .mockRejectedValueOnce(rejected)
        .mockResolvedValueOnce({ data: { state: 'pending' } })
        .mockImplementationOnce(async (_url, body) => {
            const signer = nacl.box.keyPair();
            const nonce = nacl.randomBytes(24);
            const data = nacl.box(
                Uint8Array.of(0, ...publicKey),
                nonce,
                Buffer.from(body.publicKey, 'base64'),
                signer.secretKey,
            );
            return {
                data: {
                    state: 'authorized',
                    token: 'new-token',
                    refreshToken: 'new-refresh',
                    response: Buffer.concat([signer.publicKey, nonce, data]).toString('base64'),
                },
            };
        });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
        const result = await authAndSetupMachineIfNeeded({ allowInteractiveReauthentication: true });
        expect(result).toMatchObject({
            machineId: 'existing',
            credentials: {
                token: 'new-token',
                refreshToken: 'new-refresh',
                encryption: { type: 'dataKey', publicKey, machineKey },
            },
        });
        expect(mocks.save).toHaveBeenCalledOnce();
    } finally {
        log.mockRestore();
    }
});
