import { beforeEach, describe, expect, it, vi } from 'vitest';
import { io } from 'socket.io-client';

vi.hoisted(() => {
    (globalThis as typeof globalThis & { __DEV__?: boolean }).__DEV__ = false;
});

vi.mock('react-native', () => ({
    Platform: { OS: 'android' },
}));

vi.mock('expo-constants', () => ({
    default: { expoConfig: { version: '1.0.0' } },
}));

const rpcRequestId = '00000000-0000-4000-8000-000000000101';
vi.mock('expo-crypto', () => ({ randomUUID: () => '00000000-0000-4000-8000-000000000101' }));

vi.mock('@/auth/tokenStorage', () => ({
    TokenStorage: {
        getCredentials: vi.fn(),
    },
}));

vi.mock('./storage', () => ({
    storage: {
        getState: vi.fn(() => ({ localSettings: { verboseLogging: false } })),
    },
}));

vi.mock('./deviceIdentity', () => ({ getOrCreateDeviceId: () => 'device-test' }));

vi.mock('socket.io-client', () => ({
    io: vi.fn(),
}));

import { apiSocket, RpcError } from './apiSocket';
import { sessionControlStore } from './sessionControlStore';

function secureResponse(scope: string, method: string, payload: unknown, overrides: Record<string, unknown> = {}) {
    const issuedAt = Date.now();
    return [
        'agenthub-rpc',
        2,
        {
            version: 2,
            kind: 'response',
            scope,
            method,
            requestId: rpcRequestId,
            issuedAt,
            expiresAt: issuedAt + 30_000,
            payload,
            ...overrides,
        },
    ];
}

