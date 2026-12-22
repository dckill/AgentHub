import { promisify } from 'node:util';
import { deflateRaw } from 'node:zlib';
import { MAX_FILE_RPC_JSON_BYTES, MIN_FILE_RPC_JSON_BYTES, supportsFileRpcCompression } from '@artsum/agenthub-wire';

const deflate = promisify(deflateRaw);

export async function compressFileResponse(method: string, request: unknown, result: unknown): Promise<unknown> {
    if ((request as { acceptEncoding?: unknown } | null)?.acceptEncoding !== 'deflate-raw' ||
        !supportsFileRpcCompression(method, request) || !(result as { success?: boolean } | null)?.success) return result;
    const json = JSON.stringify(result);
    if (json.length > MAX_FILE_RPC_JSON_BYTES) return result;
    const bytes = Buffer.byteLength(json);
    if (bytes < MIN_FILE_RPC_JSON_BYTES || bytes > MAX_FILE_RPC_JSON_BYTES) return result;
    try {
        const packed = await deflate(json, { level: 6 });
        // Count the Base64 expansion and the wrapper before opting in.
        if (4 * Math.ceil(packed.length / 3) + 80 >= bytes * 0.9) return result;
        return { __fileRpcEncoding: 'deflate-raw', bytes, data: packed.toString('base64') };
    } catch {
        return result;
    }
}
