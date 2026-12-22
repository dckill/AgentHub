import { describe, expect, it, vi } from 'vitest';
import { rpcHandler } from './rpcHandler';
import { db } from '@/storage/db';
import { canControlSession } from '@/app/session/sessionControl';
vi.mock('@/storage/db', () => ({ db: { session: { findFirst: vi.fn(async () => ({ id: 's' })) } } }));
vi.mock('@/app/session/sessionControl', () => ({ canControlSession: vi.fn(async () => true) }));

describe('rpcHandler presence', () => {
    it('reports whether an RPC method currently has a target socket', async () => {
        const handlers: Record<string, Function> = {};
        const fetchSockets = vi.fn(async () => [{ id: 'target-socket' }]);
        const socket = {
            id: 'caller-socket',
            on: vi.fn((event: string, handler: Function) => {
                handlers[event] = handler;
            }),
            emit: vi.fn(),
            join: vi.fn(),
            leave: vi.fn(),
        };
        const io = {
            in: vi.fn(() => ({
                timeout: vi.fn(() => ({
                    fetchSockets,
                })),
            })),
        };
        const callback = vi.fn();

        rpcHandler('user-1', socket as any, io as any);
        await handlers['rpc-presence']({ method: 'session-1:getDirectoryTree' }, callback);

        expect(io.in).toHaveBeenCalledWith('rpc:user-1:session-1:getDirectoryTree');
        expect(callback).toHaveBeenCalledWith({ ok: true, available: true });
    });

    it('rejects calls beyond the per-socket in-flight budget before lookup', async () => {
        const handlers: Record<string, Function> = {};
        const releases: Array<() => void> = [];
        const target = {
            id: 'target-socket',
            timeout: vi.fn(() => target),
            emitWithAck: vi.fn(() => new Promise((resolve) => releases.push(() => resolve({ ok: true })))),
        };
        const fetchSockets = vi.fn(async () => [target]);
        const socket = {
            id: 'caller-socket',
            on: vi.fn((event: string, handler: Function) => { handlers[event] = handler; }),
            emit: vi.fn(),
            join: vi.fn(),
            leave: vi.fn(),
        };
        const io = {
            in: vi.fn(() => ({ timeout: vi.fn(() => ({ fetchSockets })) })),
        };
        rpcHandler('user-1', socket as any, io as any);
        const callbacks = Array.from({ length: 9 }, () => vi.fn());

        const calls = callbacks.map((callback) => handlers['rpc-call']({ method: 'machine-1:readFile', params: {} }, callback));
        await Promise.resolve();
        await Promise.resolve();
        const ninthBeforeRelease = callbacks[8].mock.calls[0]?.[0];
        releases.forEach((release) => release());
        await Promise.all(calls);

        expect(ninthBeforeRelease).toEqual({ ok: false, error: 'Too many in-flight RPC calls' });
        expect(fetchSockets).toHaveBeenCalledTimes(8);
    });

    it.each(['user-scoped', undefined])('rejects session control RPCs without a device identity (clientType=%s)', async (clientType) => {
        const handlers: Record<string, Function> = {};
        const target = {
            id: 'target-socket',
            timeout: vi.fn(() => target),
            emitWithAck: vi.fn(async () => ({ ok: true })),
        };
        const fetchSockets = vi.fn(async () => [target]);
        const socket = {
            id: 'caller-socket',
            data: { clientType },
            on: vi.fn((event: string, handler: Function) => { handlers[event] = handler; }),
            emit: vi.fn(),
            join: vi.fn(),
            leave: vi.fn(),
        };
        const io = {
            in: vi.fn(() => ({ timeout: vi.fn(() => ({ fetchSockets })) })),
        };
        rpcHandler('user-1', socket as any, io as any);

        const callback = vi.fn();
        await handlers['rpc-call']({ method: 'session-1:bash', params: { command: 'pwd' } }, callback);

        expect(callback).toHaveBeenCalledWith({ ok: false, error: 'Session control requires a device identity' });
        expect(io.in).not.toHaveBeenCalled();
    });
});

function harness(data: Record<string, unknown> = {}, sharedIo?: any) {
    const handlers: Record<string, Function> = {};
    const target = { id: 'runner', timeout: vi.fn(() => target), emitWithAck: vi.fn(async () => 'encrypted') };
    const fetchSockets = vi.fn(async () => [target]);
    const io = sharedIo ?? { in: vi.fn(() => ({ timeout: vi.fn(() => ({ fetchSockets })) })) };
    const socket = { id: 'caller', data, on: vi.fn((event, handler) => { handlers[event] = handler; }), emit: vi.fn(), join: vi.fn(), leave: vi.fn() };
    rpcHandler('account', socket as any, io);
    return { handlers, socket, io, target, fetchSockets };
}

