import { describe, expect, it } from 'vitest';
import { deflateRawSync } from 'node:zlib';
import { MAX_FILE_RPC_JSON_BYTES, parseRpcRequest, parseRpcResponse, projectFileListing } from '@artsum/agenthub-wire';
import { requestFileCompression, unpackFileResponse } from './fileCompression';
describe('negotiated file RPC responses', () => {
    const text = '中文预览⚙️'.repeat(1200);
    const request = { path: '/note' };
    const original = { success: true, content: Buffer.from(text).toString('base64') };
    const json = JSON.stringify(original);
    const packed = {
        __fileRpcEncoding: 'deflate-raw',
        bytes: Buffer.byteLength(json),
        data: deflateRawSync(json).toString('base64'),
    };
    it('reads older responses and compressed ones before method validation', () => {
        expect(parseRpcRequest('readFile', requestFileCompression('readFile', request))).toMatchObject({
            acceptEncoding: 'deflate-raw',
        });
        expect(unpackFileResponse('readFile', request, original)).toBe(original);
        expect(parseRpcResponse('readFile', unpackFileResponse('readFile', request, packed))).toEqual(original);
    });
    it('does not opt downloads, writes or unrelated commands into compression', () => {
        for (const [method, params] of [
            ['readFile', { path: '/note', offset: 0, length: 10 }],
            ['writeFile', request],
            ['exec', { executable: 'git', args: ['commit'] }],
        ] as const) {
            expect(requestFileCompression(method, params)).toBe(params);
            expect(() => unpackFileResponse(method, params, packed)).toThrow();
        }
    });
    it.each([packed.bytes - 1, packed.bytes + 1, MAX_FILE_RPC_JSON_BYTES + 1])(
        'rejects mismatched or excessive sizes (%i)',
        (bytes) => {
            expect(() => unpackFileResponse('readFile', request, { ...packed, bytes })).toThrow();
        },
    );
    it('projects only first results or unique direct children, including for an old runner', () => {
        const files = 'a/index.ts\na/b/one.md\na/b/two.md\nabc/readme.md\nfile.txt\n';
        expect(projectFileListing(files, { kind: 'first', limit: 1 })).toEqual(['a/index.ts']);
        expect(projectFileListing(files, { kind: 'children', prefix: 'a/' })).toEqual(['a/index.ts', 'a/b/']);
        expect(projectFileListing(files, { kind: 'children', prefix: '' })).toEqual(['a/', 'abc/', 'file.txt']);
    });
});
