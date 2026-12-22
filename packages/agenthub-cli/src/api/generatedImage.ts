import { open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { encryptBlob } from './encryption';
import { detectSupportedImageType } from '../codex/utils/imageInput';

export async function uploadGeneratedImage(server: string, token: string, sessionId: string, bytes: Uint8Array,
    key: Uint8Array, request: typeof fetch = fetch) {
    const format = detectSupportedImageType(bytes);
    if (!format || bytes.length + 40 > 10 * 1024 * 1024) throw new Error('Unsupported generated image');
    const encrypted = Uint8Array.from(encryptBlob(bytes, key));
    const name = 'generated.' + format.extension;
    const base = new URL(server);
    const route = '/v1/sessions/' + encodeURIComponent(sessionId) + '/attachments/';
    const authorize = async (url: URL, payload: object) => {
        if (url.origin !== base.origin) throw new Error('Invalid attachment origin');
        const response = await request(url, {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
            headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });
        if (!response.ok) throw new Error('Attachment reservation failed');
        return response.json() as Promise<Record<string, unknown>>;
    };
    const target = await authorize(new URL(route + 'request-upload', base), { filename: name, size: encrypted.length });
    if (target.method !== 'POST' || typeof target.uploadUrl !== 'string' || typeof target.ref !== 'string'
        || !target.ref.startsWith('sessions/' + sessionId + '/attachments/')) throw new Error('Invalid attachment reservation');
    const url = new URL(target.uploadUrl, base);
    const remote = target.authorization === 'none';
    let body: FormData | ArrayBuffer = encrypted.buffer;
    if (remote) {
        if (url.protocol !== 'https:' || !target.formFields || typeof target.completionUrl !== 'string'
            || target.completionUrl !== route + 'complete-upload') throw new Error('Invalid object upload');
        const form = new FormData();
        for (const [field, value] of Object.entries(target.formFields)) {
            if (typeof value !== 'string') throw new Error('Invalid upload form');
            form.append(field, value);
        }
        form.append('file', new Blob([encrypted.buffer]), 'blob.enc');
        body = form;
    } else if (target.authorization !== 'capability' || url.origin !== base.origin) {
        throw new Error('Invalid local upload');
    }
    const uploaded = await request(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(45_000),
        headers: remote ? undefined : { 'Content-Type': 'application/octet-stream' }, body });
    if (!uploaded.ok) throw new Error('Image upload failed');
    if (remote && (await authorize(new URL(route + 'complete-upload', base), { ref: target.ref })).success !== true) {
        throw new Error('Image upload was not confirmed');
    }
    return { t: 'file' as const, name, mimeType: format.mimeType, size: bytes.length, ref: target.ref };
}

/** Only import native Codex output files. Workspace references stay tap-to-read. */
export async function readGeneratedImage(path: string, root = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'generated_images')) {
    if (!isAbsolute(path)) return null;
    const [base, file] = await Promise.all([realpath(root), realpath(path)]);
    const child = relative(base, file);
    if (!child || child === '..' || child.startsWith('..' + sep) || isAbsolute(child)) return null;
    const handle = await open(file, 'r');
    try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size < 1 || stat.size > 10 * 1024 * 1024 - 40) return null;
        const bytes = Buffer.alloc(stat.size);
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
        return bytesRead === bytes.length && detectSupportedImageType(bytes) ? bytes : null;
    } finally {
        await handle.close();
    }
}
