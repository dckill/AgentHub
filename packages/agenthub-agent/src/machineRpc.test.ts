import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    createRpcResponseEnvelope,
    getRpcRoute,
    parseRpcRequestEnvelopeWire,
    serializeRpcResponseEnvelope,
    RPC_TRANSPORT_RESULT_UNKNOWN,
    type RpcRequestEnvelope,
} from '@artsum/agenthub-wire';
import type { DecryptedMachine } from './api';
import { decodeBase64, decrypt, encodeBase64, encrypt } from './encryption';
import { requestCodexReview, resumeSessionOnMachine, spawnSessionOnMachine } from './machineRpc';

const transport = vi.hoisted(() => ({ io: vi.fn() }));
vi.mock('socket.io-client', () => ({ io: transport.io }));

const config = { serverUrl: 'https://example.test', homeDir: '/tmp', credentialPath: '/tmp/key' };
const methods = ['spawn-agenthub-session', 'resume-agenthub-session'] as const;

describe.each(['legacy', 'dataKey'] as const)('machine RPC (%s encryption)', (variant) => {
    let machine: DecryptedMachine;
    let socket: { connected: boolean; connect: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; timeout: ReturnType<typeof vi.fn>; emitWithAck: ReturnType<typeof vi.fn> };
    beforeEach(() => {
        machine = { id: 'machine-1', seq: 0, createdAt: 0, updatedAt: 0, active: true, activeAt: 0,
            metadata: null, metadataVersion: 0, daemonState: null, daemonStateVersion: 0,
            dataEncryptionKey: null, encryption: { key: new Uint8Array(32).fill(7), variant } };
        socket = { connected: true, connect: vi.fn(), close: vi.fn(), timeout: vi.fn(), emitWithAck: vi.fn() };
        socket.timeout.mockReturnValue(socket);
        transport.io.mockReturnValue(socket);
    });

    const call = (method: typeof methods[number], machine: DecryptedMachine) => method === 'spawn-agenthub-session'
        ? spawnSessionOnMachine(config, machine, 'token', { directory: '/work', agent: 'codex', providerToken: 'provider-token' })
        : resumeSessionOnMachine(config, machine, 'token', 'session-1');

    function reply(value: unknown) {
        return { ok: true, result: encodeBase64(encrypt(machine.encryption.key, variant, value)) };
    }

    function respond(transform: (request: RpcRequestEnvelope) => unknown) {
        socket.emitWithAck.mockImplementation(async (event, data) => {
            expect(event).toBe('rpc-call');
            const raw = decrypt(machine.encryption.key, variant, decodeBase64(data.params));
            const request = parseRpcRequestEnvelopeWire(raw);
            expect(Array.isArray(raw)).toBe(true);
            expect(data.method).toBe(getRpcRoute(machine.id, request.method));
            expect(request.scope).toBe(machine.id);
            return reply(transform(request));
        });
    }

    it('binds an explicit review to its generation and releases only its own lease',async()=>{
        const session = {id:'s',active:true,encryption:machine.encryption,agentState:{native:{
            generation:'g',phase:'idle',capabilities:['delegate'],sourceTurnId:'turn',provider:'claude',tasks:[],
        }}};
        let deviceId='';
        socket.emitWithAck.mockImplementation(async(event,data)=>{
            if(event==='session-control-claim'){
                deviceId=data.deviceId;
                return {sessionId:'s',activeDeviceId:deviceId,activeDeviceAt:null,result:'granted',controlEpoch:7};
            }
            if(event==='session-control-release'){
                expect(data).toEqual({sessionId:'s',deviceId,expectedEpoch:7});
                return;
            }
            expect(event).toBe('rpc-call');
            expect(JSON.stringify(data)).not.toContain('private delivery');
            const request=parseRpcRequestEnvelopeWire(decrypt(machine.encryption.key,variant,decodeBase64(data.params)));
            expect(request).toMatchObject({scope:'s',method:'native-action',control:{epoch:7,deviceId},
                payload:{generation:'g',action:{type:'delegate',baseCommit:'adbeef1',summary:'private delivery',sourceTurnId:'turn'}}});
            return reply(serializeRpcResponseEnvelope(createRpcResponseEnvelope({scope:'s',method:request.method,
                requestId:request.requestId,issuedAt:request.issuedAt,expiresAt:request.expiresAt,payload:{ok:true}})));
        });
        await expect(requestCodexReview(config,session as never,'token',{baseCommit:'adbeef1',summary:'private delivery',expectedDigest:'b'.repeat(64)}))
            .resolves.toEqual({ok:true});
        expect(socket.emitWithAck).toHaveBeenCalledTimes(3);
        expect(socket.close).toHaveBeenCalledOnce();
    });

    it.each(['preview', 'INVALID_REQUEST', 'RESULT_UNKNOWN'])('classifies encrypted review result %s',async mode=>{
        const session = {id:'s',active:true,encryption:machine.encryption,agentState:{native:{
            generation:'g',phase:'idle',capabilities:['delegate','preview-review'],sourceTurnId:'turn',provider:'claude',tasks:[],
        }}};
        const preview={baseCommit:'a'.repeat(40),digest:'b'.repeat(64),bytes:20,cwd:'/repo',files:['a/a b/a']};
        socket.emitWithAck.mockImplementation(async(event,data)=>{
            if(event==='session-control-claim')
                return {sessionId:'s',activeDeviceId:data.deviceId,activeDeviceAt:null,result:'granted',controlEpoch:7};
            if(event==='session-control-release')return;
            const request=parseRpcRequestEnvelopeWire(decrypt(machine.encryption.key,variant,decodeBase64(data.params)));
            expect(request.payload).toMatchObject({action:{type:'preview-review'}});
            const payload=mode==='preview'?{ok:true,preview}:{__rpcError:{code:mode,message:'remote rejection'}};
            return reply(serializeRpcResponseEnvelope(createRpcResponseEnvelope({scope:'s',method:request.method,
                requestId:request.requestId,issuedAt:request.issuedAt,expiresAt:request.expiresAt,payload})));
        });
        const call=requestCodexReview(config,session as never,'token',{baseCommit:'aaaaaaa',summary:'check'});
        if(mode==='preview')await expect(call).resolves.toEqual({ok:true,preview});
        else if(mode==='RESULT_UNKNOWN')await expect(call).rejects.toMatchObject({code:'RESULT_UNKNOWN'});
        else await expect(call).rejects.toThrow('remote rejection');
        expect(socket.emitWithAck).toHaveBeenCalledTimes(3);
        expect(socket.close).toHaveBeenCalledOnce();
    });

    it('does not send or release when another device holds control',async()=>{
        socket.emitWithAck.mockResolvedValue({sessionId:'s',activeDeviceId:'other',activeDeviceAt:null,result:'occupied',controlEpoch:9});
        await expect(requestCodexReview(config,{id:'s',active:true,agentState:{native:{
            generation:'g',phase:'idle',capabilities:['delegate'],sourceTurnId:'turn',provider:'claude',tasks:[],
        }}} as never,'token',{baseCommit:'abcdef1',summary:'test'})).rejects.toThrow(/control/);
        expect(socket.emitWithAck).toHaveBeenCalledOnce();
    });

    describe.each(methods)('%s', (method) => {
        it('sends an authenticated request and accepts its bound response', async () => {
            respond((request) => {
                expect(request.method).toBe(method);
                expect(request.payload).toEqual(method === 'spawn-agenthub-session'
                    ? { type: 'spawn-in-directory', directory: '/work', agent: 'codex', token: 'provider-token', approvedNewDirectoryCreation: false }
                    : { sessionId: 'session-1' });
                return serializeRpcResponseEnvelope(createRpcResponseEnvelope({ scope: request.scope, method: request.method, requestId: request.requestId, issuedAt: request.issuedAt, expiresAt: request.expiresAt, payload: { type: 'success', sessionId: 'session-2' } }));
            });
            await expect(call(method, machine)).resolves.toEqual({ type: 'success', sessionId: 'session-2' });
            expect(socket.timeout).toHaveBeenCalledWith(120_000);
            expect(socket.close).toHaveBeenCalledOnce();
        });

        it.each(['scope', 'method', 'requestId'] as const)('rejects a mismatched %s', async (field) => {
            respond((request) => serializeRpcResponseEnvelope(createRpcResponseEnvelope({ scope: request.scope, method: request.method, requestId: request.requestId, issuedAt: request.issuedAt, expiresAt: request.expiresAt,
                [field]: field === 'requestId' ? randomUUID() : 'another-value', payload: { type: 'success', sessionId: 'session-2' } })));
            await expect(call(method, machine)).rejects.toThrow(/match/);
            expect(socket.close).toHaveBeenCalledOnce();
        });

        it('rejects an unbound legacy response', async () => {
            socket.emitWithAck.mockResolvedValue(reply({ type: 'success', sessionId: 'unbound-session' }));
            await expect(call(method, machine)).rejects.toThrow();
            expect(socket.close).toHaveBeenCalledOnce();
        });

        it('rejects a bound but malformed success payload', async () => {
            respond((request) => serializeRpcResponseEnvelope(createRpcResponseEnvelope({ scope: request.scope, method: request.method, requestId: request.requestId, issuedAt: request.issuedAt, expiresAt: request.expiresAt, payload: { type: 'success' } })));
            await expect(call(method, machine)).rejects.toThrow();
            expect(socket.close).toHaveBeenCalledOnce();
        });

        it.each([
            { ok: false, error: 'RPC target disconnected' },
            { ok: false, error: 'operation has timed out' },
            { ok: true, result: RPC_TRANSPORT_RESULT_UNKNOWN },
        ])('preserves uncertain transport outcomes on a server reply %j', async response => {
            socket.emitWithAck.mockResolvedValue(response);
            await expect(call(method, machine)).rejects.toMatchObject({ code: 'RESULT_UNKNOWN' });
            expect(socket.emitWithAck).toHaveBeenCalledOnce();
        });

        it('preserves an authenticated unknown outcome from the runner replay store', async () => {
            respond(request => serializeRpcResponseEnvelope(createRpcResponseEnvelope({
                scope: request.scope, method: request.method, requestId: request.requestId,
                issuedAt: request.issuedAt, expiresAt: request.expiresAt,
                payload: { __rpcError: { code: 'RESULT_UNKNOWN', message: 'pending' } },
            })));
            await expect(call(method, machine)).rejects.toMatchObject({ code: 'RESULT_UNKNOWN' });
            expect(socket.emitWithAck).toHaveBeenCalledOnce();
        });

        it('rejects an expired bound response', async () => {
            respond((request) => serializeRpcResponseEnvelope(createRpcResponseEnvelope({
                scope: request.scope, method: request.method, requestId: request.requestId,
                issuedAt: Date.now() - 100_000, expiresAt: Date.now() - 1_000,
                payload: { type: 'success', sessionId: 'session-2' },
            })));
            await expect(call(method, machine)).rejects.toThrow(/expired/);
            expect(socket.close).toHaveBeenCalledOnce();
        });

        it('surfaces authenticated protocol failures', async () => {
            respond((request) => serializeRpcResponseEnvelope(createRpcResponseEnvelope({
                scope: request.scope, method: request.method, requestId: request.requestId,
                issuedAt: request.issuedAt, expiresAt: request.expiresAt,
                payload: { __rpcError: { code: 'INVALID_REQUEST', message: 'request rejected' } },
            })));
            await expect(call(method, machine)).rejects.toThrow('request rejected');
            expect(socket.close).toHaveBeenCalledOnce();
        });

        it('rejects ciphertext encrypted with another key', async () => {
            socket.emitWithAck.mockResolvedValue({ ok: true, result: encodeBase64(encrypt(new Uint8Array(32).fill(8), variant, { type: 'success', sessionId: 'forged' })) });
            await expect(call(method, machine)).rejects.toThrow();
            expect(socket.close).toHaveBeenCalledOnce();
        });

        it('surfaces offline errors and closes the socket', async () => {
            socket.emitWithAck.mockResolvedValue({ ok: false, error: 'RPC method not available' });
            const error = await call(method, machine).catch((error: Error) => error);
            expect(error).toBeInstanceOf(Error);
            expect(error).toMatchObject({ message: expect.stringContaining('offline') });
            expect(error).not.toHaveProperty('code', 'RESULT_UNKNOWN');
            expect(socket.close).toHaveBeenCalledOnce();
        });

        it('preserves connection failures before sending the request', async () => {
            socket.connected = false;
            Object.assign(socket, {
                off: vi.fn(),
                once: vi.fn((event: string, callback: (error: Error) => void) => {
                    if (event === 'connect_error') queueMicrotask(() => callback(new Error('connection refused')));
                }),
            });
            const error = await call(method, machine).catch((error: Error) => error);
            expect(error).toMatchObject({ message: 'connection refused' });
            expect(error).not.toHaveProperty('code', 'RESULT_UNKNOWN');
            expect(socket.emitWithAck).not.toHaveBeenCalled();
            expect(socket.close).toHaveBeenCalledOnce();
        });

        it.each(['operation has timed out', 'socket has been disconnected', RPC_TRANSPORT_RESULT_UNKNOWN])('reports uncertain execution without retrying after %s', async (reason) => {
            if (reason === RPC_TRANSPORT_RESULT_UNKNOWN) {
                socket.emitWithAck.mockResolvedValue({ ok: false, error: reason });
            } else {
                socket.emitWithAck.mockRejectedValue(new Error(reason));
            }
            const error = await call(method, machine).catch((error: Error) => error);
            const [, data] = socket.emitWithAck.mock.calls[0];
            const request = parseRpcRequestEnvelopeWire(decrypt(machine.encryption.key, variant, decodeBase64(data.params)));
            expect(error).toMatchObject({ code: 'RESULT_UNKNOWN', requestId: request.requestId });
            expect(error).toMatchObject({ message: expect.stringContaining('RESULT_UNKNOWN') });
            expect(error).toMatchObject({ message: expect.stringContaining(request.requestId) });
            expect(error).toMatchObject({ message: expect.stringContaining('Do not automatically retry') });
            expect(socket.emitWithAck).toHaveBeenCalledOnce();
            expect(socket.close).toHaveBeenCalledOnce();
            expect(transport.io).toHaveBeenLastCalledWith(config.serverUrl, expect.objectContaining({ reconnection: false }));
        });
    });
});

it('rejects unknown providers from untyped callers before opening a socket', async () => {
    transport.io.mockClear();
    const options = JSON.parse('{"directory":"/repo","agent":"unknown-provider"}');
    await expect(spawnSessionOnMachine(config, {} as DecryptedMachine, 'token', options))
        .rejects.toMatchObject({ name: 'ZodError' });
    expect(transport.io).not.toHaveBeenCalled();
});
