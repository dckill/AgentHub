import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    getRpcRoute,
    isLegacyRpcReadCompatibleMethod,
    parseRpcResponseEnvelopeWire,
    rpcMethodNames,
    serializeRpcRequestEnvelope,
} from '@artsum/agenthub-wire';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeBase64, decrypt, encodeBase64, encrypt } from '@/api/encryption';
import { RpcHandlerManager } from './RpcHandlerManager';

const key = new Uint8Array(32).fill(19);
const scope = 'session-security-test';
type EncryptionVariant = 'legacy' | 'dataKey';

function encryptedRequest(
    method: string,
    payload: unknown,
    options: {
        requestId?: string;
        issuedAt?: number;
        expiresAt?: number;
        variant?: EncryptionVariant;
        scope?: string;
    } = {},
) {
    const issuedAt = options.issuedAt ?? Date.now();
    return encodeBase64(encrypt(key, options.variant ?? 'legacy', serializeRpcRequestEnvelope({
        scope: options.scope ?? scope,
        method,
        requestId: options.requestId ?? '00000000-0000-4000-8000-000000000010',
        issuedAt,
        expiresAt: options.expiresAt ?? issuedAt + 30_000,
        payload,
    })));
}

function decryptResponse(
    response: string,
    method: string,
    requestId = '00000000-0000-4000-8000-000000000010',
    variant: EncryptionVariant = 'legacy',
) {
    const decrypted = decrypt(key, variant, decodeBase64(response));
    return parseRpcResponseEnvelopeWire(decrypted, {
        expectedScope: scope,
        expectedMethod: method,
        expectedRequestId: requestId,
    });
}

const replayRoots: string[] = [];

function replayRoot(): string {
    const root = mkdtempSync(join(tmpdir(), 'agenthub-rpc-manager-'));
    chmodSync(root, 0o700);
    replayRoots.push(root);
    return root;
}

function manager(
    variant: EncryptionVariant = 'legacy',
    options: { replayProtectionRoot?: string; authorizeEnvelope?: () => boolean | void | Promise<boolean | void> } = {},
) {
    return new RpcHandlerManager({
        scopePrefix: scope,
        encryptionKey: key,
        encryptionVariant: variant,
        ...options,
        logger: () => {},
    });
}