describe('apiSocket session RPC', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        sessionControlStore.getState().clear();
        sessionControlStore
            .getState()
            .apply({ sessionId: 'session-1', activeDeviceId: 'device-test', activeDeviceAt: 1, controlEpoch: 1 });
        (apiSocket as any).socket = null;
        (apiSocket as any).config = null;
        (apiSocket as any).encryption = null;
    });

    it('binds the current controller identity and epoch inside encrypted control requests', async () => {
        const encryptRaw = vi.fn(async () => 'encrypted');
        const emitWithAck = vi.fn(async () => ({ ok: true, result: 'response' }));
        (apiSocket as any).socket = { timeout: () => ({ emitWithAck }) };
        (apiSocket as any).encryption = {
            getSessionEncryption: () => ({
                encryptRaw,
                decryptRaw: async () => secureResponse('session-1', 'abort', null),
            }),
        };
        await apiSocket.sessionRPC('session-1', 'abort', {});
        expect((encryptRaw.mock.calls[0] as unknown as [any])[0][2].control).toEqual({
            epoch: 1,
            deviceId: 'device-test',
        });
    });

    it('refreshes unknown control before sending and rejects observers without executing', async () => {
        sessionControlStore.getState().clear();
        const encryptRaw = vi.fn();
        const emitWithAck = vi.fn(async () => ({
            result: 'state',
            sessionId: 'session-1',
            activeDeviceId: 'other',
            activeDeviceAt: 2,
            controlEpoch: 2,
        }));
        (apiSocket as any).socket = { timeout: () => ({ emitWithAck }) };
        (apiSocket as any).encryption = { getSessionEncryption: () => ({ encryptRaw }) };
        await expect(apiSocket.sessionRPC('session-1', 'abort', {})).rejects.toMatchObject({
            remoteCode: 'CONTROL_DENIED',
        });
        expect(encryptRaw).not.toHaveBeenCalled();
        expect(emitWithAck).toHaveBeenCalledWith('session-control-get', { sessionId: 'session-1' });
    });

    it('refreshes authoritative state on authenticated CONTROL_DENIED without replaying the effect', async () => {
        const emitWithAck = vi.fn(async (event: string) =>
            event === 'session-control-get'
                ? {
                      result: 'state',
                      sessionId: 'session-1',
                      activeDeviceId: 'other',
                      activeDeviceAt: 2,
                      controlEpoch: 2,
                  }
                : { ok: true, result: 'response' },
        );
        (apiSocket as any).socket = { timeout: () => ({ emitWithAck }) };
        (apiSocket as any).encryption = {
            getSessionEncryption: () => ({
                encryptRaw: async () => 'encrypted',
                decryptRaw: async () =>
                    secureResponse('session-1', 'abort', {
                        __rpcError: { code: 'CONTROL_DENIED', message: 'Controller changed' },
                    }),
            }),
        };
        await expect(apiSocket.sessionRPC('session-1', 'abort', {})).rejects.toMatchObject({
            remoteCode: 'CONTROL_DENIED',
        });
        expect(emitWithAck.mock.calls.filter(([event]) => event === 'rpc-call')).toHaveLength(1);
        expect(sessionControlStore.getState().get('session-1').mode).toBe('observer');
    });

    it('preserves server errors for session RPC failures', async () => {
        const encryptRaw = vi.fn(async (params: unknown) => `encrypted:${JSON.stringify(params)}`);
        const decryptRaw = vi.fn(async () => ({ success: true }));

        const emitWithAck = vi.fn(async () => ({
            ok: false,
            error: 'RPC method not available',
        }));
        const timeout = vi.fn(() => ({ emitWithAck }));
        (apiSocket as any).socket = { timeout };
        (apiSocket as any).encryption = {
            getSessionEncryption: vi.fn(() => ({
                encryptRaw,
                decryptRaw,
            })),
        };

        await expect(
            apiSocket.sessionRPC('session-1', 'getDirectoryTree', { path: '/repo', maxDepth: 3 }),
        ).rejects.toMatchObject({
            name: 'RpcError',
            code: 'REMOTE_ERROR',
            message: 'RPC method not available',
        });
        expect(timeout).toHaveBeenCalledWith(15_000);
    });

    it('encrypts routing and freshness metadata together with the request payload', async () => {
        let encryptedValue: unknown;
        const encryptRaw = vi.fn(async (value: unknown) => {
            encryptedValue = value;
            return 'encrypted-params';
        });
        const emitWithAck = vi.fn(async () => ({ ok: true, result: 'encrypted-result' }));
        const timeout = vi.fn(() => ({ emitWithAck }));
        (apiSocket as any).socket = { timeout };
        (apiSocket as any).encryption = {
            getSessionEncryption: vi.fn(() => ({
                encryptRaw,
                decryptRaw: vi.fn(async () =>
                    secureResponse('session-1', 'readFile', {
                        success: true,
                        content: 'YQ==',
                    }),
                ),
            })),
        };

        await apiSocket.sessionRPC('session-1', 'readFile', { path: '/repo/a' });

        expect(encryptedValue).toEqual(expect.arrayContaining(['agenthub-rpc', 2]));
        const envelope = (encryptedValue as any)[2];
        expect(envelope).toMatchObject({
            version: 2,
            kind: 'request',
            scope: 'session-1',
            method: 'readFile',
            requestId: rpcRequestId,
            payload: { path: '/repo/a' },
        });
        expect(envelope.expiresAt - envelope.issuedAt).toBe(90_000);
        expect(emitWithAck).toHaveBeenCalledWith('rpc-call', {
            method: 'session-1:rpc-v2:readFile',
            params: 'encrypted-params',
        });
    });

    it('rejects a decrypted response bound to another request or method', async () => {
        const emitWithAck = vi.fn(async () => ({ ok: true, result: 'encrypted-result' }));
        const timeout = vi.fn(() => ({ emitWithAck }));
        (apiSocket as any).socket = { timeout };
        (apiSocket as any).encryption = {
            getMachineEncryption: vi.fn(() => ({
                encryptRaw: vi.fn(async () => 'encrypted-params'),
                decryptRaw: vi.fn(async () =>
                    secureResponse(
                        'machine-1',
                        'deleteFile',
                        { success: true },
                        {
                            requestId: '00000000-0000-4000-8000-000000000999',
                        },
                    ),
                ),
            })),
        };

        await expect(apiSocket.machineRPC('machine-1', 'readFile', { path: '/repo/a' })).rejects.toEqual(
            expect.objectContaining({
                code: 'INVALID_RESPONSE',
                message: 'Invalid authenticated RPC response: readFile',
            }),
        );
    });

    it('does not emit an RPC call when the caller signal is already aborted', async () => {
        const emitWithAck = vi.fn();
        const timeout = vi.fn(() => ({ emitWithAck }));
        const controller = new AbortController();
        controller.abort();
        (apiSocket as any).socket = { timeout };
        (apiSocket as any).encryption = {
            getSessionEncryption: vi.fn(() => ({
                encryptRaw: vi.fn(async () => 'encrypted-params'),
                decryptRaw: vi.fn(async () => ({})),
            })),
        };

        await expect(
            apiSocket.sessionRPC(
                'session-1',
                'readFile',
                { path: '/repo/a' },
                {
                    signal: controller.signal,
                },
            ),
        ).rejects.toEqual(expect.objectContaining({ code: 'ABORTED' }));
        expect(emitWithAck).not.toHaveBeenCalled();
    });

    it('rejects an in-flight RPC call when the caller aborts', async () => {
        const emitWithAck = vi.fn(() => new Promise(() => {}));
        const timeout = vi.fn(() => ({ emitWithAck }));
        const controller = new AbortController();
        (apiSocket as any).socket = { timeout };
        (apiSocket as any).encryption = {
            getMachineEncryption: vi.fn(() => ({
                encryptRaw: vi.fn(async () => 'encrypted-params'),
                decryptRaw: vi.fn(async () => ({})),
            })),
        };

        const pending = apiSocket.machineRPC(
            'machine-1',
            'readFile',
            { path: '/repo/a' },
            {
                signal: controller.signal,
            },
        );
        controller.abort();

        await expect(pending).rejects.toEqual(expect.objectContaining({ code: 'ABORTED' }));
    });

    it('reports an unknown result when a side-effecting RPC is aborted after transmission', async () => {
        const emitWithAck = vi.fn(() => new Promise(() => {}));
        const timeout = vi.fn(() => ({ emitWithAck }));
        const controller = new AbortController();
        (apiSocket as any).socket = { timeout };
        (apiSocket as any).encryption = {
            getMachineEncryption: vi.fn(() => ({
                encryptRaw: vi.fn(async () => 'encrypted-params'),
                decryptRaw: vi.fn(),
            })),
        };

        const pending = apiSocket.machineRPC(
            'machine-1',
            'writeFile',
            {
                path: '/repo/a',
                content: 'YQ==',
            },
            { signal: controller.signal },
        );
        await vi.waitFor(() => expect(emitWithAck).toHaveBeenCalledOnce());
        controller.abort();

        await expect(pending).rejects.toEqual(expect.objectContaining({ code: 'RESULT_UNKNOWN' }));
    });

    it('reports an unknown result when a side-effecting RPC times out after transmission', async () => {
        const emitWithAck = vi.fn(async () => {
            throw new Error('operation timed out');
        });
        const timeout = vi.fn(() => ({ emitWithAck }));
        (apiSocket as any).socket = { timeout };
        (apiSocket as any).encryption = {
            getSessionEncryption: vi.fn(() => ({
                encryptRaw: vi.fn(async () => 'encrypted-params'),
                decryptRaw: vi.fn(),
            })),
        };

        await expect(apiSocket.sessionRPC('session-1', 'deleteFile', { path: '/repo/a' })).rejects.toEqual(
            expect.objectContaining({ code: 'RESULT_UNKNOWN' }),
        );
    });

    it('keeps a read-only timeout distinguishable from an unknown side-effect result', async () => {
        const emitWithAck = vi.fn(async () => {
            throw new Error('operation timed out');
        });
        const timeout = vi.fn(() => ({ emitWithAck }));
        (apiSocket as any).socket = { timeout };
        (apiSocket as any).encryption = {
            getSessionEncryption: vi.fn(() => ({
                encryptRaw: vi.fn(async () => 'encrypted-params'),
                decryptRaw: vi.fn(),
            })),
        };

        await expect(apiSocket.sessionRPC('session-1', 'readFile', { path: '/repo/a' })).rejects.toEqual(
            expect.objectContaining({ code: 'TIMEOUT' }),
        );
    });

    it('maps the daemon unknown-result tombstone to RESULT_UNKNOWN', async () => {
        const emitWithAck = vi.fn(async () => ({ ok: true, result: 'agenthub-rpc:result-unknown' }));
        const timeout = vi.fn(() => ({ emitWithAck }));
        (apiSocket as any).socket = { timeout };
        (apiSocket as any).encryption = {
            getMachineEncryption: vi.fn(() => ({
                encryptRaw: vi.fn(async () => 'encrypted-params'),
                decryptRaw: vi.fn(),
            })),
        };

        await expect(
            apiSocket.machineRPC('machine-1', 'writeFile', {
                path: '/repo/a',
                content: 'YQ==',
            }),
        ).rejects.toEqual(expect.objectContaining({ code: 'RESULT_UNKNOWN' }));
    });

    it('does not report RESULT_UNKNOWN when encryption fails before transmission', async () => {
        const emitWithAck = vi.fn();
        const timeout = vi.fn(() => ({ emitWithAck }));
        (apiSocket as any).socket = { timeout };
        (apiSocket as any).encryption = {
            getMachineEncryption: vi.fn(() => ({
                encryptRaw: vi.fn(async () => {
                    throw new Error('encryption failed');
                }),
                decryptRaw: vi.fn(),
            })),
        };

        await expect(
            apiSocket.machineRPC('machine-1', 'writeFile', {
                path: '/repo/a',
                content: 'YQ==',
            }),
        ).rejects.toEqual(expect.objectContaining({ code: 'TRANSPORT_ERROR' }));
        expect(emitWithAck).not.toHaveBeenCalled();
    });

    it('rejects unknown extension methods before encryption or transmission', async () => {
        const encryptRaw = vi.fn();
        const emitWithAck = vi.fn();
        const timeout = vi.fn(() => ({ emitWithAck }));
        (apiSocket as any).socket = { timeout };
        (apiSocket as any).encryption = {
            getMachineEncryption: vi.fn(() => ({ encryptRaw, decryptRaw: vi.fn() })),
        };

        await expect(apiSocket.machineRPC('machine-1', 'extension-method', {})).rejects.toEqual(
            expect.objectContaining({ code: 'INVALID_REQUEST' }),
        );
        expect(encryptRaw).not.toHaveBeenCalled();
        expect(emitWithAck).not.toHaveBeenCalled();
    });

    it('does not emit when cancellation happens while encrypting parameters', async () => {
        let finishEncryption!: (value: string) => void;
        const encryptRaw = vi.fn(
            () =>
                new Promise<string>((resolve) => {
                    finishEncryption = resolve;
                }),
        );
        const emitWithAck = vi.fn(async () => ({ ok: true, result: 'encrypted-result' }));
        const timeout = vi.fn(() => ({ emitWithAck }));
        const controller = new AbortController();
        (apiSocket as any).socket = { timeout };
        (apiSocket as any).encryption = {
            getMachineEncryption: vi.fn(() => ({
                encryptRaw,
                decryptRaw: vi.fn(async () => ({ success: true })),
            })),
        };

        const pending = apiSocket.machineRPC(
            'machine-1',
            'readFile',
            { path: '/repo/a' },
            {
                signal: controller.signal,
            },
        );
        controller.abort();
        finishEncryption('encrypted-params');

        await expect(pending).rejects.toEqual(expect.objectContaining({ code: 'ABORTED' }));
        expect(emitWithAck).not.toHaveBeenCalled();
    });

    it('rejects malformed responses for registered RPC methods', async () => {
        const emitWithAck = vi.fn(async () => ({ ok: true, result: 'encrypted-result' }));
        const timeout = vi.fn(() => ({ emitWithAck }));
        (apiSocket as any).socket = { timeout };
        (apiSocket as any).encryption = {
            getMachineEncryption: vi.fn(() => ({
                encryptRaw: vi.fn(async () => 'encrypted-params'),
                decryptRaw: vi.fn(async () => secureResponse('machine-1', 'readFile', { success: 'yes' })),
            })),
        };

        await expect(apiSocket.machineRPC('machine-1', 'readFile', { path: '/repo/a' })).rejects.toEqual(
            expect.objectContaining({ code: 'INVALID_RESPONSE' } satisfies Partial<RpcError>),
        );
    });

    it('preserves encrypted remote protocol error codes', async () => {
        const emitWithAck = vi.fn(async () => ({ ok: true, result: 'encrypted-result' }));
        const timeout = vi.fn(() => ({ emitWithAck }));
        (apiSocket as any).socket = { timeout };
        (apiSocket as any).encryption = {
            getMachineEncryption: vi.fn(() => ({
                encryptRaw: vi.fn(async () => 'encrypted-params'),
                decryptRaw: vi.fn(async () =>
                    secureResponse('machine-1', 'readFile', {
                        __rpcError: { code: 'INVALID_REQUEST', message: 'Invalid RPC request: readFile' },
                    }),
                ),
            })),
        };

        await expect(apiSocket.machineRPC('machine-1', 'readFile', { path: '/repo/a' })).rejects.toEqual(
            expect.objectContaining({
                code: 'REMOTE_ERROR',
                remoteCode: 'INVALID_REQUEST',
                message: 'Invalid RPC request: readFile',
            }),
        );
    });

    it('treats an invalid authenticated response for a side effect as an unknown result', async () => {
        const emitWithAck = vi.fn(async () => ({ ok: true, result: 'encrypted-result' }));
        const timeout = vi.fn(() => ({ emitWithAck }));
        (apiSocket as any).socket = { timeout };
        (apiSocket as any).encryption = {
            getSessionEncryption: vi.fn(() => ({
                encryptRaw: vi.fn(async () => 'encrypted-params'),
                decryptRaw: vi.fn(async () => secureResponse('session-1', 'abort', { ok: true })),
            })),
        };

        await expect(apiSocket.sessionRPC('session-1', 'abort', { reason: 'cancel' })).rejects.toEqual(
            expect.objectContaining({ code: 'RESULT_UNKNOWN' }),
        );
    });

    it('applies the RPC timeout to machine and generic acknowledgements', async () => {
        const emitWithAck = vi.fn(async () => ({ ok: true, result: 'encrypted-result' }));
        const timeout = vi.fn(() => ({ emitWithAck }));
        (apiSocket as any).socket = { timeout };
        (apiSocket as any).encryption = {
            getMachineEncryption: vi.fn(() => ({
                encryptRaw: vi.fn(async () => 'encrypted-params'),
                decryptRaw: vi.fn(async () =>
                    secureResponse('machine-1', 'readFile', {
                        success: true,
                        content: 'YQ==',
                    }),
                ),
            })),
        };

        await expect(apiSocket.machineRPC('machine-1', 'readFile', { path: '/repo/a' })).resolves.toEqual({
            success: true,
            content: 'YQ==',
        });
        await expect(apiSocket.emitWithAck('event', {})).resolves.toEqual({ ok: true, result: 'encrypted-result' });
        expect(timeout).toHaveBeenNthCalledWith(1, 15_000);
        expect(timeout).toHaveBeenNthCalledWith(2, 15_000);
    });

    it('allows a caller to shorten the machine RPC acknowledgement timeout', async () => {
        const emitWithAck = vi.fn(async () => ({ ok: true, result: 'encrypted-result' }));
        const timeout = vi.fn(() => ({ emitWithAck }));
        (apiSocket as any).socket = { timeout };
        (apiSocket as any).encryption = {
            getMachineEncryption: vi.fn(() => ({
                encryptRaw: vi.fn(async () => 'encrypted-params'),
                decryptRaw: vi.fn(async () =>
                    secureResponse('machine-1', 'readFile', {
                        success: true,
                        content: 'YQ==',
                    }),
                ),
            })),
        };

        await expect(
            apiSocket.machineRPC('machine-1', 'readFile', { path: '/repo/a' }, { timeoutMs: 1_500 }),
        ).resolves.toEqual({ success: true, content: 'YQ==' });
        expect(timeout).toHaveBeenCalledWith(1_500);
    });

    it('checks session RPC presence without invoking the RPC method', async () => {
        const emitWithAck = vi.fn(async () => ({ ok: true, available: false }));
        const timeout = vi.fn(() => ({ emitWithAck }));
        (apiSocket as any).socket = { timeout };

        await expect(apiSocket.sessionRPCAvailable('session-1', 'getDirectoryTree')).resolves.toBe(false);

        expect(timeout).toHaveBeenCalledWith(2500);
        expect(emitWithAck).toHaveBeenCalledWith('rpc-presence', {
            method: 'session-1:rpc-v2:getDirectoryTree',
        });
    });

    it('resets all account-scoped socket state and is idempotent', () => {
        const disconnect = vi.fn();
        const messageHandler = vi.fn();
        const chunkHandler = vi.fn();
        const reconnectedListener = vi.fn();
        const statusListener = vi.fn();

        (apiSocket as any).socket = { disconnect };
        (apiSocket as any).config = { endpoint: 'https://account-a.example', token: 'token-a' };
        (apiSocket as any).encryption = { account: 'a' };
        (apiSocket as any).messageHandlers.set('update', messageHandler);
        (apiSocket as any).fileTransferChunkHandlers.set('transfer:attempt', chunkHandler);
        (apiSocket as any).reconnectedListeners.add(reconnectedListener);
        (apiSocket as any).statusListeners.add(statusListener);
        (apiSocket as any).currentStatus = 'connected';

        apiSocket.reset();
        apiSocket.reset();

        expect(disconnect).toHaveBeenCalledTimes(1);
        expect((apiSocket as any).socket).toBeNull();
        expect((apiSocket as any).config).toBeNull();
        expect((apiSocket as any).encryption).toBeNull();
        expect((apiSocket as any).messageHandlers.size).toBe(0);
        expect((apiSocket as any).fileTransferChunkHandlers.size).toBe(0);
        expect((apiSocket as any).reconnectedListeners.size).toBe(0);
        expect((apiSocket as any).statusListeners.size).toBe(0);
        expect((apiSocket as any).currentStatus).toBe('disconnected');
    });

    it('publishes the current AppState to the connected user-scoped socket', () => {
        const emit = vi.fn();
        (apiSocket as any).socket = { emit, connected: true };

        apiSocket.setAppState('background');

        expect(emit).toHaveBeenCalledWith('app-state', { state: 'background' });
    });

    it('reasserts the current AppState after an automatic socket reconnect', () => {
        const emit = vi.fn();
        const handlers = new Map<string, (...args: any[]) => void>();
        const socket = {
            on: vi.fn((event: string, handler: (...args: any[]) => void) => {
                handlers.set(event, handler);
            }),
            onAny: vi.fn(),
            emit,
        };
        vi.mocked(io).mockReturnValue(socket as any);
        (apiSocket as any).config = {
            endpoint: 'https://server.example',
            token: 'token-a',
            appState: 'background',
        };
        (apiSocket as any).appState = 'background';

        (apiSocket as any).connect();
        handlers.get('connect')?.();

        expect(emit).toHaveBeenCalledWith('app-state', { state: 'background' });
    });

    it('rebuilds Socket.IO auth from the latest AppState on every reconnect', async () => {
        const socket = {
            on: vi.fn(),
            onAny: vi.fn(),
            emit: vi.fn(),
        };
        vi.mocked(io).mockReturnValue(socket as any);
        (apiSocket as any).config = {
            endpoint: 'https://server.example',
            token: 'token-a',
            appState: 'active',
        };
        (apiSocket as any).appState = 'active';

        (apiSocket as any).connect();

        const options = vi.mocked(io).mock.calls[0]?.[1] as { auth?: (callback: (payload: any) => void) => void };
        expect(typeof options.auth).toBe('function');

        let firstPayload: any;
        await options.auth?.((payload) => {
            firstPayload = payload;
        });
        expect(firstPayload).toMatchObject({
            token: 'token-a',
            clientType: 'user-scoped',
            appState: 'active',
        });

        (apiSocket as any).appState = 'background';
        let reconnectPayload: any;
        await options.auth?.((payload) => {
            reconnectPayload = payload;
        });
        expect(reconnectPayload).toMatchObject({
            token: 'token-a',
            clientType: 'user-scoped',
            appState: 'background',
        });
    });

    it('does not pass a late authentication result to a replacement account', async () => {
        const socket = { on: vi.fn(), onAny: vi.fn(), emit: vi.fn(), disconnect: vi.fn() };
        vi.mocked(io).mockReturnValue(socket as any);
        let finish!: (value: string) => void;
        (apiSocket as any).config = {
            endpoint: 'https://one.test',
            token: 'old',
            resolveToken: () =>
                new Promise<string>((resolve) => {
                    finish = resolve;
                }),
        };
        apiSocket.connect();
        const options = vi.mocked(io).mock.calls[0][1] as any;
        const send = vi.fn();
        const pending = options.auth(send);
        apiSocket.reset();
        (apiSocket as any).config = { endpoint: 'https://two.test', token: 'second' };
        finish('late');
        await pending;
        expect((apiSocket as any).config.token).toBe('second');
        expect(send).not.toHaveBeenCalled();
    });

    it('renews the access token before every Socket.IO authentication attempt', async () => {
        const socket = {
            on: vi.fn(),
            onAny: vi.fn(),
            emit: vi.fn(),
        };
        const resolveToken = vi.fn().mockResolvedValueOnce('token-b').mockResolvedValueOnce('token-c');
        vi.mocked(io).mockReturnValue(socket as any);
        (apiSocket as any).config = {
            endpoint: 'https://server.example',
            token: 'token-a',
            resolveToken,
            appState: 'active',
        };

        (apiSocket as any).connect();

        const options = vi.mocked(io).mock.calls[0]?.[1] as {
            auth?: (callback: (payload: any) => void) => Promise<void>;
        };
        const payloads: any[] = [];
        await options.auth?.((payload) => payloads.push(payload));
        await options.auth?.((payload) => payloads.push(payload));

        expect(resolveToken).toHaveBeenCalledTimes(2);
        expect(payloads.map((payload) => payload.token)).toEqual(['token-b', 'token-c']);
        expect((apiSocket as any).config.token).toBe('token-c');
    });
});

