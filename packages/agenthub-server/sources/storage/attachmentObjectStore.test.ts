import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ list: vi.fn(), remove: vi.fn() }));
vi.mock('./files', () => ({ getLocalFilesDir: () => '/tmp/unused', isLocalStorage: () => false,
    s3bucket: 'bucket', s3client: { listObjectsV2: mocks.list, removeObjects: mocks.remove } }));
import { attachmentObjectStore } from './attachmentObjectStore';
beforeEach(() => { vi.clearAllMocks(); mocks.remove.mockResolvedValue([]); });
describe('bounded S3 object cleanup', () => {
    it('streams multiple batches without buffering the entire prefix', async () => {
        mocks.list.mockReturnValue(Readable.from(Array.from({ length: 250 }, (_, i) => ({ name: `key-${i}` }))));
        await attachmentObjectStore.removePrefix('sessions/s1/attachments');
        expect(mocks.remove.mock.calls.map(args => args[1].length)).toEqual([100, 100, 50]);
    });
    it('propagates partial deletion errors instead of acknowledging the durable task', async () => {
        mocks.list.mockReturnValue(Readable.from([{ name: 'key' }])); mocks.remove.mockResolvedValue([{ name: 'key', code: 'AccessDenied' }]);
        await expect(attachmentObjectStore.removePrefix('prefix')).rejects.toThrow('Partial object deletion failure');
    });
    it('fails the batch on a listing error and destroys the stream', async () => {
        const stream = new Readable({ objectMode: true, read() { this.destroy(new Error('page failed')); } });
        mocks.list.mockReturnValue(stream);
        await expect(attachmentObjectStore.removePrefix('prefix')).rejects.toThrow('page failed'); expect(stream.destroyed).toBe(true);
    });
    it('destroys a stalled listing at its deadline', async () => {
        const stream = new Readable({ objectMode: true, read() {} }); mocks.list.mockReturnValue(stream);
        vi.useFakeTimers();
        try {
            const listing = expect(attachmentObjectStore.list('prefix', 100)).rejects.toThrow('deadline');
            await vi.advanceTimersByTimeAsync(15_001); await listing;
            expect(stream.destroyed).toBe(true);
        } finally { vi.useRealTimers(); }
    });
    it('caps one cleanup at 1000 objects so retries can resume the rest', async () => {
        const stream = Readable.from(Array.from({ length: 2000 }, (_, i) => ({ name: `key-${i}` })));
        mocks.list.mockReturnValue(stream);
        await expect(attachmentObjectStore.removePrefix('prefix')).rejects.toThrow('batch limit');
        expect(mocks.remove).toHaveBeenCalledTimes(10); expect(stream.destroyed).toBe(true);
    });
});
