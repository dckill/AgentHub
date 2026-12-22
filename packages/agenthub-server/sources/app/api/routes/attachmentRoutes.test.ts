import fastify from 'fastify';
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from 'fastify-type-provider-zod';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Fastify } from '../types';
const mocks = vi.hoisted(() => ({
    findFirst: vi.fn(), findUnique: vi.fn(), reserve: vi.fn(), upload: vi.fn(), complete: vi.fn(), ready: vi.fn(),
    local: vi.fn(), policy: { setBucket: vi.fn(), setKey: vi.fn(), setExpires: vi.fn(), setContentLengthRange: vi.fn() },
    presigned: vi.fn(), auth: vi.fn(),
}));
vi.mock('@/storage/db', () => ({ db: { session: { findFirst: mocks.findFirst, findUnique: mocks.findUnique } } }));
vi.mock('@/storage/attachmentUploads', () => ({
    AttachmentUploadError: class extends Error { constructor(public statusCode: number, message: string) { super(message); } },
    reserveAttachment: mocks.reserve, uploadLocalAttachment: mocks.upload, completeRemoteAttachment: mocks.complete,
    attachmentReady: mocks.ready, UPLOAD_TTL_MS: 900000,
}));
vi.mock('@/storage/attachmentObjectStore', () => ({ attachmentObjectStore: { stat: vi.fn() } }));
vi.mock('@/storage/files', () => ({
    getLocalFilesDir: () => '/tmp/attachment-test', isLocalStorage: mocks.local,
    createLocalFileToken: (ref: string) => `signed:${ref}`, verifyLocalFileToken: (ref: string, token: string) => token === `signed:${ref}`,
    s3bucket: 'private', s3client: { newPostPolicy: () => mocks.policy, presignedPostPolicy: mocks.presigned },
}));
import { attachmentRoutes, MAX_ATTACHMENT_BYTES, parseSessionAttachmentRef } from './attachmentRoutes';
import { AttachmentUploadError } from '@/storage/attachmentUploads';
async function createApp() {
    const app = fastify(); app.setValidatorCompiler(validatorCompiler); app.setSerializerCompiler(serializerCompiler);
    app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    app.decorate('authenticate', async (request: any) => { mocks.auth(); request.userId = 'user-1'; });
    attachmentRoutes(app.withTypeProvider<ZodTypeProvider>() as unknown as Fastify); await app.ready(); return app;
}
beforeEach(() => {
    vi.clearAllMocks(); mocks.local.mockReturnValue(true); mocks.findFirst.mockResolvedValue({ id: 'session-1' });
    mocks.ready.mockResolvedValue(true); mocks.upload.mockResolvedValue(undefined); mocks.complete.mockResolvedValue(undefined);
    mocks.reserve.mockResolvedValue({ record: { id: 'unique', ref: 'sessions/session-1/attachments/unique.enc', stagingRef: 'attachment-staging/unique', declaredBytes: 4, expiresAt: new Date(9999999999999) }, token: 'upload-capability' });
    mocks.presigned.mockResolvedValue({ postURL: 'https://s3.example.test', formData: { key: 'attachment-staging/unique' } });
});
describe('attachment route capabilities', () => {
    it('rejects cross-session refs and traversal', () => {
        expect(parseSessionAttachmentRef('s1', 'sessions/s1/attachments/a.enc')).toBe('a.enc');
        expect(parseSessionAttachmentRef('s1', 'sessions/s2/attachments/a.enc')).toBeNull();
        expect(parseSessionAttachmentRef('s1', 'sessions/s1/attachments/../x')).toBeNull();
    });
    it('returns a relative capability URL regardless of forwarded host', async () => {
        const app = await createApp();
        const response = await app.inject({ method: 'POST', url: '/v1/sessions/session-1/attachments/request-upload',
            headers: { 'x-forwarded-host': 'evil.test', 'x-forwarded-proto': 'https' }, payload: { filename: '../../private.png', size: 4 } });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ authorization: 'capability', uploadUrl: '/v1/sessions/session-1/attachments/unique.enc?token=upload-capability' });
        expect(mocks.reserve).toHaveBeenCalledWith('user-1', 'session-1', 4, false); await app.close();
    });
    it('enforces request byte limit before reservation', async () => {
        const app = await createApp();
        expect((await app.inject({ method: 'POST', url: '/v1/sessions/session-1/attachments/request-upload', payload: { filename: 'x', size: MAX_ATTACHMENT_BYTES + 1 } })).statusCode).toBe(400);
        expect(mocks.reserve).not.toHaveBeenCalled(); await app.close();
    });
    it('uploads without account bearer and rejects invalid capability', async () => {
        const app = await createApp(); const url = '/v1/sessions/session-1/attachments/unique.enc?token=cap';
        const response = await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/octet-stream' }, payload: Buffer.alloc(4) });
        expect(response.statusCode).toBe(200); expect(mocks.auth).not.toHaveBeenCalled();
        expect(mocks.upload).toHaveBeenCalledWith('sessions/session-1/attachments/unique.enc', 'cap', Buffer.alloc(4));
        mocks.upload.mockRejectedValueOnce(new AttachmentUploadError(403, 'Invalid upload capability'));
        expect((await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/octet-stream' }, payload: Buffer.alloc(4) })).statusCode).toBe(403);
        await app.close();
    });
    it('S3 signs only staging and exact declared bytes, requires completion', async () => {
        mocks.local.mockReturnValue(false); const app = await createApp();
        const response = await app.inject({ method: 'POST', url: '/v1/sessions/session-1/attachments/request-upload', payload: { filename: 'x', size: 4 } });
        expect(response.json()).toMatchObject({ authorization: 'none', completionUrl: '/v1/sessions/session-1/attachments/complete-upload' });
        expect(mocks.policy.setKey).toHaveBeenCalledWith('attachment-staging/unique');
        expect(mocks.policy.setContentLengthRange).toHaveBeenCalledWith(4, 4);
        const done = await app.inject({ method: 'POST', url: response.json().completionUrl, payload: { ref: response.json().ref } });
        expect(done.statusCode).toBe(200); expect(mocks.complete).toHaveBeenCalledWith(response.json().ref, 'user-1'); await app.close();
    });
    it('only issues download capabilities for committed, owned refs', async () => {
        const app = await createApp(); const url = '/v1/sessions/session-1/attachments/request-download';
        expect((await app.inject({ method: 'POST', url, payload: { ref: 'sessions/other/attachments/x' } })).statusCode).toBe(400);
        mocks.ready.mockResolvedValueOnce(false);
        expect((await app.inject({ method: 'POST', url, payload: { ref: 'sessions/session-1/attachments/x' } })).statusCode).toBe(409);
        const response = await app.inject({ method: 'POST', url, payload: { ref: 'sessions/session-1/attachments/x' } });
        expect(response.json().authorization).toBe('capability');
        expect(decodeURIComponent(response.json().downloadUrl)).toContain('signed:attachment-download:sessions/session-1/attachments/x');
        await app.close();
    });
});
