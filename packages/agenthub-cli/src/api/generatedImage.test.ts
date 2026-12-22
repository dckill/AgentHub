import { expect, it, vi } from 'vitest';
import { uploadGeneratedImage } from './generatedImage';
import { decryptBlob } from './encryption';

it('sends only encrypted bytes to a local capability, keeping account auth on the reservation', async () => {
    const bytes = Buffer.from('89504e470d0a1a0a', 'hex');
    const key = new Uint8Array(32);
    const post = vi.fn().mockResolvedValueOnce(Response.json({ ref: 'sessions/s/attachments/image', method: 'POST',
        uploadUrl: '/v1/upload?token=grant', authorization: 'capability' })).mockResolvedValueOnce(new Response('ok'));
    const file = await uploadGeneratedImage('https://example.test', 'account', 's', bytes, key, post);
    expect(file.mimeType).toBe('image/png');
    expect(post.mock.calls[1][1].headers.Authorization).toBeUndefined();
    expect(Buffer.from(decryptBlob(new Uint8Array(post.mock.calls[1][1].body), key)!)).toEqual(bytes);
});
it('refuses a cross-origin local capability', async () => {
    const post = vi.fn().mockResolvedValueOnce(Response.json({ ref: 'sessions/s/attachments/image', method: 'POST',
        uploadUrl: 'https://other.test/upload', authorization: 'capability' }));
    await expect(uploadGeneratedImage('https://example.test', 'account', 's', Buffer.from('89504e470d0a1a0a', 'hex'), new Uint8Array(32), post)).rejects.toThrow();
    expect(post).toHaveBeenCalledOnce();
});

it('reads saved images only from the generated-images store and rejects links escaping it', async () => {
    const { mkdtemp, writeFile, symlink, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { readGeneratedImage } = await import('./generatedImage');
    const dir = await mkdtemp(join(tmpdir(), 'agenthub-img-'));
    try {
        const file = join(dir, 'image.png');
        await writeFile(file, Buffer.from('89504e470d0a1a0a', 'hex'));
        expect((await readGeneratedImage(file, dir))?.length).toBe(8);
        await symlink('/etc/hosts', join(dir, 'outside.png'));
        expect(await readGeneratedImage(join(dir, 'outside.png'), dir)).toBeNull();
        expect(await readGeneratedImage('/etc/hosts', dir)).toBeNull();
    } finally { await rm(dir, { recursive: true, force: true }); }
});
