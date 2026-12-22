import replay from '../../../agenthub-wire/fixtures/replay.json';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiSessionClient } from './apiSession';
import { TerminalOutboxJournal } from './terminalOutboxJournal';
import { decodeBase64, decrypt, encodeBase64, encrypt } from './encryption';
import type { Update } from './types';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const journalRoot = vi.hoisted(() => require('node:fs').mkdtempSync(
    require('node:path').join(require('node:os').tmpdir(),'agenthub-api-session-')
) as string);
afterAll(() => rmSync(journalRoot,{recursive:true,force:true}));

const {
    mockIo,
    mockAxiosGet,
    mockAxiosPost,
    mockBackoff,
    mockDelay
} = vi.hoisted(() => ({
    mockIo: vi.fn(),
    mockAxiosGet: vi.fn(),
    mockAxiosPost: vi.fn(),
    mockBackoff: vi.fn(async <T>(callback: () => Promise<T>) => {
        let lastError: unknown;
        for (let i = 0; i < 20; i += 1) {
            try {
                return await callback();
            } catch (error) {
                lastError = error;
            }
        }
        throw lastError;
    }),
    mockDelay: vi.fn(async (_milliseconds?: number) => undefined)
}));

vi.mock('socket.io-client', () => ({
    io: mockIo
}));

vi.mock('axios', () => ({
    default: {
        get: mockAxiosGet,
        post: mockAxiosPost
    }
}));

vi.mock('@/configuration', () => ({
    configuration: {
        serverUrl: 'https://server.test',
        agentHubHomeDir: journalRoot
    }
}));

vi.mock('@/ui/logger', () => ({
    logger: {
        debug: vi.fn(),
        debugLargeJson: vi.fn()
    }
}));

vi.mock('@/api/rpc/RpcHandlerManager', () => ({
    RpcHandlerManager: class {
        constructor(readonly config: { authorizeEnvelope?: (value: unknown) => boolean | Promise<boolean> }) {}
        onSocketConnect = vi.fn();
        onSocketDisconnect = vi.fn();
        handleRequest = vi.fn(async () => '');
    }
}));

vi.mock('@/modules/common/registerCommonHandlers', () => ({
    registerCommonHandlers: vi.fn()
}));

vi.mock('@/utils/time', () => ({
    backoff: mockBackoff,
    delay: mockDelay
}));

type SocketHandler = (...args: any[]) => void;
type SocketHandlers = Record<string, SocketHandler[]>;

function makeSession() {
    return {
        id: 'test-session-id',
        seq: 0,
        metadata: {
            path: '/tmp',
            host: 'localhost',
            homeDir: '/home/user',
            agentHubHomeDir: '/home/user/.agenthub',
            agentHubLibDir: '/home/user/.agenthub/lib',
            agentHubToolsDir: '/home/user/.agenthub/tools'
        },
        metadataVersion: 0,
        agentState: null,
        agentStateVersion: 0,
        encryptionKey: new Uint8Array(32),
        encryptionVariant: 'legacy' as const
    };
}

function encryptContent(session: ReturnType<typeof makeSession>, content: unknown): string {
    return encodeBase64(encrypt(session.encryptionKey, session.encryptionVariant, content));
}

function createNewMessageUpdate(seq: number, encryptedContent: string): Update {
    return {
        id: `upd-${seq}`,
        seq,
        createdAt: Date.now(),
        body: {
            t: 'new-message',
            sid: 'test-session-id',
            message: {
                id: `msg-${seq}`,
                seq,
                localId: null,
                content: {
                    t: 'encrypted',
                    c: encryptedContent
                },
                createdAt: Date.now(),
                updatedAt: Date.now(),
            }
        }
    };
}