it('never buffers spawn on a disconnected socket or across a connection replacement', async () => {
    const emitWithAck = vi.fn();
    const socket = { connected: false, timeout: () => ({ emitWithAck }) };
    (apiSocket as any).socket = socket;
    (apiSocket as any).encryption = {
        getMachineEncryption: () => ({
            encryptRaw: async () => {
                (apiSocket as any).socket = { ...socket };
                return 'payload';
            },
        }),
    };
    const spawn = () => apiSocket.machineRPC('m', 'spawn-agenthub-session', { directory: '/repo' });
    await expect(spawn()).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    socket.connected = true;
    await expect(spawn()).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    expect(emitWithAck).not.toHaveBeenCalled();
});

it('checks for a single launcher and never replays a spawn after a lost acknowledgement', async () => {
    const emitWithAck = vi
        .fn()
        .mockResolvedValueOnce({ ok: true, available: false })
        .mockResolvedValueOnce({ ok: true, available: true })
        .mockRejectedValueOnce(new Error('timeout'));
    const timeout = vi.fn(() => ({ emitWithAck }));
    (apiSocket as any).socket = { connected: true, timeout };
    (apiSocket as any).encryption = { getMachineEncryption: () => ({ encryptRaw: async () => 'payload' }) };
    const spawn = () => apiSocket.machineRPC('m', 'spawn-agenthub-session', { directory: '/repo' });
    await expect(spawn()).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    await expect(spawn()).rejects.toMatchObject({ code: 'RESULT_UNKNOWN' });
    expect(emitWithAck.mock.calls.map(([event]) => event)).toEqual(['rpc-presence', 'rpc-presence', 'rpc-call']);
    expect(timeout).toHaveBeenLastCalledWith(120_000);
});

