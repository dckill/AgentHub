import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import type { Fastify } from '../types';
import { db } from '@/storage/db';
import { createLocalFileToken, getLocalFilesDir, isLocalStorage, s3bucket, s3client, verifyLocalFileToken } from '@/storage/files';
import { attachmentObjectStore } from '@/storage/attachmentObjectStore';
import { AttachmentUploadError, reserveAttachment, uploadLocalAttachment, completeRemoteAttachment, attachmentReady, UPLOAD_TTL_MS } from '@/storage/attachmentUploads';
import { FixedWindowRateLimiter } from '../utils/resourceLimits';
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const uploadLimiter = new FixedWindowRateLimiter({ limit: 60, windowMs: 60_000, maxSubjects: 10_000 });
export function parseSessionAttachmentRef(sessionId: string, ref: string): string | null {
    const prefix = `sessions/${sessionId}/attachments/`;
    if (!ref.startsWith(prefix)) return null;
    const filename = ref.slice(prefix.length);
    return filename && !filename.includes('/') && !filename.includes('..') ? filename : null;
}

function safeAttachmentFilename(filename: string): boolean {
    return filename.length > 0 && !filename.includes('/') && !filename.includes('..');
}

function fail(reply: any, error: unknown) {
    if (error instanceof AttachmentUploadError) {
        if (error.statusCode === 503) reply.header('Retry-After', '2');
        return reply.code(error.statusCode).send({ error: error.message });
    }
    throw error;
}
export function attachmentRoutes(app: Fastify) {
    app.post('/v1/sessions/:sessionId/attachments/request-upload', {
        schema: { params: z.object({ sessionId: z.string() }),
            body: z.object({ filename: z.string().min(1).max(255), size: z.number().int().nonnegative().max(MAX_ATTACHMENT_BYTES) }) },
        preHandler: app.authenticate,
    }, async (request, reply) => {
        const { sessionId } = request.params;
        const rate = uploadLimiter.consume(request.userId);
        if (!rate.allowed) return reply.header('Retry-After', String(Math.ceil(rate.retryAfterMs / 1000))).code(429).send({ error: 'Too many upload requests' });
        if (!await db.session.findFirst({ where: { id: sessionId, accountId: request.userId }, select: { id: true } })) return reply.code(404).send({ error: 'Session not found' });
        try {
            const { record, token } = await reserveAttachment(request.userId, sessionId, request.body.size, !isLocalStorage());
            if (isLocalStorage()) return reply.send({ ref: record.ref,
                uploadUrl: `/v1/sessions/${encodeURIComponent(sessionId)}/attachments/${record.id}.enc?token=${encodeURIComponent(token)}`,
                method: 'POST', authorization: 'capability' });
            const policy = s3client.newPostPolicy();
            policy.setBucket(s3bucket);
            policy.setKey(record.stagingRef!);
            policy.setExpires(record.expiresAt);
            policy.setContentLengthRange(record.declaredBytes, record.declaredBytes);
            const { postURL, formData } = await s3client.presignedPostPolicy(policy);
            return reply.send({ ref: record.ref, uploadUrl: postURL, method: 'POST', authorization: 'none', formFields: formData,
                completionUrl: `/v1/sessions/${encodeURIComponent(sessionId)}/attachments/complete-upload` });
        } catch (error) { return fail(reply, error); }
    });
    app.post('/v1/sessions/:sessionId/attachments/complete-upload', {
        schema: { params: z.object({ sessionId: z.string() }), body: z.object({ ref: z.string() }) },
        preHandler: app.authenticate,
    }, async (request, reply) => {
        if (isLocalStorage()) return reply.code(404).send({ error: 'Remote upload unavailable' });
        if (!parseSessionAttachmentRef(request.params.sessionId, request.body.ref)) return reply.code(400).send({ error: 'Invalid attachment ref' });
        try { await completeRemoteAttachment(request.body.ref, request.userId); return reply.send({ success: true }); }
        catch (error) { return fail(reply, error); }
    });
    app.post('/v1/sessions/:sessionId/attachments/:attachmentFile', {
        bodyLimit: MAX_ATTACHMENT_BYTES,
        schema: { params: z.object({ sessionId: z.string(), attachmentFile: z.string() }), querystring: z.object({ token: z.string().max(200) }) },
        // Deliberately no account bearer: this endpoint accepts only a ref-bound upload capability.
    }, async (request, reply) => {
        if (!isLocalStorage()) return reply.code(404).send({ error: 'Direct upload unavailable' });
        const { sessionId, attachmentFile } = request.params;
        if (!safeAttachmentFilename(attachmentFile)) return reply.code(404).send({ error: 'Invalid attachment file' });
        if (!Buffer.isBuffer(request.body)) return reply.code(400).send({ error: 'Expected encrypted bytes' });
        try {
            await uploadLocalAttachment(`sessions/${sessionId}/attachments/${attachmentFile}`, request.query.token, request.body);
            return reply.send({ success: true });
        } catch (error) { return fail(reply, error); }
    });
    app.post('/v1/sessions/:sessionId/attachments/request-download', {
        schema: { params: z.object({ sessionId: z.string() }), body: z.object({ ref: z.string() }) }, preHandler: app.authenticate,
    }, async (request, reply) => {
        const { sessionId } = request.params;
        const filename = parseSessionAttachmentRef(sessionId, request.body.ref);
        if (!filename) return reply.code(400).send({ error: 'Invalid attachment ref' });
        const session = await db.session.findFirst({ where: { id: sessionId, accountId: request.userId }, select: { id: true } });
        if (!session) return reply.code(404).send({ error: 'Session not found' });
        try {
            if (!await attachmentReady(request.userId, sessionId, request.body.ref)) return reply.code(409).send({ error: 'Attachment not committed' });
            if (isLocalStorage()) {
                const token = createLocalFileToken(`attachment-download:${request.body.ref}`, Date.now() + UPLOAD_TTL_MS);
                return reply.send({ downloadUrl: `/v1/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(filename)}?token=${encodeURIComponent(token)}`, authorization: 'capability' });
            }
            return reply.send({ downloadUrl: await s3client.presignedGetObject(s3bucket, request.body.ref, UPLOAD_TTL_MS / 1000), authorization: 'none' });
        } catch (error) { return fail(reply, error); }
    });
    app.get('/v1/sessions/:sessionId/attachments/:attachmentFile', {
        schema: { params: z.object({ sessionId: z.string(), attachmentFile: z.string() }), querystring: z.object({ token: z.string().max(200) }) },
    }, async (request, reply) => {
        if (!isLocalStorage()) return reply.code(404).send({ error: 'Direct download unavailable' });
        const { sessionId, attachmentFile } = request.params;
        if (!safeAttachmentFilename(attachmentFile)) return reply.code(404).send({ error: 'Invalid attachment file' });
        const ref = `sessions/${sessionId}/attachments/${attachmentFile}`;
        if (!verifyLocalFileToken(`attachment-download:${ref}`, request.query.token)) return reply.code(403).send({ error: 'Invalid download capability' });
        const session = await db.session.findUnique({ where: { id: sessionId }, select: { accountId: true } });
        if (!session || !await attachmentReady(session.accountId, sessionId, ref)) return reply.code(404).send({ error: 'Attachment not found' });
        try { await attachmentObjectStore.stat(ref); }
        catch { return reply.code(404).send({ error: 'Attachment not found' }); }
        reply.header('Cache-Control', 'no-store, private');
        reply.header('Referrer-Policy', 'no-referrer');
        return reply.type('application/octet-stream').send(fs.createReadStream(path.resolve(getLocalFilesDir(), ref)));
    });
}
