import { afterEach, describe, expect, it, vi } from 'vitest';

const fileSystem = vi.hoisted(() => ({
    cacheDirectory: 'file:///cache/',
    deleteAsync: vi.fn(),
    EncodingType: { Base64: 'base64' },
    writeAsStringAsync: vi.fn(),
}));

vi.mock('expo-file-system/legacy', () => fileSystem);
vi.mock('expo-crypto', () => ({ randomUUID: () => 'test-upload' }));

import { appendFormFile } from './uploadFormFile';

afterEach(() => vi.restoreAllMocks());

describe('appendFormFile', () => {
    it('removes the staged native file if FormData rejects the append', async () => {
        const formData = { append: vi.fn(() => { throw new Error('append failed'); }) } as unknown as FormData;
        fileSystem.writeAsStringAsync.mockResolvedValueOnce(undefined);
        fileSystem.deleteAsync.mockResolvedValueOnce(undefined);

        await expect(appendFormFile(formData, new Uint8Array([1]), 'file', 'blob.enc', 'application/octet-stream')).rejects.toThrow('append failed');

        expect(fileSystem.writeAsStringAsync).toHaveBeenCalledOnce();
        expect(fileSystem.deleteAsync).toHaveBeenCalledWith('file:///cache/agenthub-upload-test-upload', { idempotent: true });
    });
});