it('accepts a verified spawn response for the original request', async () => {
    const method = 'spawn-agenthub-session';
    const payload = { type: 'success', sessionId: 's1' };
    const emitWithAck = vi
        .fn()
        .mockResolvedValueOnce({ ok: true, available: true })
        .mockResolvedValueOnce({ ok: true, result: 'ciphertext' });
    (apiSocket as any).socket = { connected: true, timeout: () => ({ emitWithAck }) };
    (apiSocket as any).encryption = {
        getMachineEncryption: () => ({
            encryptRaw: async () => 'payload',
            decryptRaw: async () => secureResponse('m', method, payload),
        }),
    };
    await expect(apiSocket.machineRPC('m', method, { directory: '/repo' })).resolves.toEqual(payload);
});

it('gives resume the same launch budget without retrying an uncertain result', async () => {
    const emitWithAck = vi.fn().mockRejectedValue(new Error('timeout'));
    const timeout = vi.fn(() => ({ emitWithAck }));
    (apiSocket as any).socket = { connected: true, timeout };
    (apiSocket as any).encryption = { getMachineEncryption: () => ({ encryptRaw: async () => 'payload' }) };
    await expect(apiSocket.machineRPC('m', 'resume-agenthub-session', { sessionId: 's' })).rejects.toMatchObject({
        code: 'RESULT_UNKNOWN',
    });
    expect(timeout).toHaveBeenCalledWith(120_000);
    expect(emitWithAck).toHaveBeenCalledOnce();
});

it('checks for a single desktop claim handler and never retries a lost acknowledgement', async () => {
    const emitWithAck = vi
        .fn()
        .mockResolvedValueOnce({ ok: true, available: false })
        .mockResolvedValueOnce({ ok: true, available: true })
        .mockRejectedValueOnce(new Error('timeout'));
    const timeout = vi.fn(() => ({ emitWithAck }));
    (apiSocket as any).socket = { connected: true, timeout };
    (apiSocket as any).encryption = { getMachineEncryption: () => ({ encryptRaw: async () => 'payload' }) };
    const claim = () =>
        apiSocket.machineRPC('m', 'desktop-session-claim', {
            provider: 'claude',
            cwd: '/repo',
            id: 'abc',
            revision: 'rev',
        });
    await expect(claim()).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    await expect(claim()).rejects.toMatchObject({ code: 'RESULT_UNKNOWN' });
    expect(emitWithAck.mock.calls.map(([event]) => event)).toEqual(['rpc-presence', 'rpc-presence', 'rpc-call']);
    expect(timeout).toHaveBeenLastCalledWith(120_000);
});
