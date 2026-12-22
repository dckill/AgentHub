import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CopyConditions } from 'minio';
import { getLocalFilesDir, isLocalStorage, s3bucket, s3client } from './files';

export type StoredAttachment = { ref: string; size: number };
export interface AttachmentObjectStore {
    list(prefix: string, limit: number, signal?: AbortSignal): Promise<StoredAttachment[]>;
    put(ref: string, bytes: Buffer, signal?: AbortSignal): Promise<void>;
    stat(ref: string, signal?: AbortSignal): Promise<{ size: number; etag?: string }>;
    promote(staging: string, ref: string, etag?: string, signal?: AbortSignal): Promise<void>;
    remove(ref: string, signal?: AbortSignal): Promise<void>;
    removePrefix(prefix: string, signal?: AbortSignal): Promise<void>;
}

function validSegment(value: string) { return value.length > 0 && value !== '.' && value !== '..' && !value.includes('\\') && !value.includes('\0'); }
function validLocalRef(ref: string) {
    const parts = ref.split('/');
    return parts.length === 4 && parts[0] === 'sessions' && parts[2] === 'attachments' && validSegment(parts[1]) && validSegment(parts[3]);
}
async function ensureOwnedParents(root: string, parent: string) {
    const segments = path.relative(root, parent).split(path.sep).filter(Boolean);
    let current = root;
    for (const segment of segments) {
        current = path.join(current, segment);
        try {
            const stat = await fs.lstat(current);
            if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Object parent is not a server-owned directory');
        } catch (error: any) {
            if (error?.code !== 'ENOENT') throw error;
            // Never use recursive mkdir here: lstat each newly created path component first.
            await fs.mkdir(current);
            const stat = await fs.lstat(current);
            if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Object parent is not a server-owned directory');
        }
    }
}
async function localPath(ref: string, create = false): Promise<string> {
    if (!validLocalRef(ref)) throw new Error('Invalid attachment object path');
    const root = path.resolve(getLocalFilesDir());
    const target = path.resolve(root, ref);
    if (!target.startsWith(`${root}${path.sep}`)) throw new Error('Invalid object path');
    if (create) await ensureOwnedParents(root, path.dirname(target));
    // Storage is server-owned. This is an lstat-before-use guard, not a claim of complete
    // symlink safety: a hostile local writer can still race a later open/read (TOCTOU).
    let current = root;
    for (const segment of path.relative(root, target).split(path.sep).slice(0, -1)) {
        current = path.join(current, segment);
        if ((await fs.lstat(current)).isSymbolicLink()) throw new Error('Object parent is a symbolic link');
    }
    return target;
}

export const attachmentObjectStore: AttachmentObjectStore = {
    async list(prefix, limit, signal) {
        const result: StoredAttachment[] = [];
        if (isLocalStorage()) {
            let dir;
            try { dir = await fs.opendir(path.dirname(await localPath(`${prefix}/placeholder`))); }
            catch (error: any) { if (error.code === 'ENOENT') return []; throw error; }
            for await (const entry of dir) {
                if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('Unexpected object in attachment inventory');
                const ref = `${prefix}/${entry.name}`;
                result.push({ ref, size: (await fs.lstat(await localPath(ref))).size });
                if (result.length > limit) throw new Error('Attachment inventory exceeds bounded scan');
            }
            return result;
        }
        const stream = s3client.listObjectsV2(s3bucket, `${prefix}/`, true);
        signal?.addEventListener('abort', () => stream.destroy(signal.reason), { once: true });
        const deadline = setTimeout(() => stream.destroy(new Error('Object listing deadline exceeded')), 15_000);
        deadline.unref();
        try {
            for await (const item of stream) {
                if (!item.name || !Number.isSafeInteger(item.size)) throw new Error('Invalid object inventory');
                result.push({ ref: item.name, size: item.size });
                if (result.length > limit) throw new Error('Attachment inventory exceeds bounded scan');
            }
        } finally { clearTimeout(deadline); stream.destroy(); }
        return result;
    },
    async put(ref, bytes, signal) {
        const target = await localPath(ref, true);
        const tmp = `${target}.${randomUUID()}.tmp`;
        try {
            await fs.writeFile(tmp, bytes, { flag: 'wx', mode: 0o600, signal });
            // hard-link makes publication atomic and refuses overwriting an existing final object.
            await fs.link(tmp, target);
        } finally { await fs.rm(tmp, { force: true }); }
    },
    async stat(ref, signal) {
        if (isLocalStorage()) {
            const stat = await fs.lstat(await localPath(ref));
            if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Invalid attachment object');
            return { size: stat.size };
        }
        return s3client.statObject(s3bucket, ref);
    },
    async promote(staging, ref, etag, signal) {
        const conditions = new CopyConditions();
        if (etag) conditions.setMatchETag(etag);
        await s3client.copyObject(s3bucket, ref, `/${s3bucket}/${staging}`, conditions);
    },
    async remove(ref, signal) {
        if (isLocalStorage()) {
            try { await fs.rm(await localPath(ref), { force: true }); }
            catch (error: any) { if (error.code !== 'ENOENT') throw error; }
        } else await s3client.removeObject(s3bucket, ref);
    },
    async removePrefix(prefix, signal) {
        if (isLocalStorage()) {
            try { await fs.rm(path.dirname(await localPath(`${prefix}/placeholder`)), { recursive: true, force: true }); }
            catch (error: any) { if (error.code !== 'ENOENT') throw error; }
            return;
        }
        const stream = s3client.listObjectsV2(s3bucket, `${prefix}/`, true);
        signal?.addEventListener('abort', () => stream.destroy(signal.reason), { once: true });
        const deadline = setTimeout(() => stream.destroy(new Error('Object listing deadline exceeded')), 15_000);
        deadline.unref();
        let batch: string[] = [];
        let removed = 0;
        const flush = async () => {
            if (!batch.length) return;
            const errors = await s3client.removeObjects(s3bucket, batch);
            if (errors?.length) throw new Error('Partial object deletion failure');
            removed += batch.length;
            batch = [];
            if (removed >= 1000) throw new Error('Cleanup batch limit reached; resume remaining objects');
        };
        try {
            for await (const object of stream) {
                if (object.name) batch.push(object.name);
                if (batch.length >= 100) await flush();
            }
            await flush();
        } finally { clearTimeout(deadline); stream.destroy(); }
    },
};
