import { afterEach, describe, expect, it, vi } from 'vitest';
const config = vi.hoisted(() => ({ url: 'https://agenthub.test:8443' }));
vi.mock('./serverConfig', () => ({ getServerUrl: () => config.url }));
vi.mock('./uploadFormFile', () => ({ appendFormFile: vi.fn() }));
import { appendFormFile } from './uploadFormFile';
import { requestAttachmentUpload, uploadEncryptedAttachment, downloadEncryptedAttachment } from './apiAttachments';
const credentials = { token: 'token-1', secret: 'secret' };
const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
const local = {
    ref: 'sessions/s1/attachments/a.enc',
    uploadUrl: '/blob?token=cap',
    method: 'POST' as const,
    authorization: 'capability' as const,
};
afterEach(() => {
    vi.unstubAllGlobals();
    config.url = 'https://agenthub.test:8443';
});
describe('attachment authorization boundaries', () => {
    it('reserves encrypted byte count and sends no account token with capability upload', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(json(local))
            .mockResolvedValueOnce(new Response(null, { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);
        const target = await requestAttachmentUpload(credentials, 's1', 'a', 2);
        await uploadEncryptedAttachment(target, new Uint8Array([9, 1, 2, 9]).subarray(1, 3), credentials);
        expect(JSON.parse(fetchMock.mock.calls[0][1].body).size).toBe(2);
        expect(fetchMock.mock.calls[1][0]).toBe('https://agenthub.test:8443/blob?token=cap');
        expect(fetchMock.mock.calls[1][1].headers.Authorization).toBeUndefined();
        expect(new Uint8Array(fetchMock.mock.calls[1][1].body)).toEqual(new Uint8Array([1, 2]));
    });
    it.each([
        'https://agenthub.test.evil.test/blob',
        'https://agenthub.test:444/blob',
        'http://agenthub.test:8443/blob',
        'https://u:p@agenthub.test:8443/blob',
        'ftp://agenthub.test:8443/blob',
        '//evil.test/blob',
    ])('rejects untrusted legacy/capability upload %s', async (uploadUrl) => {
        for (const authorization of [undefined, 'capability']) {
            const f = vi.fn().mockResolvedValue(json({ ...local, uploadUrl, authorization }));
            vi.stubGlobal('fetch', f);
            await expect(requestAttachmentUpload(credentials, 's1', 'a', 1)).rejects.toThrow();
            expect(f).toHaveBeenCalledTimes(1);
        }
    });
    it('retains strictly same-origin legacy raw uploads', async () => {
        const f = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
        vi.stubGlobal('fetch', f);
        await uploadEncryptedAttachment(
            { uploadUrl: 'https://AGENTHUB.test:8443/blob', method: 'POST' },
            new Uint8Array([1]),
            credentials,
        );
        expect(f.mock.calls[0][1].headers.Authorization).toBe('Bearer token-1');
    });
    it('requires a successful S3 completion before returning', async () => {
        const f = vi
            .fn()
            .mockResolvedValueOnce(
                json({
                    ...local,
                    uploadUrl: 'https://objects.test/blob',
                    authorization: 'none',
                    formFields: { key: 'a' },
                    completionUrl: '/complete',
                }),
            )
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(json({ success: false }));
        vi.stubGlobal('fetch', f);
        const target = await requestAttachmentUpload(credentials, 's1', 'a', 1);
        await expect(uploadEncryptedAttachment(target, new Uint8Array([1]), credentials)).rejects.toThrow();
        expect(f.mock.calls[1][1].headers).toBeUndefined();
        expect(f.mock.calls[2][0]).toBe('https://agenthub.test:8443/complete');
        expect(JSON.parse(f.mock.calls[2][1].body)).toEqual({ ref: local.ref });
    });
    it.each([0, -1, 1.1, NaN, Infinity, 10 * 1024 * 1024 + 1])('rejects invalid reservation size %s', async (size) => {
        const f = vi.fn();
        vi.stubGlobal('fetch', f);
        await expect(requestAttachmentUpload(credentials, 's1', 'a', size)).rejects.toThrow();
        expect(f).not.toHaveBeenCalled();
    });
    it('invalidates a late reservation when the account generation changes', async () => {
        let current = true;
        const f = vi.fn().mockImplementation(async () => {
            current = false;
            return json(local);
        });
        vi.stubGlobal('fetch', f);
        await expect(requestAttachmentUpload(credentials, 's1', 'a', 1, () => current)).rejects.toThrow(/context/i);
    });
    it('invalidates a reserved upload after server changes', async () => {
        const f = vi.fn().mockResolvedValue(json(local));
        vi.stubGlobal('fetch', f);
        const target = await requestAttachmentUpload(credentials, 's1', 'a', 1);
        config.url = 'https://another.test';
        await expect(uploadEncryptedAttachment(target, new Uint8Array([1]), credentials)).rejects.toThrow(/context/i);
        expect(f).toHaveBeenCalledTimes(1);
    });
    it('does not complete S3 after account changes during upload', async () => {
        let current = true;
        const f = vi
            .fn()
            .mockResolvedValueOnce(
                json({
                    ...local,
                    authorization: 'none',
                    uploadUrl: 'https://objects.test/blob',
                    formFields: { key: 'a' },
                    completionUrl: '/complete',
                }),
            )
            .mockImplementationOnce(async () => {
                current = false;
                return new Response(null, { status: 204 });
            });
        vi.stubGlobal('fetch', f);
        const target = await requestAttachmentUpload(credentials, 's1', 'a', 1, () => current);
        await expect(uploadEncryptedAttachment(target, new Uint8Array([1]), credentials)).rejects.toThrow(/context/i);
        expect(f).toHaveBeenCalledTimes(2);
    });
    it.each([307, 308])('does not accept redirect status %s as upload success', async (status) => {
        const f = vi
            .fn()
            .mockResolvedValueOnce(json(local))
            .mockResolvedValueOnce(new Response(null, { status, headers: { Location: 'https://evil.test' } }));
        vi.stubGlobal('fetch', f);
        const target = await requestAttachmentUpload(credentials, 's1', 'a', 1);
        await expect(uploadEncryptedAttachment(target, new Uint8Array([1]), credentials)).rejects.toThrow();
        expect(f.mock.calls[1][1].headers.Authorization).toBeUndefined();
    });
    it('downloads local capabilities without Bearer', async () => {
        const f = vi
            .fn()
            .mockResolvedValueOnce(json({ downloadUrl: '/blob?token=download', authorization: 'capability' }))
            .mockResolvedValueOnce(new Response(new Uint8Array([1])));
        vi.stubGlobal('fetch', f);
        await expect(downloadEncryptedAttachment(credentials, 's1', local.ref)).resolves.toEqual(new Uint8Array([1]));
        expect(f.mock.calls[1][1].headers).toBeUndefined();
    });
    it('downloads external signed objects without Bearer', async () => {
        const f = vi
            .fn()
            .mockResolvedValueOnce(json({ downloadUrl: 'https://objects.test/blob', authorization: 'none' }))
            .mockResolvedValueOnce(new Response(new Uint8Array([1])));
        vi.stubGlobal('fetch', f);
        await downloadEncryptedAttachment(credentials, 's1', local.ref);
        expect(f.mock.calls[1][1].headers).toBeUndefined();
    });
});

describe('attachment protocol completion and response validation', () => {
    it.each([
        { authorization: 'capability' as const, uploadUrl: '/blob?token=cap' },
        { authorization: undefined, uploadUrl: '/blob' },
    ])('rejects $authorization uploads that try to add a privileged completion callback', async (target) => {
        const f = vi.fn();
        vi.stubGlobal('fetch', f);
        await expect(
            uploadEncryptedAttachment(
                { ...target, method: 'POST', completionUrl: '/complete' },
                new Uint8Array([1]),
                credentials,
            ),
        ).rejects.toThrow(/completion/i);
        expect(f).not.toHaveBeenCalled();
    });
    it('rejects an unsigned object form without its server-issued ref before posting the object', async () => {
        const f = vi.fn();
        vi.stubGlobal('fetch', f);
        await expect(
            uploadEncryptedAttachment(
                {
                    uploadUrl: 'https://objects.test/blob',
                    method: 'POST',
                    authorization: 'none',
                    formFields: { key: 'a' },
                    completionUrl: '/complete',
                },
                new Uint8Array([1]),
                credentials,
            ),
        ).rejects.toThrow(/target/i);
        expect(f).not.toHaveBeenCalled();
    });
    it.each(['https://agenthub.test:8443/complete', '//agenthub.test:8443/complete', '/\\evil.test/complete'])(
        'rejects non-relative or backslash completion %s',
        async (completionUrl) => {
            const f = vi.fn().mockResolvedValue(
                json({
                    ...local,
                    authorization: 'none',
                    uploadUrl: 'https://objects.test',
                    formFields: { key: 'a' },
                    completionUrl,
                }),
            );
            vi.stubGlobal('fetch', f);
            await expect(requestAttachmentUpload(credentials, 's1', 'a', 1)).rejects.toThrow();
        },
    );
    it('confirms S3 success and rechecks byte reservation', async () => {
        const f = vi
            .fn()
            .mockResolvedValueOnce(
                json({
                    ...local,
                    authorization: 'none',
                    uploadUrl: 'https://objects.test',
                    formFields: { key: 'a' },
                    completionUrl: '/complete',
                }),
            )
            .mockResolvedValueOnce(new Response(null, { status: 204 }))
            .mockResolvedValueOnce(json({ success: true }));
        vi.stubGlobal('fetch', f);
        const target = await requestAttachmentUpload(credentials, 's1', 'a', 1);
        await expect(uploadEncryptedAttachment(target, new Uint8Array([1, 2]), credentials)).rejects.toThrow(/size/);
        await expect(uploadEncryptedAttachment(target, new Uint8Array([1]), credentials)).resolves.toBeUndefined();
        expect(f).toHaveBeenCalledTimes(3);
    });
    it.each(['GET', 'PUT', 'DELETE'])('rejects upload method %s', async (method) => {
        const f = vi.fn().mockResolvedValue(json({ ...local, method }));
        vi.stubGlobal('fetch', f);
        await expect(requestAttachmentUpload(credentials, 's1', 'a', 1)).rejects.toThrow();
    });
    it.each([
        ['https://agenthub.test.evil.test/blob', false],
        ['https://agenthub.test:443/blob', false],
        ['https://AGENTHUB.test:8443/blob', true],
    ])('legacy download origin %s', async (downloadUrl, trusted) => {
        const f = vi
            .fn()
            .mockResolvedValueOnce(json({ downloadUrl }))
            .mockResolvedValueOnce(new Response(new Uint8Array([1])));
        vi.stubGlobal('fetch', f);
        await downloadEncryptedAttachment(credentials, 's1', local.ref);
        expect(f.mock.calls[1][1].headers).toEqual(trusted ? { Authorization: 'Bearer token-1' } : undefined);
    });
    it('rejects late download body after context becomes stale', async () => {
        let current = true;
        const f = vi
            .fn()
            .mockResolvedValueOnce(json({ downloadUrl: '/blob', authorization: 'capability' }))
            .mockResolvedValueOnce({
                ok: true,
                headers: new Headers(),
                arrayBuffer: async () => {
                    current = false;
                    return new ArrayBuffer(1);
                },
            });
        vi.stubGlobal('fetch', f);
        await expect(downloadEncryptedAttachment(credentials, 's1', local.ref, () => current)).rejects.toThrow(
            /context/,
        );
    });
});

it('cleans the native temporary file and blocks upload if account changed while staging', async () => {
    let current = true;
    const cleanup = vi.fn(async () => {});
    vi.mocked(appendFormFile).mockImplementationOnce(async () => {
        current = false;
        return cleanup;
    });
    const f = vi.fn().mockResolvedValueOnce(
        json({
            ...local,
            authorization: 'none',
            uploadUrl: 'https://objects.test',
            formFields: { key: 'a' },
            completionUrl: '/complete',
        }),
    );
    vi.stubGlobal('fetch', f);
    const target = await requestAttachmentUpload(credentials, 's1', 'a', 1, () => current);
    await expect(uploadEncryptedAttachment(target, new Uint8Array([1]), credentials)).rejects.toThrow(/context/);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(f).toHaveBeenCalledOnce();
});

it('waits for inventory progress before requesting a capability, without replaying the upload', async () => {
    vi.useFakeTimers();
    try {
        const f = vi
            .fn()
            .mockResolvedValueOnce(
                new Response(JSON.stringify({ error: 'Attachment inventory in progress; retry request' }), {
                    status: 503,
                    headers: { 'Retry-After': '2' },
                }),
            )
            .mockResolvedValueOnce(json(local));
        vi.stubGlobal('fetch', f);
        const pending = requestAttachmentUpload(credentials, 's1', 'a.jpg', 20);
        const result = expect(pending).resolves.toMatchObject({ ref: local.ref });
        await vi.advanceTimersByTimeAsync(2000);
        await result;
        expect(f).toHaveBeenCalledTimes(2);
    } finally {
        vi.useRealTimers();
    }
});

it('does not repeat failed maintenance or unauthorized reservations', async () => {
    const f = vi
        .fn()
        .mockResolvedValue(
            new Response(JSON.stringify({ error: 'Attachment inventory requires maintenance' }), { status: 503 }),
        );
    vi.stubGlobal('fetch', f);
    await expect(requestAttachmentUpload(credentials, 's1', 'a.jpg', 20)).rejects.toThrow('503');
    expect(f).toHaveBeenCalledOnce();
});