async function waitForCheck(check: () => void, timeoutMs = 2000) {
    const startedAt = Date.now();
    let lastError: unknown;
    while (Date.now() - startedAt < timeoutMs) {
        try {
            check();
            return;
        } catch (error) {
            lastError = error;
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
    }
    throw lastError;
}

describe('ApiSessionClient v3 messages API migration', () => {
    let socketHandlers: SocketHandlers;
    let mockSocket: any;
    let session: ReturnType<typeof makeSession>;

    const emitSocketEvent = (event: string, ...args: any[]) => {
        const handlers = socketHandlers[event] || [];
        handlers.forEach((handler) => handler(...args));
    };

    beforeEach(() => {
        vi.clearAllMocks();
        mockBackoff.mockReset();
        mockDelay.mockReset();
        mockAxiosGet.mockReset();
        mockAxiosPost.mockReset();
        rmSync(journalRoot, { recursive: true, force: true });
        socketHandlers = {};
        session = makeSession();
        mockSocket = {
            io: {on: vi.fn(), off: vi.fn()},
            connected: true,
            timeout: vi.fn(function (this: unknown) { return this; }),
            connect: vi.fn(),
            on: vi.fn((event: string, handler: SocketHandler) => {
                if (!socketHandlers[event]) {
                    socketHandlers[event] = [];
                }
                socketHandlers[event].push(handler);
            }),
            off: vi.fn(),
            emit: vi.fn(),
            emitWithAck: vi.fn(async () => ({ result: 'error' })),
            volatile: {
                emit: vi.fn()
            },
            close: vi.fn()
        };

        mockIo.mockReturnValue(mockSocket);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('rotates HTTP and socket credentials together and stops checking on close',async()=>{
        vi.useFakeTimers();
        mockSocket.auth={token:'original',sessionId:session.id};
        mockSocket.disconnect=vi.fn();
        const resolve=vi.fn(async()=> 'renewed');
        const client=new ApiSessionClient('original',session,resolve);
        await vi.advanceTimersByTimeAsync(60000);
        expect(mockSocket.auth).toEqual({token:'renewed',sessionId:session.id});
        expect((client as any).authHeaders().Authorization).toBe('Bearer renewed');
        expect(mockSocket.disconnect).toHaveBeenCalledOnce();
        await client.close();
        await vi.advanceTimersByTimeAsync(120000);
        expect(resolve).toHaveBeenCalledOnce();
    });

    it('coalesces unchanged heartbeats while delivering mode and thinking transitions immediately', () => {
        const client = new ApiSessionClient('token', session);
        const time = vi.spyOn(Date, 'now').mockReturnValue(1000);
        try {
            client.keepAlive(false, 'remote');
            client.keepAlive(false, 'remote');
            client.keepAlive(true, 'remote');
            client.keepAlive(true, 'local');
            expect(mockSocket.volatile.emit).toHaveBeenCalledTimes(3);
            time.mockReturnValue(11000);
            client.keepAlive(true, 'local');
            expect(mockSocket.volatile.emit).toHaveBeenCalledTimes(4);
        } finally {
            time.mockRestore();
        }
    });

    it('reads session-relative image capabilities without sending an account token', async () => {
        const client = new ApiSessionClient('secret', session);
        mockAxiosPost.mockResolvedValueOnce({ data: { downloadUrl: '/v1/attachment?token=cap', authorization: 'capability' } });
        mockAxiosGet.mockResolvedValueOnce({ data: new Uint8Array([1, 2]) });
        await (client as any).downloadIncomingAttachment('photo');
        expect(mockAxiosGet).toHaveBeenCalledWith('https://server.test/v1/attachment?token=cap',
            expect.objectContaining({ headers: undefined, maxRedirects: 0 }));
    });

    it('injects control authorization and invalidates it on socket disconnect', async () => {
        mockSocket.emitWithAck.mockImplementation(async (event: string) => event === 'session-control-get'
            ? { result: 'state', sessionId: session.id, activeDeviceId: 'device-a', activeDeviceAt: 1, controlEpoch: 1 }
            : { result: 'error' });
        const client = new ApiSessionClient('fake-token', session);
        const authorize = (client.rpcHandlerManager as any).config.authorizeEnvelope;
        expect(await authorize({ method: 'exec', control: { epoch: 1, deviceId: 'device-a' } })).toBe(false);
        emitSocketEvent('connect');
        expect(await authorize({ method: 'exec', control: { epoch: 1, deviceId: 'device-a' } })).toBe(true);
        emitSocketEvent('ephemeral', { type: 'session-control', sessionId: session.id, activeDeviceId: 'device-b', activeDeviceAt: 2, controlEpoch: 2 });
        expect(await authorize({ method: 'exec', control: { epoch: 1, deviceId: 'device-a' } })).toBe(false);
        emitSocketEvent('disconnect', 'transport close');
        expect(await authorize({ method: 'exec', control: { epoch: 2, deviceId: 'device-b' } })).toBe(false);
        expect(await authorize({ method: 'readFile' })).toBe(true);
        await client.close();
    });

    it('registers core socket handlers and connects', () => {
        new ApiSessionClient('fake-token', session);

        expect(mockSocket.on).toHaveBeenCalledWith('connect', expect.any(Function));
        expect(mockSocket.on).toHaveBeenCalledWith('disconnect', expect.any(Function));
        expect(mockSocket.on).toHaveBeenCalledWith('update', expect.any(Function));
        expect(mockSocket.connect).toHaveBeenCalledTimes(1);
    });

    it('never rebases a resume onto a concurrent archive or delivers before confirmation', async () => {
        const client = new ApiSessionClient('token', { ...session, runnerEpoch: 4 });
        const archived = vi.fn();
        client.on('archived', archived);
        client.suppressNextArchiveSignal();
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);
        emitSocketEvent('update', createNewMessageUpdate(1, encryptContent(session, { role:'user', content:{type:'text',text:'stale'} })));
        mockSocket.emitWithAck.mockResolvedValue({result:'version-mismatch',version:1,
            metadata:encryptContent(session,{...session.metadata,lifecycleState:'archived'})});
        await client.updateMetadata(meta => ({...meta, lifecycleState:'running'}));
        expect(mockSocket.emitWithAck).toHaveBeenCalledOnce();
        expect(archived).toHaveBeenCalledOnce();
        expect(onUserMessage).not.toHaveBeenCalled();
        expect(mockAxiosGet).not.toHaveBeenCalled();
        await client.close();
    });

    it('uses the App outbox row key for two identical prompts without an embedded key', async () => {
        const client = new ApiSessionClient('token',{...session,runnerEpoch:4});
        const delivered: string[] = [];
        client.onUserMessage(m => delivered.push(m.localKey!));
        const c = encryptContent(session, {role:'user',content:{type:'text',text:'continue'}});
        mockAxiosGet.mockResolvedValueOnce({data:{hasMore:false,messages:['a','b','a'].map((localId,i)=>({
            seq:i+1,localId,content:{t:'encrypted',c},
        }))}});
        await (client as any).fetchMessages();
        expect(delivered).toEqual(['a','b']);
        await client.close();
    });

    it('reconciles an accepted approval after ACK loss without executing the reducer twice', async () => {
        const client = new ApiSessionClient('token',{...session,runnerEpoch:3});
        const update = vi.fn(state=>({...state,controlledByUser:true}));
        mockSocket.emitWithAck.mockRejectedValueOnce(new Error('timeout')).mockImplementationOnce(async (_event:string, data:any)=>({
            result:'version-mismatch',version:data.expectedVersion+1,agentState:data.agentState,
        }));
        await client.updateAgentState(update);
        expect(mockSocket.emitWithAck).toHaveBeenCalledTimes(2);
        expect(mockSocket.emitWithAck.mock.calls[0][1]).toEqual(mockSocket.emitWithAck.mock.calls[1][1]);
        expect(update).toHaveBeenCalledOnce();
        expect((client as any).agentState.controlledByUser).toBe(true);
        await client.close();
    });

    it('coalesces slow native drafts and flushes the newest snapshot behind approvals', async () => {
        const client = new ApiSessionClient('token',session);
        let unblock!: () => void;
        const blocked = new Promise<void>(resolve => { unblock = resolve; });
        const writes: any[] = [];
        mockSocket.emitWithAck.mockImplementation(async (_event: string, data: any) => {
            writes.push(decrypt(session.encryptionKey,'legacy',decodeBase64(data.agentState)));
            if (writes.length === 1) await blocked;
            return {result:'success',version:data.expectedVersion+1,agentState:data.agentState};
        });
        const state = {generation:'run',provider:'codex',phase:'running',tasks:[],capabilities:[]} as const;
        for (let i=0;i<100;i++) client.updateNativeState({...state,tasks:[],capabilities:[],draft:String(i)});
        client.updateAgentState(s=>({...s,controlledByUser:true}));
        client.updateNativeState({...state,phase:'offline',tasks:[],capabilities:[]});
        await waitForCheck(()=>expect(writes.length).toBe(1));
        unblock();
        await waitForCheck(()=>expect(writes.at(-1)?.native?.phase).toBe('offline'));
        expect(writes).toHaveLength(3);
        expect(writes[1].controlledByUser).toBe(true);
        await client.close();
    });

    it('marks only the explicit resume write and honors a subsequent archive', async () => {
        mockAxiosGet.mockResolvedValueOnce({data:{messages:[],hasMore:false}});
        const client = new ApiSessionClient('fake-token', session);
        const archived = vi.fn();
        client.on('archived', archived);
        mockSocket.emitWithAck.mockImplementation(async (_event: string, data: any) => ({
            result: 'success', version: data.expectedVersion + 1, metadata: data.metadata,
        }));
        client.suppressNextArchiveSignal();
        client.updateMetadata(meta => ({ ...meta, lifecycleState: 'running' }));
        client.updateMetadata(meta => ({ ...meta, path: '/updated' }));
        const writes = () => mockSocket.emitWithAck.mock.calls.filter(([name]: string[]) => name === 'update-metadata');
        await waitForCheck(() => expect(writes()).toHaveLength(2));
        expect(writes()[0][1].resume).toBe(true);
        expect(writes()[1][1].resume).toBeUndefined();
        emitSocketEvent('update', { body: { t: 'update-session', sid: session.id,
            metadata: { version: 3, value: encryptContent(session, { ...session.metadata, lifecycleState: 'archived' }) } } });
        expect(archived).toHaveBeenCalledOnce();
        await client.close();
    });

    it('reuses the same fenced resume after a lost ack and stops if it already committed', async () => {
        const client = new ApiSessionClient('token', session);
        const update = vi.fn((meta: typeof session.metadata) => ({ ...meta, lifecycleState: 'running' as const }));
        mockSocket.emitWithAck.mockRejectedValueOnce(new Error('dropped ack'))
            .mockImplementationOnce(async (_: string, data: any) => ({
                result: 'version-mismatch', version: 1, metadata: data.metadata,
            }));
        client.suppressNextArchiveSignal();
        client.updateMetadata(update);
        await waitForCheck(() => expect((client as any).metadataVersion).toBe(1), 500);
        expect(update).toHaveBeenCalledOnce();
        expect(mockSocket.emitWithAck).toHaveBeenCalledTimes(2);
        expect(mockSocket.emitWithAck.mock.calls[0]).toEqual(mockSocket.emitWithAck.mock.calls[1]);
        await client.close();
    });

    it('does not reapply a timed out resume over a later archive', async () => {
        const client = new ApiSessionClient('token', session);
        const archived = vi.fn();
        client.on('archived', archived);
        mockSocket.emitWithAck.mockRejectedValueOnce(new Error('dropped ack')).mockResolvedValueOnce({
            result: 'version-mismatch', version: 2,
            metadata: encryptContent(session, { ...session.metadata, lifecycleState: 'archived' }),
        });
        client.suppressNextArchiveSignal();
        client.updateMetadata(meta => ({ ...meta, lifecycleState: 'running' }));
        await waitForCheck(() => expect(archived).toHaveBeenCalledOnce(), 500);
        expect(mockSocket.emitWithAck).toHaveBeenCalledTimes(2);
        await client.close();
    });

    it('does not roll back metadata when a newer socket update beats its ack', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockSocket.emitWithAck.mockImplementation(async (_event: string, data: any) => {
            emitSocketEvent('update', { body: { t: 'update-session', sid: session.id,
                metadata: { version: 3, value: encryptContent(session, { ...session.metadata, path: '/newer' }) } } });
            return { result: 'success', version: 1, metadata: data.metadata };
        });
        client.updateMetadata(meta => ({ ...meta, path: '/older' }));
        await waitForCheck(() => expect(mockSocket.emitWithAck).toHaveBeenCalledOnce());
        expect(client.getMetadata()?.path).toBe('/newer');
        await client.close();
    });

    it('ignores the previous socket acknowledgement during session-end replay', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const pending = client.sendSessionDeath();
        const old = mockSocket.emit.mock.calls.find((args: any[]) => args[0] === 'session-end')[2];
        emitSocketEvent('disconnect', 'transport close');
        await pending;
        emitSocketEvent('connect');
        old({ result: 'success' });
        const journal = new TerminalOutboxJournal(join(journalRoot,'terminal-outbox','test-session-id.json'));
        expect(journal.pendingSessionEnd()).not.toBeNull();
        const current = mockSocket.emit.mock.calls.filter((args: any[]) => args[0] === 'session-end').at(-1)[2];
        current({ result: 'success' });
        await client.close();
    });

    it('preserves newer agent permission state across an older acknowledgement', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockSocket.emitWithAck.mockImplementation(async (_event: string, data: any) => {
            emitSocketEvent('update', { body: { t: 'update-session', sid: session.id,
                agentState: { version: 3, value: encryptContent(session, { requests: { newer: {} } }) } } });
            return { result: 'success', version: 1, agentState: data.agentState };
        });
        client.updateAgentState(() => ({}));
        await waitForCheck(() => expect(mockSocket.emitWithAck).toHaveBeenCalledOnce());
        expect((client as any).agentStateVersion).toBe(3);
        expect((client as any).agentState.requests).toHaveProperty('newer');
        await client.close();
    });

    it('releases metadata updates when the server acknowledgement times out', async () => {
        const outcomes: string[] = [];
        let ackCalls = 0;
        mockBackoff.mockImplementation(async (callback) => {
            try {
                await callback();
                outcomes.push('resolved');
            } catch {
                outcomes.push('rejected');
            }
        });
        mockSocket.timeout = vi.fn(() => ({
            emitWithAck: vi.fn(async () => {
                ackCalls += 1;
                if (ackCalls === 1) {
                    throw new Error('operation has timed out');
                }
                return { result: 'error' };
            }),
        }));

        const client = new ApiSessionClient('fake-token', session);
        client.updateMetadata((metadata) => ({ ...metadata, path: '/first' }));
        await waitForCheck(() => expect(outcomes).toEqual(['resolved']));

        client.updateMetadata((metadata) => ({ ...metadata, path: '/second' }));
        await waitForCheck(() => expect(ackCalls).toBe(2));

        expect(mockSocket.timeout).toHaveBeenCalledWith(30_000);
        expect(outcomes).toEqual(['resolved', 'resolved']);
    });

    it('starts smart reconnect after initial socket connection errors', async () => {
        vi.useFakeTimers();
        mockSocket.connected = false;
        new ApiSessionClient('fake-token', session);

        emitSocketEvent('connect_error', new Error('timeout'));
        await vi.advanceTimersByTimeAsync(1_000);

        expect(mockSocket.connect).toHaveBeenCalledTimes(2);

        await vi.advanceTimersByTimeAsync(3_000);
        expect(mockSocket.connect).toHaveBeenCalledTimes(3);
    });

    it('does not reconnect after an explicit close disconnects the socket', async () => {
        vi.useFakeTimers();
        mockSocket.connected = false;
        const client = new ApiSessionClient('fake-token', session);

        await client.close();
        emitSocketEvent('disconnect', 'io client disconnect');
        await vi.advanceTimersByTimeAsync(4_000);

        expect(mockSocket.connect).toHaveBeenCalledTimes(1);
    });

    const ackBatch = async (_url: string, body: { messages: { localId: string }[] }) => ({
        data: { messages: body.messages.map(({localId}, index) => ({localId, seq: index + 1})) }
    });

    it('preserves replay order over the batch limit and keeps incomplete acknowledgements', async () => {
        const client = new ApiSessionClient('fake-token', session) as any;
        const entries = Array.from({length: 9}, (_, i) => replay.map(data => ({
            localId: i + '-' + data.id, content: encryptContent(session, {role:'session',content:{type:'session',data}})
        }))).flat();
        client.pendingOutbox.push(...entries);
        mockAxiosPost.mockResolvedValueOnce({data:{messages:entries.slice(0,1)}});
        await expect(client.flushOutbox()).rejects.toThrow('Incomplete');
        expect(client.pendingOutbox).toEqual(entries);
        mockAxiosPost.mockImplementationOnce(ackBatch).mockImplementationOnce(ackBatch);
        await client.flushOutbox();
        expect(mockAxiosPost.mock.calls.slice(1).flatMap(call => call[1].messages)).toEqual(entries);
    });

    it('queues codex message to v3 outbox, sends once, and drains outbox', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockImplementationOnce(ackBatch);

        client.sendCodexMessage({ type: 'delta', text: 'hello' });

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
            expect((client as any).pendingOutbox).toHaveLength(0);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        expect(payload.messages).toHaveLength(1);
        expect(typeof payload.messages[0].localId).toBe('string');
        expect((client as any).pendingOutbox).toHaveLength(0);
        expect((client as any).lastSeq).toBe(0);

        const decrypted = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );
        expect(decrypted).toEqual({
            role: 'agent',
            content: {
                type: 'codex',
                data: { type: 'delta', text: 'hello' }
            },
            meta: {
                sentFrom: 'cli'
            }
        });
    });

    it('replays an unacknowledged outbox entry after a new ApiSessionClient instance starts', async () => {
        const journalDir = join(journalRoot,'terminal-outbox');
        rmSync(journalDir, { recursive: true, force: true });
        const first = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockImplementationOnce(() => new Promise(() => undefined));
        first.sendSessionEvent({ type: 'ready' });
        await waitForCheck(() => expect((first as any).pendingOutbox).toHaveLength(1));

        expect(existsSync(join(journalDir, 'test-session-id.json'))).toBe(true);
        const localId = (first as any).pendingOutbox[0].localId;

        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-replayed', seq: 9, localId, createdAt: 1, updatedAt: 1 }],
            },
        });
        mockAxiosGet.mockResolvedValue({data:{messages:[],hasMore:false}});
        const second = new ApiSessionClient('fake-token', session);
        emitSocketEvent('connect');

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(2);
            expect((second as any).pendingOutbox).toHaveLength(0);
        });
        expect(mockAxiosPost.mock.calls[1][1].messages).toEqual([
            expect.objectContaining({ localId }),
        ]);
        expect((second as any).pendingOutbox).toHaveLength(0);
        expect(existsSync(join(journalDir, 'test-session-id.json'))).toBe(true);
        expect(JSON.parse(readFileSync(join(journalDir, 'test-session-id.json'), 'utf8')).messages).toEqual([]);
        await first.close();
        await second.close();
    });

    it('revokes a stale runner on POST 404 without deleting undelivered output', async () => {
        const client = new ApiSessionClient('token',{...session,runnerEpoch:8});
        const stopped = vi.fn();
        client.on('archived', stopped);
        (client as any).enqueueMessage({role:'agent',content:{type:'text',text:'late'}},false);
        mockAxiosPost.mockRejectedValueOnce({response:{status:404}});
        await (client as any).flushOutbox();
        await (client as any).flushOutbox();
        expect(stopped).toHaveBeenCalledOnce();
        expect(mockAxiosPost).toHaveBeenCalledOnce();
        expect((client as any).pendingOutbox).toHaveLength(1);
        await client.close();
    });

    it('retains the in-memory outbox when server accepts but journal acknowledgement fails', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const journal = (client as any).outboxJournal;
        vi.spyOn(journal, 'acknowledge').mockImplementation(() => {
            throw new Error('journal fsync failed');
        });
        (client as any).enqueueMessage({ role: 'agent', content: { type: 'event', data: { type: 'ready' } } }, false);
        mockAxiosPost.mockResolvedValueOnce({
            data: {
                messages: [{ id: 'msg-accepted', seq: 11, localId: (client as any).pendingOutbox[0].localId, createdAt: 1, updatedAt: 1 }],
            },
        });

        await expect((client as any).flushOutbox()).rejects.toThrow('journal fsync failed');
        expect((client as any).pendingOutbox).toHaveLength(1);
        expect(new TerminalOutboxJournal(join(journalRoot,'terminal-outbox','test-session-id.json')).load()).toHaveLength(1);
        await client.close();
    });

    it('replays a journaled session-end marker when the replacement socket connects', async () => {
        const journalPath = join(journalRoot,'terminal-outbox','test-session-id.json');
        rmSync(join(journalRoot,'terminal-outbox'), { recursive: true, force: true });
        mockSocket.connected = false;
        const first = new ApiSessionClient('fake-token', session);
        first.sendSessionDeath();
        expect(new TerminalOutboxJournal(journalPath).pendingSessionEnd()).toMatchObject({ sessionId: 'test-session-id' });
        await first.close();

        mockSocket.connected = true;
        mockAxiosGet.mockResolvedValue({ data: { messages: [], hasMore: false } });
        // The first client is closed. Only the replacement socket can consume the marker.
        mockSocket.emit.mockClear();
        socketHandlers = {};
        mockAxiosGet.mockResolvedValue({data:{messages:[],hasMore:false}});
        const second = new ApiSessionClient('fake-token', session);
        emitSocketEvent('connect');

        await waitForCheck(() => {
            expect(mockSocket.emit).toHaveBeenCalledWith(
                'session-end',
                expect.objectContaining({ sid: 'test-session-id' }),
                expect.any(Function),
            );
        });
        const sessionEndCall = mockSocket.emit.mock.calls.find((call: unknown[]) => call[0] === 'session-end' && typeof call[2] === 'function');
        expect(sessionEndCall?.[2]).toBeTypeOf('function');
        sessionEndCall?.[2]({ result: 'success' });
        expect(new TerminalOutboxJournal(journalPath).pendingSessionEnd()).toBeNull();
        await second.close();
    });

    it('retains a connected session-end marker until the server acknowledges it', async () => {
        let acknowledgeSessionEnd: ((response: { result: 'success' | 'error' }) => void) | undefined;
        mockSocket.emit.mockImplementation((event: string, _payload: unknown, callback?: (response: { result: 'success' | 'error' }) => void) => {
            if (event === 'session-end') {
                acknowledgeSessionEnd = callback;
            }
        });

        const client = new ApiSessionClient('fake-token', session);
        client.sendSessionDeath();

        const journalPath = join(journalRoot,'terminal-outbox','test-session-id.json');
        expect(new TerminalOutboxJournal(journalPath).pendingSessionEnd()).toMatchObject({
            sessionId: 'test-session-id',
        });
        expect(acknowledgeSessionEnd).toBeTypeOf('function');

        acknowledgeSessionEnd?.({ result: 'success' });
        await waitForCheck(() => {
            expect(new TerminalOutboxJournal(journalPath).pendingSessionEnd()).toBeNull();
        });
        await client.close();
    });

    it('does not resolve session death until the connected server acknowledges it', async () => {
        let acknowledgeSessionEnd: ((response: { result: 'success' | 'error' }) => void) | undefined;
        mockSocket.emit.mockImplementation((event: string, _payload: unknown, callback?: (response: { result: 'success' | 'error' }) => void) => {
            if (event === 'session-end') acknowledgeSessionEnd = callback;
        });

        const client = new ApiSessionClient('fake-token', session);
        let resolved = false;
        const sessionDeath = client.sendSessionDeath().then(() => {
            resolved = true;
        });
        await Promise.resolve();

        expect(acknowledgeSessionEnd).toBeTypeOf('function');
        expect(resolved).toBe(false);

        acknowledgeSessionEnd?.({ result: 'success' });
        await sessionDeath;

        expect(resolved).toBe(true);
        expect(JSON.parse(readFileSync(
            join(journalRoot,'terminal-outbox','test-session-id.json'),
            'utf8',
        )).sessionEnd).toBeUndefined();
        await client.close();
    });

    it('buffers disconnected session death and waits for its later server acknowledgement', async () => {
        mockSocket.connected = false;
        let acknowledgeSessionEnd: ((response: { result: 'success' | 'error' }) => void) | undefined;
        mockSocket.emit.mockImplementation((event: string, _payload: unknown, callback?: (response: { result: 'success' | 'error' }) => void) => {
            if (event === 'session-end') acknowledgeSessionEnd = callback;
        });

        const client = new ApiSessionClient('fake-token', session);
        let resolved = false;
        const sessionDeath = client.sendSessionDeath().then(() => {
            resolved = true;
        });
        await Promise.resolve();

        expect(acknowledgeSessionEnd).toBeTypeOf('function');
        expect(resolved).toBe(false);

        mockSocket.connected = true;
        acknowledgeSessionEnd?.({ result: 'success' });
        await sessionDeath;

        expect(resolved).toBe(true);
        await client.close();
    });

    it('releases a disconnected shutdown after two seconds while retaining its journal marker', async () => {
        vi.useFakeTimers();
        mockSocket.connected = false;
        const client = new ApiSessionClient('fake-token', session);
        let resolved = false;
        const sessionDeath = client.sendSessionDeath().then(() => {
            resolved = true;
        });

        await vi.advanceTimersByTimeAsync(1_999);
        expect(resolved).toBe(false);

        await vi.advanceTimersByTimeAsync(1);
        await sessionDeath;
        expect(resolved).toBe(true);
        expect(new TerminalOutboxJournal(
            join(journalRoot,'terminal-outbox','test-session-id.json'),
        ).pendingSessionEnd()).toMatchObject({ sessionId: 'test-session-id' });
        await client.close();
    });

    it('uses bounded socket acknowledgements during flush, including on ping loss', async () => {
        const client = new ApiSessionClient('token', session);
        mockSocket.emitWithAck.mockRejectedValueOnce(new Error('timeout'));
        await client.flush();
        expect(mockSocket.emitWithAck).toHaveBeenCalledWith('ping');
        await client.close();
    }, 1200);

    it('closes an unresponsive transport and stops the monitor on shutdown', async () => {
        vi.useFakeTimers();
        mockAxiosGet.mockResolvedValue({data:{messages:[]}});
        mockSocket.disconnect = vi.fn(() => {
            mockSocket.connected = false;
            emitSocketEvent('disconnect', 'transport close');
        });
        mockSocket.emitWithAck.mockImplementation(async (event:string) => {
            if (event === 'ping') throw new Error('timeout');
            return { result:'state', controlEpoch:0 };
        });
        const client = new ApiSessionClient('token', session);
        emitSocketEvent('connect');
        await vi.advanceTimersByTimeAsync(21000);
        expect(mockSocket.disconnect).toHaveBeenCalledOnce();
        expect(mockSocket.connect).toHaveBeenCalledTimes(2);
        await client.close();
        await vi.advanceTimersByTimeAsync(60000);
        expect(mockSocket.connect).toHaveBeenCalledTimes(2);
    });

    it('uses a one-second flush budget after session death without shortening normal flushes', async () => {
        vi.useFakeTimers();
        mockSocket.connected = false;
        mockDelay.mockImplementation((milliseconds = 0) => new Promise<undefined>((resolve) => {
            setTimeout(() => resolve(undefined), milliseconds);
        }));
        const client = new ApiSessionClient('fake-token', session);
        (client as any).sendSync.invalidateAndAwait = vi.fn(() => new Promise<void>(() => undefined));

        const sessionDeath = client.sendSessionDeath();
        await vi.advanceTimersByTimeAsync(2_000);
        await sessionDeath;

        let flushed = false;
        const flush = client.flush().then(() => {
            flushed = true;
        });
        await vi.advanceTimersByTimeAsync(999);
        expect(flushed).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await flush;
        expect(flushed).toBe(true);
        expect(mockDelay).toHaveBeenLastCalledWith(1_000);
        await client.close();
    });

    it('accumulates multiple pending outbox messages into one follow-up batch', async () => {
        const client = new ApiSessionClient('fake-token', session);

        type PostResponse = {
            data: {
                messages: Array<{ id: string; seq: number; localId: string; createdAt: number; updatedAt: number }>;
            };
        };
        let resolveFirstPost!: (value: PostResponse) => void;
        mockAxiosPost
            .mockImplementationOnce(() => new Promise<PostResponse>((resolve) => {
                resolveFirstPost = resolve;
            }))
            .mockImplementationOnce(ackBatch);

        client.sendCodexMessage({ type: 'first' });
        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });

        client.sendCodexMessage({ type: 'second' });
        client.sendCodexMessage({ type: 'third' });

        resolveFirstPost({
            data: {
                messages: [
                    { id: 'msg-1', seq: 1, localId: mockAxiosPost.mock.calls[0][1].messages[0].localId, createdAt: 1, updatedAt: 1 }
                ]
            }
        });

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(2);
        });

        const secondPayload = mockAxiosPost.mock.calls[1][1];
        expect(secondPayload.messages).toHaveLength(2);
        expect((client as any).pendingOutbox).toHaveLength(0);
        expect((client as any).lastSeq).toBe(0);
    });

    it('retries failed POST and succeeds without dropping queued messages', async () => {
        const client = new ApiSessionClient('fake-token', session);

        mockAxiosPost
            .mockRejectedValueOnce(new Error('network down'))
            .mockImplementationOnce(ackBatch);

        client.sendCodexMessage({ type: 'retry-me' });

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(2);
        });

        const firstPayload = mockAxiosPost.mock.calls[0][1];
        const secondPayload = mockAxiosPost.mock.calls[1][1];
        expect(secondPayload).toEqual(firstPayload);
        expect((client as any).pendingOutbox).toHaveLength(0);
        expect((client as any).lastSeq).toBe(0);
    });

    it('sends claude user text as modern session envelope', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockImplementationOnce(ackBatch);

        client.sendClaudeSessionMessage({
            type: 'user',
            message: { content: 'hi there' },
            isSidechain: false,
            isMeta: false
        } as any);

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
            expect((client as any).pendingOutbox).toHaveLength(0);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        expect(payload.messages).toHaveLength(1);

        const sessionUser = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );
        expect(sessionUser).toMatchObject({
            role: 'session',
            content: {
                role: 'user',
                ev: {
                    t: 'text',
                    text: 'hi there'
                }
            },
            meta: {
                sentFrom: 'cli'
            }
        });
        expect(typeof (sessionUser as any).content.time).toBe('number');
    });

    it('sends session protocol messages through enqueueMessage with session envelope', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockImplementationOnce(ackBatch);

        const envelope = {
            id: 'env-1',
            time: 1000,
            role: 'agent' as const,
            turn: 'turn-1',
            ev: { t: 'text' as const, text: 'hello from session protocol' }
        };
        client.sendSessionProtocolMessage(envelope);

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
            expect((client as any).pendingOutbox).toHaveLength(0);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        const decrypted = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );

        expect(decrypted).toEqual({
            role: 'session',
            content: envelope,
            meta: {
                sentFrom: 'cli'
            }
        });
    });

    it('sends only modern payload for user session envelopes', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockImplementationOnce(ackBatch);

        client.sendSessionProtocolMessage({
            id: 'env-user-1',
            time: 1001,
            role: 'user',
            ev: { t: 'text', text: 'shadow this' }
        });

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
            expect((client as any).pendingOutbox).toHaveLength(0);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        expect(payload.messages).toHaveLength(1);

        const sessionUser = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );
        expect(sessionUser).toMatchObject({
            role: 'session',
            content: {
                id: 'env-user-1',
                time: 1001,
                role: 'user',
                ev: { t: 'text', text: 'shadow this' }
            }
        });
    });

    it('sends modern session envelope for user text', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockImplementationOnce(ackBatch);

        client.sendSessionProtocolMessage({
            id: 'env-user-flag-on-1',
            time: 1002,
            role: 'user',
            ev: { t: 'text', text: 'session only' }
        });

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
            expect((client as any).pendingOutbox).toHaveLength(0);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        expect(payload.messages).toHaveLength(1);

        const sessionOnly = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );

        expect(sessionOnly).toMatchObject({
            role: 'session',
            content: {
                role: 'user',
                ev: { t: 'text', text: 'session only' }
            },
            meta: {
                sentFrom: 'cli'
            }
        });
        expect(typeof (sessionOnly as any).content.time).toBe('number');
    });

    it('sends normalized agent messages through enqueueMessage', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockImplementationOnce(ackBatch);

        client.sendAgentMessage('codex', {
            type: 'message',
            message: 'hi'
        });

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
            expect((client as any).pendingOutbox).toHaveLength(0);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        const decrypted = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );

        expect(decrypted).toEqual({
            role: 'agent',
            content: {
                type: 'acp',
                provider: 'codex',
                data: {
                    type: 'message',
                    message: 'hi'
                }
            },
            meta: {
                sentFrom: 'cli'
            }
        });
    });

    it('reports normalized token_count usage without double counting fields', () => {
        const client = new ApiSessionClient('fake-token', session);

        client.sendTokenCountUsageData('codex', {
            input_tokens: 10,
            output_tokens: 5,
            cache_read_input_tokens: 2,
            total_tokens: 17,
            cost_usd: 0.001,
        }, 'gpt-test');

        expect(mockSocket.emit).toHaveBeenCalledWith('usage-report', {
            key: 'codex-session',
            sessionId: 'test-session-id',
            model: 'gpt-test',
            tokens: {
                total: 17,
                input: 10,
                output: 5,
                cache_read: 2,
            },
            cost: {
                total: 0.001,
            },
        });
    });

    it('reports Claude assistant usage with explicit context tokens and optional context window', () => {
        const client = new ApiSessionClient('fake-token', session);

        client.sendUsageData({
            input_tokens: 10,
            output_tokens: 5,
            cache_creation_input_tokens: 3,
            cache_read_input_tokens: 7,
            context_window: 200000,
        }, 'claude-test');

        expect(mockSocket.emit).toHaveBeenCalledWith('usage-report', {
            key: 'claude-session',
            sessionId: 'test-session-id',
            model: 'claude-test',
            tokens: {
                total: 25,
                input: 10,
                output: 5,
                cache_creation: 3,
                cache_read: 7,
                context: 20,
                context_window: 200000,
            },
            cost: expect.objectContaining({
                total: expect.any(Number),
                input: expect.any(Number),
                output: expect.any(Number),
            }),
        });
    });

    it('reports Codex app-server nested token usage with latest request context and context window', () => {
        const client = new ApiSessionClient('fake-token', session);

        client.sendTokenCountUsageData('codex', {
            total: {
                totalTokens: 1_186_939,
                inputTokens: 1_175_890,
                cachedInputTokens: 1_014_016,
                outputTokens: 11_049,
                reasoningOutputTokens: 3_688,
            },
            last: {
                totalTokens: 157_732,
                inputTokens: 153_509,
                cachedInputTokens: 149_376,
                outputTokens: 4_223,
                reasoningOutputTokens: 2_070,
            },
            modelContextWindow: 258_400,
        }, 'gpt-test');

        expect(mockSocket.emit).toHaveBeenCalledWith('usage-report', {
            key: 'codex-session',
            sessionId: 'test-session-id',
            model: 'gpt-test',
            tokens: {
                total: 1_186_939,
                input: 1_175_890,
                output: 11_049,
                cache_read: 1_014_016,
                reasoning_output: 3_688,
                context: 153_509,
                context_window: 258_400,
            },
            cost: {
                total: 0,
            },
        });
    });

    it('sends session events through enqueueMessage', async () => {
        const client = new ApiSessionClient('fake-token', session);
        mockAxiosPost.mockImplementationOnce(ackBatch);

        client.sendSessionEvent({ type: 'ready' }, 'event-1');

        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
            expect((client as any).pendingOutbox).toHaveLength(0);
        });

        const payload = mockAxiosPost.mock.calls[0][1];
        const decrypted = decrypt(
            session.encryptionKey,
            session.encryptionVariant,
            decodeBase64(payload.messages[0].content)
        );

        expect(decrypted).toEqual({
            role: 'agent',
            content: {
                id: 'event-1',
                type: 'event',
                data: {
                    type: 'ready'
                }
            }
        });
    });

    function userRow(seq: number) {
        const message = { role: 'user', content: { type: 'text', text: 'prompt-' + seq } };
        const update = createNewMessageUpdate(seq, encryptContent(session, message));
        if (update.body.t !== 'new-message') throw new Error('expected a new message');
        return { message, update, row: update.body.message };
    }

    it('does not deliver a prompt twice when the live event beats a delayed catch-up response', async () => {
        const client = new ApiSessionClient('token', session);
        const receive = vi.fn();
        client.onUserMessage(receive);
        (client as any).lastSeq = 5;
        const next = userRow(6);
        mockAxiosGet.mockResolvedValueOnce({ data: { messages: [next.row], hasMore: false } });
        const fetching = (client as any).fetchMessages();
        emitSocketEvent('update', next.update);
        await fetching;
        expect(receive).toHaveBeenCalledOnce();
        await client.close();
    });

    it('skips only the resume snapshot even if the first fetch fails and prompts arrive during startup', async () => {
        session.seq = 8;
        const client = new ApiSessionClient('token', session);
        const receive = vi.fn();
        client.onUserMessage(receive);
        client.skipExistingMessages();
        mockAxiosGet.mockRejectedValueOnce(new Error('offline'));
        await expect((client as any).fetchMessages()).rejects.toThrow('offline');
        mockAxiosGet.mockResolvedValueOnce({ data: { messages: [userRow(8).row, userRow(9).row], hasMore: false } });
        await (client as any).fetchMessages();
        expect(mockAxiosGet.mock.calls.map(call => call[1].params.after_seq)).toEqual([8, 8]);
        expect(receive).toHaveBeenCalledOnce();
        expect(receive).toHaveBeenCalledWith(userRow(9).message);
        await client.close();
    });

    it('does not route a late HTTP response after closing the runner', async () => {
        const client = new ApiSessionClient('token', session);
        const receive = vi.fn();
        client.onUserMessage(receive);
        mockAxiosGet.mockResolvedValueOnce({ data: { messages: [userRow(1).row], hasMore: false } });
        const fetching = (client as any).fetchMessages();
        await client.close();
        await fetching;
        expect(receive).not.toHaveBeenCalled();
    });

    it('never emits a heartbeat after sending a terminal end', async () => {
        const client = new ApiSessionClient('token', session);
        const end = client.sendSessionDeath();
        client.keepAlive(true, 'remote');
        await client.close();
        await end;
        expect(mockSocket.volatile.emit).not.toHaveBeenCalled();
    });

    it('fetchMessages uses after_seq=0 initially and routes user messages to callback', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);

        const userMessage = {
            role: 'user',
            content: {
                type: 'text',
                text: 'from fetch'
            }
        };

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [
                    {
                        id: 'msg-1',
                        seq: 1,
                        content: {
                            t: 'encrypted',
                            c: encryptContent(session, userMessage)
                        },
                        localId: null,
                        createdAt: 1000,
                        updatedAt: 1000
                    }
                ],
                hasMore: false
            }
        });

        await (client as any).fetchMessages();

        expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        expect(mockAxiosGet.mock.calls[0][0]).toBe('https://server.test/v3/sessions/test-session-id/messages');
        expect(mockAxiosGet.mock.calls[0][1].params).toEqual({
            after_seq: 0,
            limit: 100
        });
        expect(onUserMessage).toHaveBeenCalledWith(userMessage);
        expect((client as any).lastSeq).toBe(1);
    });

    it('fetchMessages uses incremental cursor and paginates while hasMore is true', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);

        (client as any).lastSeq = 2;

        const message3 = {
            role: 'user',
            content: { type: 'text', text: 'm3' }
        };
        const message4 = {
            role: 'user',
            content: { type: 'text', text: 'm4' }
        };

        mockAxiosGet
            .mockResolvedValueOnce({
                data: {
                    messages: [
                        {
                            id: 'msg-3',
                            seq: 3,
                            content: { t: 'encrypted', c: encryptContent(session, message3) },
                            localId: null,
                            createdAt: 3000,
                            updatedAt: 3000
                        }
                    ],
                    hasMore: true
                }
            })
            .mockResolvedValueOnce({
                data: {
                    messages: [
                        {
                            id: 'msg-4',
                            seq: 4,
                            content: { t: 'encrypted', c: encryptContent(session, message4) },
                            localId: null,
                            createdAt: 4000,
                            updatedAt: 4000
                        }
                    ],
                    hasMore: false
                }
            });

        await (client as any).fetchMessages();

        expect(mockAxiosGet).toHaveBeenCalledTimes(2);
        expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(2);
        expect(mockAxiosGet.mock.calls[1][1].params.after_seq).toBe(3);
        expect(onUserMessage).toHaveBeenCalledTimes(2);
        expect((client as any).lastSeq).toBe(4);
    });

    it('fetchMessages stops pagination when hasMore is true but seq cursor does not advance', async () => {
        const client = new ApiSessionClient('fake-token', session);
        (client as any).lastSeq = 2;

        mockAxiosGet
            .mockResolvedValueOnce({
                data: {
                    messages: [],
                    hasMore: true
                }
            })
            .mockRejectedValueOnce(new Error('should not request another page when cursor is stalled'));

        await expect((client as any).fetchMessages()).resolves.toBeUndefined();

        expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(2);
        expect((client as any).lastSeq).toBe(2);
    });

    it('routes non-user fetched messages through EventEmitter message event', async () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        const onMessage = vi.fn();
        client.onUserMessage(onUserMessage);
        client.on('message', onMessage);

        const userMessage = {
            role: 'user',
            content: { type: 'text', text: 'user text' }
        };
        const agentMessage = {
            role: 'agent',
            content: {
                type: 'output',
                data: { answer: 'agent response' }
            }
        };

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [
                    {
                        id: 'msg-1',
                        seq: 1,
                        content: { t: 'encrypted', c: encryptContent(session, userMessage) },
                        localId: null,
                        createdAt: 1000,
                        updatedAt: 1000
                    },
                    {
                        id: 'msg-2',
                        seq: 2,
                        content: { t: 'encrypted', c: encryptContent(session, agentMessage) },
                        localId: null,
                        createdAt: 2000,
                        updatedAt: 2000
                    }
                ],
                hasMore: false
            }
        });

        await (client as any).fetchMessages();

        expect(onUserMessage).toHaveBeenCalledTimes(1);
        expect(onUserMessage).toHaveBeenCalledWith(userMessage);
        expect(onMessage).toHaveBeenCalledTimes(1);
        expect(onMessage).toHaveBeenCalledWith(agentMessage);
    });

    it('applies consecutive new-message updates directly (fast path)', () => {
        const client = new ApiSessionClient('fake-token', session);
        const onUserMessage = vi.fn();
        client.onUserMessage(onUserMessage);

        (client as any).lastSeq = 1;
        const userMessage = {
            role: 'user',
            content: { type: 'text', text: 'fast-path' }
        };

        emitSocketEvent('update', createNewMessageUpdate(2, encryptContent(session, userMessage)));

        expect(onUserMessage).toHaveBeenCalledTimes(1);
        expect(onUserMessage).toHaveBeenCalledWith(userMessage);
        expect((client as any).lastSeq).toBe(2);
        expect(mockAxiosGet).not.toHaveBeenCalled();
    });

    it('invalidates receive sync and fetches on seq gap', async () => {
        const client = new ApiSessionClient('fake-token', session);
        (client as any).lastSeq = 1;

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [],
                hasMore: false
            }
        });

        emitSocketEvent('update', createNewMessageUpdate(3, encryptContent(session, {
            role: 'user',
            content: { type: 'text', text: 'gap' }
        })));

        await waitForCheck(() => {
            expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        });
        expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(1);
    });

    it('invalidates receive sync on first message when lastSeq is 0', async () => {
        const client = new ApiSessionClient('fake-token', session);

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [],
                hasMore: false
            }
        });

        emitSocketEvent('update', createNewMessageUpdate(1, encryptContent(session, {
            role: 'user',
            content: { type: 'text', text: 'first' }
        })));

        await waitForCheck(() => {
            expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        });
        expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(0);
    });

    it('invalidates receive sync for duplicate and stale seq values', async () => {
        const client = new ApiSessionClient('fake-token', session);
        (client as any).lastSeq = 5;

        mockAxiosGet.mockResolvedValue({
            data: {
                messages: [],
                hasMore: false
            }
        });

        emitSocketEvent('update', createNewMessageUpdate(5, encryptContent(session, {
            role: 'user',
            content: { type: 'text', text: 'duplicate' }
        })));
        emitSocketEvent('update', createNewMessageUpdate(4, encryptContent(session, {
            role: 'user',
            content: { type: 'text', text: 'stale' }
        })));

        await waitForCheck(() => {
            expect(mockAxiosGet).toHaveBeenCalledTimes(2);
        });
        expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(5);
        expect(mockAxiosGet.mock.calls[1][1].params.after_seq).toBe(5);
    });

    it('keeps the receive cursor independent of older and newer send acknowledgements', async () => {
        const client = new ApiSessionClient('fake-token', session);
        (client as any).lastSeq = 10;

        mockAxiosPost.mockImplementationOnce(ackBatch);

        client.sendCodexMessage({ type: 'older' });
        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(1);
        });
        expect((client as any).lastSeq).toBe(10);

        mockAxiosPost.mockImplementationOnce(ackBatch);

        client.sendCodexMessage({ type: 'newer' });
        await waitForCheck(() => {
            expect(mockAxiosPost).toHaveBeenCalledTimes(2);
        });
        expect((client as any).lastSeq).toBe(10);
    });

    it('retains a batch with no acknowledgement without advancing the cursor', async () => {
        const client = new ApiSessionClient('fake-token', session) as any;
        client.lastSeq = 7;
        client.enqueueMessage({ type: 'no-messages-field' }, false);
        mockAxiosPost.mockResolvedValueOnce({ data: {} });
        await expect(client.flushOutbox()).rejects.toThrow('Incomplete');
        expect(client.lastSeq).toBe(7);
        expect(client.pendingOutbox).toHaveLength(1);
    });

    it('triggers receive catch-up fetch on socket reconnect', async () => {
        new ApiSessionClient('fake-token', session);

        mockAxiosGet.mockResolvedValueOnce({
            data: {
                messages: [],
                hasMore: false
            }
        });

        emitSocketEvent('connect');

        await waitForCheck(() => {
            expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        });
        expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(0);
    });

    it('stops send and receive sync loops on close', async () => {
        const client = new ApiSessionClient('fake-token', session);
        await client.close();

        mockAxiosGet.mockResolvedValue({
            data: {
                messages: [],
                hasMore: false
            }
        });
        mockAxiosPost.mockResolvedValue({
            data: {
                messages: []
            }
        });

        emitSocketEvent('update', createNewMessageUpdate(1, encryptContent(session, {
            role: 'user',
            content: { type: 'text', text: 'after-close' }
        })));
        client.sendCodexMessage({ type: 'after-close-send' });

        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(mockSocket.close).toHaveBeenCalledTimes(1);
        expect(mockAxiosGet).not.toHaveBeenCalled();
        expect(mockAxiosPost).not.toHaveBeenCalled();
    });
});
