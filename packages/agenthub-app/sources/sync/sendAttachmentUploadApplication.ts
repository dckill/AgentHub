import type { AuthCredentials } from '@/auth/tokenStorage';
import type { AttachmentUploadTarget } from './apiAttachments';
import type { UploadedImageAttachment } from './attachmentMessage';

export type SendImage = {
    data: string;
    mimeType: string;
    name?: string;
    width?: number;
    height?: number;
};

export type UploadImageAttachmentsParams = {
    sessionId: string;
    images: SendImage[];
    onFailure?: (index: number) => void;
    credentials: AuthCredentials | null;
    blobKey: Uint8Array | null;
    decodeBase64: (data: string) => Uint8Array;
    encryptBlob: (bytes: Uint8Array, key: Uint8Array) => Uint8Array;
    requestUpload: (
        credentials: AuthCredentials,
        sessionId: string,
        filename: string,
        encryptedSize: number,
        isCurrent?: () => boolean, signal?: AbortSignal,
    ) => Promise<AttachmentUploadTarget>;
    uploadEncrypted: (
        target: AttachmentUploadTarget,
        bytes: Uint8Array,
        credentials: AuthCredentials,
        isCurrent?: () => boolean, signal?: AbortSignal,
    ) => Promise<void>;
    logFailure: (message: string) => void;
    isCurrent?: () => boolean;
    signal?: AbortSignal;
};

export async function uploadImageAttachments({
    sessionId,
    images,
    onFailure,
    credentials,
    blobKey,
    decodeBase64,
    encryptBlob,
    requestUpload,
    uploadEncrypted,
    logFailure,
    isCurrent: isCurrentParam,
    signal,
}: UploadImageAttachmentsParams): Promise<{ uploaded: UploadedImageAttachment[]; failed: number }> {
    const isCurrent = isCurrentParam ?? (() => true);
    if (!credentials || !blobKey) {
        logFailure(`Upload unavailable for session ${sessionId}: missing credentials or blob key`);
        images.forEach((_, index) => onFailure?.(index));
        return { uploaded: [], failed: images.length };
    }

    const uploaded: UploadedImageAttachment[] = [];
    let failed = 0;
    for (const [index, image] of images.entries()) {
        if (!isCurrent()) return { uploaded, failed };
        try {
            const bytes = decodeBase64(image.data);
            if (bytes.length === 0) throw new Error('Attachment is empty');
            const encrypted = encryptBlob(bytes, blobKey);
            if (!isCurrent()) return { uploaded, failed };
            const target = await requestUpload(
                credentials,
                sessionId,
                image.name ?? 'image',
                encrypted.length,
                isCurrent,
                signal,
            );
            if (!isCurrent()) return { uploaded, failed };
            await uploadEncrypted(target, encrypted, credentials, isCurrent, signal);
            if (!isCurrent()) return { uploaded, failed };
            uploaded.push({
                ref: target.ref,
                name: image.name ?? 'image',
                size: bytes.length,
                mimeType: image.mimeType,
                width: image.width,
                height: image.height,
            });
        } catch (error) {
            failed += 1;
            onFailure?.(index);
            logFailure(error instanceof Error ? error.message : String(error));
        }
    }
    return { uploaded, failed };
}