afterEach(() => {
    vi.useRealTimers();
    for (const root of replayRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('RpcHandlerManager authenticated envelope', () => {
    it.each(['legacy', 'dataKey'] as const)('rejects method substitution before either handler executes with %s encryption', async (variant) => {
        const rpc = manager(variant);
        const read = vi.fn(async () => ({ success: true }));
        const remove = vi.fn(async () => ({ success: true }));
        rpc.registerHandler('readFile', read);
        rpc.registerHandler('deleteFile', remove);

        const response = await rpc.handleRequest({
            method: getRpcRoute(scope, 'deleteFile'),
            params: encryptedRequest('readFile', { path: '/repo/file.ts' }, { variant }),
        });
        const envelope = decryptResponse(response, 'readFile', '00000000-0000-4000-8000-000000000010', variant);

        expect(envelope.payload).toMatchObject({ __rpcError: { code: 'INVALID_REQUEST' } });
        expect(read).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
    });

    it('rejects an authenticated envelope routed across scopes', async () => {
        const rpc = manager();
        const read = vi.fn(async () => ({ success: true }));
        rpc.registerHandler('readFile', read);

        await rpc.handleRequest({
            method: getRpcRoute(scope, 'readFile'),
            params: encryptedRequest('readFile', { path: '/repo/file.ts' }, { scope: 'another-session' }),
        });

        expect(read).not.toHaveBeenCalled();
    });

    it('coalesces concurrent and completed replays within the runner lifetime', async () => {
        const rpc = manager();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const remove = vi.fn(async () => {
            await gate;
            return { success: true };
        });
        rpc.registerHandler('deleteFile', remove);
        const params = encryptedRequest('deleteFile', { path: '/repo/file.ts' });
        const request = { method: getRpcRoute(scope, 'deleteFile'), params };

        const first = rpc.handleRequest(request);
        const concurrentReplay = rpc.handleRequest(request);
        release();
        const [firstResponse, concurrentResponse] = await Promise.all([first, concurrentReplay]);
        const completedResponse = await rpc.handleRequest(request);

        expect(remove).toHaveBeenCalledTimes(1);
        expect(concurrentResponse).toBe(firstResponse);
        expect(completedResponse).toBe(firstResponse);
    });

    it('rejects expired requests before invoking a handler', async () => {
        const rpc = manager();
        const remove = vi.fn(async () => ({ success: true }));
        rpc.registerHandler('deleteFile', remove);
        const issuedAt = Date.now() - 60_000;

        await rpc.handleRequest({
            method: getRpcRoute(scope, 'deleteFile'),
            params: encryptedRequest('deleteFile', { path: '/repo/file.ts' }, {
                issuedAt,
                expiresAt: issuedAt + 1_000,
            }),
        });

        expect(remove).not.toHaveBeenCalled();
    });

    it('does not downgrade a malformed secure envelope into legacy read compatibility', async () => {
        const rpc = manager();
        const metrics = vi.fn(async () => ({ sampledAt: 1 }));
        rpc.registerHandler('get-system-metrics', metrics);
        const malformedEnvelope = {
            version: 2,
            kind: 'request',
            scope,
            method: 'get-system-metrics',
            requestId: 'not-a-uuid',
            issuedAt: Date.now(),
            expiresAt: Date.now() + 30_000,
            payload: {},
        };

        const response = await rpc.handleRequest({
            method: getRpcRoute(scope, 'get-system-metrics'),
            params: encodeBase64(encrypt(key, 'legacy', ['agenthub-rpc', 2, malformedEnvelope])),
        });

        expect(metrics).not.toHaveBeenCalled();
        expect(decrypt(key, 'legacy', decodeBase64(response))).toMatchObject({
            __rpcError: { code: 'INVALID_REQUEST' },
        });
    });

    it('keeps explicit legacy read compatibility but rejects legacy writes and unknown extensions', async () => {
        const rpc = manager();
        const read = vi.fn(async () => ({ success: true, content: 'YQ==' }));
        const remove = vi.fn(async () => ({ success: true }));
        const extension = vi.fn(async () => ({ success: true }));
        rpc.registerHandler('readFile', read);
        rpc.registerHandler('deleteFile', remove);
        rpc.registerHandler('extension-method', extension);
        const legacyPayload = (payload: unknown) => encodeBase64(encrypt(key, 'legacy', payload));

        await rpc.handleRequest({ method: `${scope}:readFile`, params: legacyPayload({ path: '/repo/file.ts' }) });
        const writeResponse = await rpc.handleRequest({ method: `${scope}:deleteFile`, params: legacyPayload({ path: '/repo/file.ts' }) });
        const extensionResponse = await rpc.handleRequest({ method: `${scope}:extension-method`, params: legacyPayload({}) });

        expect(read).toHaveBeenCalledTimes(1);
        expect(remove).not.toHaveBeenCalled();
        expect(extension).not.toHaveBeenCalled();
        expect(decrypt(key, 'legacy', decodeBase64(writeResponse))).toMatchObject({
            __rpcError: { code: 'INVALID_REQUEST' },
        });
        expect(decrypt(key, 'legacy', decodeBase64(extensionResponse))).toMatchObject({
            __rpcError: { code: 'INVALID_REQUEST' },
        });
    });
    it('rejects every current non-allowlisted built-in method on the legacy route', async () => {
        const rpc = manager();
        const handlers = new Map<string, ReturnType<typeof vi.fn>>();
        for (const method of rpcMethodNames) {
            const handler = vi.fn();
            handlers.set(method, handler);
            rpc.registerHandler(method, handler);
        }
        const legacyPayload = encodeBase64(encrypt(key, 'legacy', {}));
        for (const method of rpcMethodNames.filter((name) => !isLegacyRpcReadCompatibleMethod(name))) {
            const response = await rpc.handleRequest({ method: `${scope}:${method}`, params: legacyPayload });
            expect(decrypt(key, 'legacy', decodeBase64(response)), method).toMatchObject({
                __rpcError: { code: 'INVALID_REQUEST' },
            });
            expect(handlers.get(method), method).not.toHaveBeenCalled();
        }
    });

    it('registers v2 routes for every method and legacy routes only for the read allowlist', () => {
        const rpc = manager();
        rpc.registerHandler('deleteFile', vi.fn());
        rpc.registerHandler('readFile', vi.fn());
        const emit = vi.fn();
        rpc.onSocketConnect({ emit } as any);
        expect(emit).toHaveBeenCalledWith('rpc-register', { method: getRpcRoute(scope, 'deleteFile') });
        expect(emit).not.toHaveBeenCalledWith('rpc-register', { method: `${scope}:deleteFile` });
        expect(emit).toHaveBeenCalledWith('rpc-register', { method: getRpcRoute(scope, 'readFile') });
        expect(emit).toHaveBeenCalledWith('rpc-register', { method: `${scope}:readFile` });
    });

    it('replays a completed side-effect result after manager restart without re-execution', async () => {
        const root = replayRoot();
        const requestId = '00000000-0000-4000-8000-000000000020';
        const params = encryptedRequest('deleteFile', { path: '/repo/file.ts' }, { requestId });
        const request = { method: getRpcRoute(scope, 'deleteFile'), params };
        const firstHandler = vi.fn(async () => ({ success: true }));
        const first = manager('legacy', { replayProtectionRoot: root });
        first.registerHandler('deleteFile', firstHandler);
        const firstResponse = await first.handleRequest(request);
        const restartedHandler = vi.fn(async () => ({ success: false }));
        const restarted = manager('legacy', { replayProtectionRoot: root });
        restarted.registerHandler('deleteFile', restartedHandler);
        const replayedResponse = await restarted.handleRequest(request);
        expect(firstHandler).toHaveBeenCalledOnce();
        expect(restartedHandler).not.toHaveBeenCalled();
        expect(decryptResponse(firstResponse, 'deleteFile', requestId).payload).toEqual({ success: true });
        expect(decryptResponse(replayedResponse, 'deleteFile', requestId).payload).toEqual({ success: true });
    });

    it.each([
        ['returns false', async () => false],
        ['throws', async () => { throw new Error('control state unavailable'); }],
    ])('persists a CONTROL_DENIED fence result when authorization %s', async (_label, authorizeEnvelope) => {
        const root = replayRoot();
        const requestId = '00000000-0000-4000-8000-000000000021';
        const params = encryptedRequest('deleteFile', { path: '/repo/file.ts' }, { requestId });
        const request = { method: getRpcRoute(scope, 'deleteFile'), params };
        const handler = vi.fn(async () => ({ success: true }));
        const denied = manager('legacy', { replayProtectionRoot: root, authorizeEnvelope });
        denied.registerHandler('deleteFile', handler);
        const deniedResponse = await denied.handleRequest(request);
        const shouldNotReauthorize = vi.fn(async () => true);
        const restarted = manager('legacy', { replayProtectionRoot: root, authorizeEnvelope: shouldNotReauthorize });
        restarted.registerHandler('deleteFile', handler);
        const replayedResponse = await restarted.handleRequest(request);
        expect(handler).not.toHaveBeenCalled();
        expect(shouldNotReauthorize).not.toHaveBeenCalled();
        expect(decryptResponse(deniedResponse, 'deleteFile', requestId).payload).toMatchObject({
            __rpcError: { code: 'CONTROL_DENIED' },
        });
        expect(decryptResponse(replayedResponse, 'deleteFile', requestId).payload).toMatchObject({
            __rpcError: { code: 'CONTROL_DENIED' },
        });
    });

    it('rejects reuse of a durable request id with a different authenticated envelope', async () => {
        const root = replayRoot();
        const requestId = '00000000-0000-4000-8000-000000000022';
        const rpc = manager('legacy', { replayProtectionRoot: root });
        const handler = vi.fn(async () => ({ success: true }));
        rpc.registerHandler('deleteFile', handler);
        await rpc.handleRequest({
            method: getRpcRoute(scope, 'deleteFile'),
            params: encryptedRequest('deleteFile', { path: '/repo/a' }, { requestId }),
        });
        const response = await rpc.handleRequest({
            method: getRpcRoute(scope, 'deleteFile'),
            params: encryptedRequest('deleteFile', { path: '/repo/b' }, { requestId }),
        });
        expect(handler).toHaveBeenCalledOnce();
        expect(decryptResponse(response, 'deleteFile', requestId).payload).toMatchObject({
            __rpcError: { code: 'INVALID_REQUEST' },
        });
    });

    it('returns a stable transport tombstone if side-effect response encryption fails after execution', async () => {
        const rpc = manager('legacy', { replayProtectionRoot: replayRoot() });
        const handler = vi.fn(async () => ({ success: true }));
        rpc.registerHandler('deleteFile', handler);
        (rpc as any).encryptPayload = vi.fn(() => { throw new Error('encryption unavailable'); });
        const request = {
            method: getRpcRoute(scope, 'deleteFile'),
            params: encryptedRequest('deleteFile', { path: '/repo/file.ts' }),
        };
        const response = await rpc.handleRequest(request);
        const replayed = await rpc.handleRequest(request);
        expect(handler).toHaveBeenCalledOnce();
        expect(response).toBe('agenthub-rpc:result-unknown');
        expect(replayed).toBe('agenthub-rpc:result-unknown');
    });

    it('rejects a registered unknown v2 extension before its handler executes', async () => {
        const rpc = manager();
        const extension = vi.fn(async () => ({ success: true }));
        rpc.registerHandler('extension-method', extension);
        const issuedAt = Date.now();
        const params = encodeBase64(encrypt(key, 'legacy', serializeRpcRequestEnvelope({
            scope,
            method: 'extension-method',
            requestId: '00000000-0000-4000-8000-000000000023',
            issuedAt,
            expiresAt: issuedAt + 30_000,
            payload: {},
        })));
        await rpc.handleRequest({ method: getRpcRoute(scope, 'extension-method'), params });
        expect(extension).not.toHaveBeenCalled();
    });

    it('rechecks expiry after asynchronous authorization and before handler execution', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(90_000);
        let release!: () => void;
        const authorization = new Promise<boolean>((resolve) => { release = () => resolve(true); });
        const root = replayRoot();
        const rpc = manager('legacy', { replayProtectionRoot: root, authorizeEnvelope: () => authorization });
        const handler = vi.fn(async () => ({ success: true }));
        rpc.registerHandler('deleteFile', handler);
        const requestId = '00000000-0000-4000-8000-000000000024';
        const pending = rpc.handleRequest({
            method: getRpcRoute(scope, 'deleteFile'),
            params: encryptedRequest('deleteFile', { path: '/repo/file.ts' }, {
                requestId,
                issuedAt: 89_000,
                expiresAt: 90_500,
            }),
        });
        await Promise.resolve();
        vi.setSystemTime(90_501);
        release();
        const response = await pending;
        expect(handler).not.toHaveBeenCalled();
        expect(decryptResponse(response, 'deleteFile', requestId).payload).toMatchObject({
            __rpcError: { code: 'EXPIRED' },
        });
        vi.useRealTimers();
    });

    it.each([
        ['throws after starting', async () => { throw new Error('write may already have happened'); }],
        ['returns an invalid response', async () => ({ success: 'invalid' })],
    ])('persists RESULT_UNKNOWN when a side-effecting handler %s', async (_label, implementation) => {
        const root = replayRoot();
        const requestId = '00000000-0000-4000-8000-000000000025';
        const handler = vi.fn(implementation);
        const rpc = manager('legacy', { replayProtectionRoot: root });
        rpc.registerHandler('deleteFile', handler);
        const request = {
            method: getRpcRoute(scope, 'deleteFile'),
            params: encryptedRequest('deleteFile', { path: '/repo/file.ts' }, { requestId }),
        };
        const first = await rpc.handleRequest(request);
        const replayed = await rpc.handleRequest(request);
        expect(handler).toHaveBeenCalledOnce();
        expect(decryptResponse(first, 'deleteFile', requestId).payload).toMatchObject({
            __rpcError: { code: 'RESULT_UNKNOWN' },
        });
        expect(decryptResponse(replayed, 'deleteFile', requestId).payload).toMatchObject({
            __rpcError: { code: 'RESULT_UNKNOWN' },
        });
    });

    it('returns the transport tombstone when durable result completion fails', async () => {
        const root = replayRoot();
        const rpc = manager('legacy', { replayProtectionRoot: root });
        const handler = vi.fn(async () => ({ success: true }));
        rpc.registerHandler('deleteFile', handler);
        vi.spyOn((rpc as any).replayStore, 'complete').mockReturnValue(false);
        const response = await rpc.handleRequest({
            method: getRpcRoute(scope, 'deleteFile'),
            params: encryptedRequest('deleteFile', { path: '/repo/file.ts' }),
        });
        expect(handler).toHaveBeenCalledOnce();
        expect(response).toBe('agenthub-rpc:result-unknown');
    });

});

it('returns the original session after a lost spawn acknowledgement and daemon replacement', async () => {
    const root = replayRoot();
    const method = 'spawn-agenthub-session';
    const requestId = '00000000-0000-4000-8000-000000000042';
    const request = { method: getRpcRoute(scope, method),
        params: encryptedRequest(method, { directory: '/repo', agent: 'codex' }, { requestId }) };
    const launch = vi.fn(async () => ({ type: 'success', sessionId: 'created-once' }));
    const first = manager('legacy', { replayProtectionRoot: root });
    first.registerHandler(method, launch);
    await first.handleRequest(request); // The caller never sees this acknowledgement.
    const replacement = manager('legacy', { replayProtectionRoot: root });
    replacement.registerHandler(method, launch);
    const replayed = await replacement.handleRequest(request);
    expect(launch).toHaveBeenCalledOnce();
    expect(decryptResponse(replayed, method, requestId).payload).toEqual({ type: 'success', sessionId: 'created-once' });
});

it('rechecks the original native caller when queued work is dispatched after control changed', async () => {
    let allowed = true;
    const authorizeEnvelope = vi.fn((_request: unknown) => allowed);
    const manager = new RpcHandlerManager({scopePrefix:scope,encryptionKey:key,encryptionVariant:'legacy',authorizeEnvelope});
    let deferred!: () => Promise<boolean>;
    manager.registerHandler('native-action', (_,check) => {
        deferred = check!;
        return {ok:true};
    });
    const method = 'native-action';
    const params = encryptedRequest(method,{generation:'g',action:{type:'review',target:{type:'uncommittedChanges'}}});
    const result = await manager.handleRequest({method:getRpcRoute(scope,method),params});
    expect(decryptResponse(result,method).payload).toEqual({ok:true});
    allowed = false;
    expect(await deferred()).toBe(false);
    expect(authorizeEnvelope).toHaveBeenCalledTimes(2);
    expect(authorizeEnvelope.mock.calls[1]).toEqual(authorizeEnvelope.mock.calls[0]);
});
