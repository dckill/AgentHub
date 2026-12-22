import { compressedFileRpcSchema, supportsFileRpcCompression } from '@artsum/agenthub-wire';
import { inflateSync } from 'fflate';
import { decodeBase64 } from '@/encryption/base64';

export function requestFileCompression(method: string, request: unknown) {
    if (!supportsFileRpcCompression(method, request)) return request;
    return { ...(request as object), acceptEncoding: 'deflate-raw' };
}

export function unpackFileResponse(method: string, request: unknown, payload: unknown): unknown {
    if (!payload || typeof payload !== 'object' || !('__fileRpcEncoding' in payload)) return payload;
    if (!supportsFileRpcCompression(method, request)) throw new Error('Unexpected compressed RPC');
    const { bytes, data } = compressedFileRpcSchema.parse(payload);
    if (data.length >= bytes) throw new Error('Invalid compressed RPC length');
    // A fixed buffer caps expansion. One spare byte detects truncated output.
    const result = inflateSync(decodeBase64(data), { out: new Uint8Array(bytes + 1) });
    if (result.length !== bytes) throw new Error('Invalid expanded RPC length');
    return JSON.parse(new TextDecoder().decode(result));
}