describe('RPC registration authority and quotas', () => {
    it.each([
        [{ clientType: 'user-scoped', machineId: 'm' }, 'm:rpc-v2:exec'],
        [{ machineId: 'm' }, 'm:readFile'],
        [{ clientType: 'machine-scoped', machineId: 'm' }, 'other:readFile'],
        [{ clientType: 'session-scoped', sessionId: 's', machineId: 'm' }, 'm:readFile'],
        [{ clientType: 'machine-scoped', machineId: 'm' }, 'm:rpc-v2:unknown'],
        [{ clientType: 'machine-scoped', machineId: 'm' }, 'm:exec'],
        [{ clientType: 'machine-scoped', machineId: 'm:bad' }, 'm:bad:readFile'],
    ])('rejects registration and removal outside handshake scope: %j / %s', async (data, method) => {
        const h = harness(data);
        await h.handlers['rpc-register']({ method });
        await h.handlers['rpc-unregister']({ method });
        expect(h.socket.join).not.toHaveBeenCalled();
        expect(h.socket.leave).not.toHaveBeenCalled();
        expect(h.socket.emit).toHaveBeenCalledWith('rpc-error', expect.objectContaining({ type: 'register' }));
    });

    it.each(['machine-scoped', 'session-scoped'])('registers legitimate %s encrypted and legacy read routes idempotently', async clientType => {
        const h = harness({ clientType, machineId: 'scope', sessionId: 'scope' });
        for (const method of ['scope:rpc-v2:exec', 'scope:readFile']) {
            await h.handlers['rpc-register']({ method });
            await h.handlers['rpc-register']({ method });
            await h.handlers['rpc-unregister']({ method });
        }
        expect(h.socket.join).toHaveBeenCalledTimes(2);
        expect(h.socket.leave).toHaveBeenCalledTimes(2);
    });

    it('bounds account room allocations and restores capacity after unregister/disconnect', async () => {
        const first = harness({ clientType: 'machine-scoped', machineId: 'm0' });
        const clients = [first];
        for (let i = 0; i < 1024; i++) {
            const h = i === 0 ? first : harness({ clientType: 'machine-scoped', machineId: `m${i}` }, first.io);
            clients[i] = h;
            await h.handlers['rpc-register']({ method: `m${i}:readFile` });
        }
        const next = harness({ clientType: 'machine-scoped', machineId: 'next' }, first.io);
        await next.handlers['rpc-register']({ method: 'next:readFile' });
        expect(next.socket.join).not.toHaveBeenCalled();
        await first.handlers['rpc-unregister']({ method: 'm0:readFile' });
        await next.handlers['rpc-register']({ method: 'next:readFile' });
        expect(next.socket.join).toHaveBeenCalledTimes(1);
        next.handlers.disconnect();
        await first.handlers['rpc-register']({ method: 'm0:readFile' });
        expect(first.socket.join).toHaveBeenCalledTimes(2);
        for (const h of clients) h.handlers.disconnect();
    });

    it('rejects ambiguous execution instead of choosing an arbitrary runner', async () => {
        const h = harness();
        h.fetchSockets.mockResolvedValue([h.target, { ...h.target, id: 'other' }]);
        const callback = vi.fn();
        await h.handlers['rpc-call']({ method: 'm:readFile' }, callback);
        expect(callback).toHaveBeenCalledWith({ ok: false, error: 'RPC target is ambiguous' });
        expect(h.target.emitWithAck).not.toHaveBeenCalled();
    });

    it('recognizes control methods inside v2 routes', async () => {
        const h = harness();
        const callback = vi.fn();
        await h.handlers['rpc-call']({ method: 's:rpc-v2:bash' }, callback);
        expect(callback).toHaveBeenCalledWith({ ok: false, error: 'Session control requires a device identity' });
        expect(h.fetchSockets).not.toHaveBeenCalled();
    });
});


