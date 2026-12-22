import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const holder = vi.hoisted(() => ({ root: '' }));
vi.mock('./files', () => ({
    getLocalFilesDir: () => holder.root,
    isLocalStorage: () => true,
    s3bucket: '',
    s3client: null,
}));
import { attachmentObjectStore } from './attachmentObjectStore';

afterEach(async () => { if (holder.root) await rm(holder.root, { recursive: true, force: true }); holder.root = ''; });

describe('local attachment object paths', () => {
    it('rejects a symlinked server-owned parent before mkdir/write', async () => {
        holder.root = await mkdtemp(path.join(tmpdir(), 'agenthub-attachment-'));
        const outside = await mkdtemp(path.join(tmpdir(), 'agenthub-outside-'));
        try {
            await mkdir(path.join(holder.root, 'sessions', 's1'), { recursive: true });
            await symlink(outside, path.join(holder.root, 'sessions', 's1', 'attachments'));
            await expect(attachmentObjectStore.put('sessions/s1/attachments/a.enc', Buffer.from('x'))).rejects.toThrow('server-owned directory');
        } finally { await rm(outside, { recursive: true, force: true }); }
    });
    it('only accepts the server-owned session attachment namespace', async () => {
        holder.root = await mkdtemp(path.join(tmpdir(), 'agenthub-attachment-'));
        await expect(attachmentObjectStore.put('../escape', Buffer.from('x'))).rejects.toThrow('Invalid attachment object path');
        await expect(attachmentObjectStore.put('attachment-staging/temporary', Buffer.from('x'))).rejects.toThrow('Invalid attachment object path');
    });
});
