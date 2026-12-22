import type { AuthCredentials } from '@/auth/tokenStorage';
import { getServerUrl } from './serverConfig';
import { appendFormFile } from './uploadFormFile';

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export type AttachmentUploadTarget = {
    ref: string;
    uploadUrl: string;
    method: 'POST';
    authorization?: 'capability' | 'none';
    formFields?: Record<string, string>;
    completionUrl?: string;
};

type AttachmentContext = { serverUrl: string; token: string; isCurrent: () => boolean; size?: number };
// Keep credentials/context out of JSON targets, logs and server-controlled fields.
const uploadContexts = new WeakMap<object, AttachmentContext>();

function attachmentContext(credentials: AuthCredentials, isCurrent: () => boolean): AttachmentContext {
    return { serverUrl: new URL(getServerUrl()).origin, token: credentials.token, isCurrent };
}

function assertCurrent(context: AttachmentContext, credentials: AuthCredentials): void {
    if (
        !context.isCurrent() ||
        new URL(getServerUrl()).origin !== context.serverUrl ||
        credentials.token !== context.token
    ) {
        throw new Error('Attachment context changed');
    }
}

function validateSize(size: number): void {
    if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_ATTACHMENT_BYTES) {
        throw new Error('Attachment must contain 1 byte to 10MB encrypted data');
    }
}

function reachableUrl(value: string, serverUrl: string, sameOrigin: boolean): string {
    if (typeof value !== 'string' || !value || value.trim() !== value || value.includes('\\'))
        throw new Error('Invalid attachment URL');
    const url = new URL(value, serverUrl);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password)
        throw new Error('Invalid attachment URL');
    if (sameOrigin && url.origin !== serverUrl) throw new Error('Untrusted attachment origin');
    if (!sameOrigin && url.origin !== serverUrl && url.protocol !== 'https:')
        throw new Error('Insecure external attachment URL');
    return url.toString();
}

function validateTarget(target: AttachmentUploadTarget, serverUrl: string): AttachmentUploadTarget {
    if (!target || target.method !== 'POST' || typeof target.ref !== 'string' || !target.ref)
        throw new Error('Invalid attachment upload target');
    if (target.authorization !== undefined && target.authorization !== 'capability' && target.authorization !== 'none')
        throw new Error('Invalid upload authorization');
    const external = target.authorization === 'none';
    if (
        target.completionUrl !== undefined &&
        (typeof target.completionUrl !== 'string' ||
            !target.completionUrl.startsWith('/') ||
            target.completionUrl.startsWith('//'))
    )
        throw new Error('Completion URL must be server-relative');
    if (target.completionUrl !== undefined && !external)
        throw new Error('Completion URL is only valid for object uploads');
    if (external && (!target.formFields || !target.completionUrl))
        throw new Error('Object upload requires fields and completion URL');
    if (!external && target.formFields) throw new Error('Unexpected upload form fields');
    if (
        target.formFields &&
        (typeof target.formFields !== 'object' ||
            Array.isArray(target.formFields) ||
            Object.entries(target.formFields).some(([k, v]) => !k || typeof v !== 'string'))
    )
        throw new Error('Invalid upload form fields');
    if (target.completionUrl) reachableUrl(target.completionUrl, serverUrl, true);
    return {
        ...target,
        uploadUrl: reachableUrl(target.uploadUrl, serverUrl, !external),
        completionUrl: target.completionUrl,
    };
}

function waitForInventory(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', abort);
            resolve();
        }, ms);
        function abort() {
            clearTimeout(timer);
            reject(new Error('Attachment upload cancelled'));
        }
        if (signal?.aborted) abort();
        else signal?.addEventListener('abort', abort, { once: true });
    });
}