describe('RPC dispatch authorization after room lookup', () => {
    it('refuses dispatch when control changes while waiting for a target', async () => {
        vi.mocked(canControlSession).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
        const h = harness({ clientType: 'user-scoped', deviceId: 'd' });
        const callback = vi.fn();
        await h.handlers['rpc-call']({ method: 's:rpc-v2:bash' }, callback);
        expect(callback).toHaveBeenCalledWith({ ok: false, error: 'Session control is held by another device' });
        expect(h.target.emitWithAck).not.toHaveBeenCalled();
    });

    it.each(['user-scoped', undefined])('dispatches authorized session control (%s)', async clientType => {
        vi.mocked(canControlSession).mockResolvedValue(true);
        const h = harness({ clientType, deviceId: 'd' });
        const callback = vi.fn();
        await h.handlers['rpc-call']({ method: 's:rpc-v2:bash', params: 'ciphertext' }, callback);
        expect(callback).toHaveBeenCalledWith({ ok: true, result: 'encrypted' });
        expect(h.target.emitWithAck).toHaveBeenCalledWith('rpc-request', { method: 's:rpc-v2:bash', params: 'ciphertext' });
    });

    it('dispatches legitimate machine scope that is not a session', async () => {
        vi.mocked(db.session.findFirst).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
        const h = harness({ clientType: 'user-scoped', deviceId: 'd' });
        const callback = vi.fn();
        await h.handlers['rpc-call']({ method: 'm:rpc-v2:bash' }, callback);
        expect(callback).toHaveBeenCalledWith({ ok: true, result: 'encrypted' });
    });
});

it('releases failed joins and cleans joins finishing after disconnect', async () => {
    const h = harness({ clientType: 'machine-scoped', machineId: 'm' });
    h.socket.join.mockImplementationOnce(() => { throw new Error('adapter failed'); });
    await h.handlers['rpc-register']({ method: 'm:readFile' });
    await h.handlers['rpc-register']({ method: 'm:readFile' });
    expect(h.socket.join).toHaveBeenCalledTimes(2);
    await h.handlers['rpc-unregister']({ method: 'm:readFile' });
    let finishJoin!: () => void;
    h.socket.join.mockImplementationOnce(() => new Promise<void>(resolve => { finishJoin = resolve; }));
    const pending = h.handlers['rpc-register']({ method: 'm:readFile' });
    await Promise.resolve();
    h.handlers.disconnect();
    finishJoin();
    await pending;
    expect(h.socket.leave).toHaveBeenCalledTimes(2);
    await h.handlers['rpc-register']({ method: 'm:readFile' });
    expect(h.socket.join).toHaveBeenCalledTimes(3);
});

it('reconciles a re-registration while leave is pending', async () => {
    const h = harness({ clientType: 'machine-scoped', machineId: 'm' });
    await h.handlers['rpc-register']({ method: 'm:readFile' });
    let finishLeave!: () => void;
    h.socket.leave.mockImplementationOnce(() => new Promise<void>(resolve => { finishLeave = resolve; }));
    const unregister = h.handlers['rpc-unregister']({ method: 'm:readFile' });
    await Promise.resolve();
    const register = h.handlers['rpc-register']({ method: 'm:readFile' });
    finishLeave();
    await Promise.all([unregister, register]);
    expect(h.socket.join).toHaveBeenCalledTimes(2);
    expect(h.socket.emit).toHaveBeenCalledWith('rpc-error', expect.objectContaining({ type: 'unregister', superseded: true }));
    expect(h.socket.emit).toHaveBeenLastCalledWith('rpc-registered', { method: 'm:readFile' });
});

it('honors unregister received while join is pending without requiring a retry', async () => {
    const h = harness({ clientType: 'machine-scoped', machineId: 'm' });
    let finishJoin!: () => void;
    h.socket.join.mockImplementationOnce(() => new Promise<void>(resolve => { finishJoin = resolve; }));
    const register = h.handlers['rpc-register']({ method: 'm:readFile' });
    await Promise.resolve();
    const unregister = h.handlers['rpc-unregister']({ method: 'm:readFile' });
    finishJoin();
    await Promise.all([register, unregister]);
    expect(h.socket.leave).toHaveBeenCalledTimes(1);
    expect(h.socket.emit).toHaveBeenCalledWith('rpc-error', expect.objectContaining({ type: 'register', superseded: true }));
    expect(h.socket.emit).toHaveBeenLastCalledWith('rpc-unregistered', { method: 'm:readFile' });
});