export async function requestAttachmentUpload(
    credentials: AuthCredentials,
    sessionId: string,
    filename: string,
    encryptedSize: number,
    isCurrent: () => boolean = () => true,
    signal?: AbortSignal,
): Promise<AttachmentUploadTarget> {
    validateSize(encryptedSize);
    const context = attachmentContext(credentials, isCurrent);
    context.size = encryptedSize;
    assertCurrent(context, credentials);
    const reserve = () =>
        fetch(`${context.serverUrl}/v1/sessions/${encodeURIComponent(sessionId)}/attachments/request-upload`, {
            method: 'POST',
            redirect: 'error',
            headers: { Authorization: `Bearer ${credentials.token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ filename, size: encryptedSize }),
            signal,
        });
    let response = await reserve();
    // Only this explicit pre-reservation response guarantees no capability was issued.
    for (let attempt = 0; response.status === 503 && attempt < 6; attempt++) {
        assertCurrent(context, credentials);
        const body = await response.json().catch(() => null);
        if (body?.error !== 'Attachment inventory in progress; retry request') break;
        const seconds = Number(response.headers.get('Retry-After') ?? 2);
        if (!Number.isFinite(seconds) || seconds > 5) break;
        await waitForInventory(Math.max(1, seconds) * 1000, signal);
        assertCurrent(context, credentials);
        response = await reserve();
    }
    assertCurrent(context, credentials);
    if (!response.ok) throw new Error(`Attachment upload reservation failed (${response.status})`);
    const target = validateTarget(await response.json(), context.serverUrl);
    assertCurrent(context, credentials);
    uploadContexts.set(target, context);
    return target;
}

export async function uploadEncryptedAttachment(
    target: Pick<AttachmentUploadTarget, 'uploadUrl' | 'method' | 'formFields' | 'authorization' | 'completionUrl'> & {
        ref?: string;
    },
    bytes: Uint8Array,
    credentials: AuthCredentials,
    isCurrent: () => boolean = () => true,
    signal?: AbortSignal,
): Promise<void> {
    validateSize(bytes.length);
    const context = uploadContexts.get(target) ?? attachmentContext(credentials, isCurrent);
    assertCurrent(context, credentials);
    if (!isCurrent()) throw new Error('Attachment context changed');
    if (context.size !== undefined && context.size !== bytes.length)
        throw new Error('Attachment reservation size mismatch');
    const validated = validateTarget(
        { ...target, ref: target.ref ?? (target.authorization === 'none' ? '' : 'legacy') },
        context.serverUrl,
    );
    let body: FormData | ArrayBuffer;
    let headers: Record<string, string> | undefined;
    let cleanup: (() => Promise<void>) | undefined;
    try {
        if (validated.authorization === 'none') {
            const form = new FormData();
            for (const [key, value] of Object.entries(validated.formFields!)) form.append(key, value);
            cleanup = await appendFormFile(form, bytes, 'file', 'blob.enc', 'application/octet-stream');
            body = form;
        } else {
            body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
            headers = { 'Content-Type': 'application/octet-stream' };
            // Legacy servers are supported only at the exact configured origin.
            // React Native fetch uses XHR and does not enforce redirect:error. Legacy
            // cross-origin header stripping therefore depends on the native transport;
            // current servers use capabilities for object transfer instead.
            if (validated.authorization === undefined) headers.Authorization = `Bearer ${credentials.token}`;
        }
        assertCurrent(context, credentials);
        if (!isCurrent()) throw new Error('Attachment context changed');
        const response = await fetch(validated.uploadUrl, { method: 'POST', redirect: 'error', headers, body, signal });
        assertCurrent(context, credentials);
        if (!isCurrent()) throw new Error('Attachment context changed');
        if (!response.ok) throw new Error(`Attachment upload failed (${response.status})`);
        if (validated.completionUrl) {
            const completion = await fetch(new URL(validated.completionUrl, context.serverUrl).toString(), {
                method: 'POST',
                redirect: 'error',
                headers: { Authorization: `Bearer ${credentials.token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ ref: validated.ref }),
                signal,
            });
            assertCurrent(context, credentials);
            if (!isCurrent()) throw new Error('Attachment context changed');
            if (completion.status !== 200 || (await completion.json()).success !== true)
                throw new Error('Attachment completion failed');
            assertCurrent(context, credentials);
        }
    } finally {
        await cleanup?.();
    }
}

export async function downloadEncryptedAttachment(
    credentials: AuthCredentials,
    sessionId: string,
    ref: string,
    isCurrent: () => boolean = () => true,
): Promise<Uint8Array> {
    const context = attachmentContext(credentials, isCurrent);
    assertCurrent(context, credentials);
    const reservation = await fetch(
        `${context.serverUrl}/v1/sessions/${encodeURIComponent(sessionId)}/attachments/request-download`,
        {
            method: 'POST',
            redirect: 'error',
            headers: { Authorization: `Bearer ${credentials.token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ ref }),
        },
    );
    assertCurrent(context, credentials);
    if (!reservation.ok) throw new Error(`Attachment download reservation failed (${reservation.status})`);
    const target = await reservation.json();
    assertCurrent(context, credentials);
    if (![undefined, 'none', 'capability', 'account'].includes(target.authorization))
        throw new Error('Invalid download authorization');
    const downloadUrl = reachableUrl(
        target.downloadUrl,
        context.serverUrl,
        target.authorization === 'account' || target.authorization === 'capability',
    );
    const account =
        target.authorization === 'account' ||
        (target.authorization === undefined && new URL(downloadUrl).origin === context.serverUrl);
    const response = await fetch(downloadUrl, {
        redirect: 'error',
        headers: account ? { Authorization: `Bearer ${credentials.token}` } : undefined,
    });
    assertCurrent(context, credentials);
    if (!response.ok) throw new Error(`Attachment download failed (${response.status})`);
    const length = response.headers.get('content-length');
    if (length !== null && Number(length) > MAX_ATTACHMENT_BYTES)
        throw new Error('Attachment download exceeds 10MB limit');
    const buffer = await response.arrayBuffer();
    assertCurrent(context, credentials);
    if (buffer.byteLength > MAX_ATTACHMENT_BYTES) throw new Error('Attachment download exceeds 10MB limit');
    return new Uint8Array(buffer);
}