it('does not retry a failed leave in a busy loop and permits an explicit retry', async () => {
    const h = harness({ clientType: 'machine-scoped', machineId: 'm' });
    await h.handlers['rpc-register']({ method: 'm:readFile' });
    h.socket.leave.mockImplementationOnce(() => { throw new Error('leave failed'); });
    await h.handlers['rpc-unregister']({ method: 'm:readFile' });
    expect(h.socket.leave).toHaveBeenCalledTimes(1);
    expect(h.socket.emit).toHaveBeenLastCalledWith('rpc-error', expect.objectContaining({ type: 'unregister', error: 'Internal error' }));
    await h.handlers['rpc-unregister']({ method: 'm:readFile' });
    expect(h.socket.leave).toHaveBeenCalledTimes(2);
    expect(h.socket.emit).toHaveBeenLastCalledWith('rpc-unregistered', { method: 'm:readFile' });
});

describe('RPC dispatch during partial outages', () => {
    const call = { method: 'm:rpc-v2:spawn-agenthub-session', params: 'encrypted' };

    it('reports unknown presence when the adapter cannot query the room', async () => {
        const h = harness();
        h.fetchSockets.mockRejectedValueOnce(new Error('adapter timeout'));
        const reply = vi.fn();
        await h.handlers['rpc-presence'](call, reply);
        expect(reply).toHaveBeenCalledWith(expect.objectContaining({ ok: false }));
    });

    it('does not start a delayed mutation after the caller has disconnected', async () => {
        const h = harness();
        h.fetchSockets.mockImplementationOnce(async () => {
            h.handlers.disconnect();
            return [h.target];
        });
        await h.handlers['rpc-call'](call, vi.fn());
        expect(h.target.emitWithAck).not.toHaveBeenCalled();
    });

    it('keeps waiting for the original result across unknown presence polls', async () => {
        vi.useFakeTimers();
        try {
            const h = harness();
            h.fetchSockets.mockResolvedValueOnce([h.target]).mockRejectedValue(new Error('adapter timeout'));
            h.target.emitWithAck.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve('ack'), 7000)));
            const reply = vi.fn();
            const pending = h.handlers['rpc-call'](call, reply);
            await vi.advanceTimersByTimeAsync(7100);
            await pending;
            expect(reply).toHaveBeenCalledWith({ ok: true, result: 'ack' });
            expect(h.target.emitWithAck).toHaveBeenCalledOnce();
        } finally { vi.useRealTimers(); }
    });

    it('still aborts on two confirmed misses of the exact target', async () => {
        vi.useFakeTimers();
        try {
            const h = harness();
            h.fetchSockets.mockResolvedValueOnce([h.target]).mockResolvedValue([{ ...h.target, id: 'replacement' }]);
            h.target.emitWithAck.mockImplementationOnce(() => new Promise(() => {}));
            const reply = vi.fn();
            const pending = h.handlers['rpc-call'](call, reply);
            await vi.advanceTimersByTimeAsync(4100);
            await pending;
            expect(reply).toHaveBeenCalledWith({ ok: false, error: 'RPC target disconnected' });
            expect(h.target.emitWithAck).toHaveBeenCalledOnce();
        } finally { vi.useRealTimers(); }
    });
});

it.each([
    ['spawn-agenthub-session', 100_000],
    ['resume-agenthub-session', 100_000],
    ['desktop-session-claim', 100_000],
    ['desktop-session-preview', 30_000],
    ['getDirectoryTree', 30_000],
] as const)('applies the runner-specific acknowledgement budget to %s', async (method, timeout) => {
    const h = harness();
    await h.handlers['rpc-call']({ method: 'm:rpc-v2:' + method }, vi.fn());
    expect(h.target.timeout).toHaveBeenCalledWith(timeout);
});

it('retires every presence timer as soon as an RPC settles', async () => {
    vi.useFakeTimers();
    try {
        const h = harness();
        const callback = vi.fn();
        for (let i = 0; i < 250; i++) {
            await h.handlers['rpc-call']({ method: 'm:readFile' }, callback);
        }
        expect(h.target.emitWithAck).toHaveBeenCalledTimes(250);
        expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
});

it('retains the two-poll disconnect check when a different runner replaces the target', async () => {
    vi.useFakeTimers();
    try {
        const h = harness();
        const callback = vi.fn();
        h.target.emitWithAck.mockImplementation(() => new Promise<string>(() => {}));
        h.fetchSockets.mockResolvedValueOnce([h.target]).mockResolvedValue([{ ...h.target, id:'next' }]);
        const call = h.handlers['rpc-call']({ method:'m:readFile' }, callback);
        await vi.advanceTimersByTimeAsync(3999);
        expect(callback).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await call;
        expect(callback).toHaveBeenCalledExactlyOnceWith({ ok:false, error:'RPC target disconnected' });
        expect(h.target.emitWithAck).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
});
