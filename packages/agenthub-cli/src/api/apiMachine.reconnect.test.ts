import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiMachineClient } from './apiMachine';

const {
    mockIo,
    mockBackoff,
} = vi.hoisted(() => ({
    mockIo: vi.fn(),
    mockBackoff: vi.fn(async <T>(callback: () => Promise<T>) => callback()),
}));

vi.mock('socket.io-client', () => ({
    io: mockIo,
}));

vi.mock('@/configuration', () => ({
    configuration: {
        serverUrl: 'https://server.test',
        currentCliVersion: '1.0.3',
        agentHubHomeDir: '/tmp/agenthub-api-machine-reconnect-test',
    },
}));

vi.mock('@/ui/logger', () => ({
    logger: {
        debug: vi.fn(),
        debugLargeJson: vi.fn(),
    },
}));

vi.mock('@/utils/time', () => ({
    backoff: mockBackoff,
}));

vi.mock('@/modules/common/registerCommonHandlers', () => ({
    registerCommonHandlers: vi.fn(),
}));

vi.mock('@/utils/detectCLI', () => ({
    detectCLIAvailability: vi.fn(async () => ({
        claude: false,
        codex: false,
        detectedAt: 0,
    })),
}));

vi.mock('@/resume/localAgentHubAgentAuth', () => ({
    detectResumeSupport: vi.fn(async () => ({
        rpcAvailable: false,
        requiresSameMachine: true,
        requiresAgentHubAgentAuth: true,
        agenthubAgentAuthenticated: false,
        detectedAt: 0,
    })),
}));

vi.mock('@/claude/officialSessions', () => ({
    listOfficialClaudeSessionsForMachine: vi.fn(async () => []),
}));

vi.mock('@/codex/officialSessions', () => ({
    listOfficialCodexThreadsForMachine: vi.fn(async () => []),
    listOfficialCodexThreadStatesForMachine: vi.fn(async () => []),
}));

type SocketHandler = (...args: any[]) => void;
type SocketHandlers = Record<string, SocketHandler[]>;

function makeMachine() {
    return {
        id: 'machine-1',
        encryptionKey: new Uint8Array(32),
        encryptionVariant: 'legacy' as const,
        metadata: {
            host: 'localhost',
            platform: 'linux',
            agentHubCliVersion: '1.0.3',
            homeDir: '/home/user',
            agentHubHomeDir: '/home/user/.agenthub',
            agentHubLibDir: '/home/user/.agenthub/lib',
        },
        metadataVersion: 0,
        daemonState: {
            status: 'running',
            pid: 123,
            httpPort: 456,
            startedAt: 1,
        },
        daemonStateVersion: 0,
    };
}

describe('ApiMachineClient reconnect handling', () => {
    let socketHandlers: SocketHandlers;
    let mockSocket: any;

    const emitSocketEvent = (event: string, ...args: any[]) => {
        const handlers = socketHandlers[event] || [];
        handlers.forEach((handler) => handler(...args));
    };

    beforeEach(() => {
        vi.clearAllMocks();
        socketHandlers = {};
        mockSocket = {
            connected: false,
            connect: vi.fn(),
            on: vi.fn((event: string, handler: SocketHandler) => {
                if (!socketHandlers[event]) {
                    socketHandlers[event] = [];
                }
                socketHandlers[event].push(handler);
            }),
            emit: vi.fn(),
            emitWithAck: vi.fn(async (_event, data) => ({ ...data, result: 'success', version: 1 })),
            timeout: vi.fn(() => ({
                emitWithAck: vi.fn(async () => ({ ok: true })),
            })),
            close: vi.fn(),
            io: {
                off: vi.fn(),
                on: vi.fn(),
            },
        };
        mockIo.mockReturnValue(mockSocket);
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('waits for a single registration, retries transient failure and then opens the socket', async () => {
        vi.useFakeTimers();
        let finish!: (value: null) => void;
        const register = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
            .mockResolvedValue(makeMachine());
        const client = new ApiMachineClient('token', makeMachine(), register);
        client.connect();
        expect(mockIo).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ autoConnect: false }));
        await vi.advanceTimersByTimeAsync(10000);
        expect(register).toHaveBeenCalledOnce();
        expect(mockSocket.connect).not.toHaveBeenCalled();
        finish(null);
        await vi.advanceTimersByTimeAsync(2100);
        expect(register).toHaveBeenCalledTimes(2);
        expect(mockSocket.connect).toHaveBeenCalledOnce();
        client.shutdown();
    });

    it('cancels registration during shutdown and ignores a late success', async () => {
        vi.useFakeTimers();
        let finish!: (value: ReturnType<typeof makeMachine>) => void;
        const register = vi.fn((_signal: AbortSignal) =>
            new Promise<ReturnType<typeof makeMachine>>(resolve => { finish = resolve; }));
        const client = new ApiMachineClient('token', makeMachine(), register);
        client.connect();
        await vi.advanceTimersByTimeAsync(1100);
        client.shutdown();
        expect(register.mock.calls[0][0].aborted).toBe(true);
        finish(makeMachine());
        await vi.advanceTimersByTimeAsync(6000);
        expect(mockSocket.connect).not.toHaveBeenCalled();
    });

    it('pauses registration on rejection and resumes after credential rotation', async () => {
        vi.useFakeTimers();
        const register = vi.fn().mockResolvedValueOnce('rejected').mockResolvedValue(makeMachine());
        const client = new ApiMachineClient('token', makeMachine(), register);
        mockSocket.disconnect = vi.fn();
        client.connect();
        await vi.advanceTimersByTimeAsync(30000);
        expect(register).toHaveBeenCalledOnce();
        expect(client.transportHealth()).toBe('auth-rejected');
        expect(mockSocket.connect).not.toHaveBeenCalled();
        client.replaceToken('renewed');
        await vi.advanceTimersByTimeAsync(1000);
        expect(mockSocket.connect).toHaveBeenCalledOnce();
        client.shutdown();
    });

    it('ignores stale metadata from both a delayed acknowledgement and a server replay', async () => {
        const machine = { ...makeMachine(), metadataVersion: 5 };
        const client = new ApiMachineClient('token', machine);
        client.connect();
        const emitWithAck = vi.fn(async () => ({ result: 'success', version: 4, metadata: 'stale' }));
        mockSocket.timeout.mockReturnValue({ emitWithAck });
        await client.updateMachineMetadata(() => machine.metadata);
        expect(mockSocket.timeout).toHaveBeenCalledWith(10000);
        emitSocketEvent('update', { body: { t: 'update-machine', machineId: machine.id,
            metadata: { version: 3, value: 'older' } } });
        expect(machine.metadataVersion).toBe(5);
        expect(machine.metadata.host).toBe('localhost');
        client.shutdown();
    });

    it('starts smart reconnect after initial socket connection errors', async () => {
        vi.useFakeTimers();
        const client = new ApiMachineClient('token', makeMachine());
        client.connect();

        emitSocketEvent('connect_error', new Error('timeout'));
        await vi.advanceTimersByTimeAsync(1_000);

        expect(mockSocket.connect).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(3_000);
        expect(mockSocket.connect).toHaveBeenCalledTimes(2);
    });

    it('does not reconnect after shutdown disconnects the socket', async () => {
        vi.useFakeTimers();
        const client = new ApiMachineClient('token', makeMachine());
        client.connect();

        client.shutdown();
        emitSocketEvent('disconnect', 'io client disconnect');
        await vi.advanceTimersByTimeAsync(4_000);

        expect(mockSocket.connect).not.toHaveBeenCalled();
    });

    function connectedMachine(probe: () => Promise<void>) {
        vi.useFakeTimers();
        const client = new ApiMachineClient('token', makeMachine());
        client.connect();
        mockSocket.connected = true;
        mockSocket.volatile = { emit: vi.fn() };
        mockSocket.disconnect = vi.fn(() => {
            mockSocket.connected = false;
            emitSocketEvent('disconnect', 'io client disconnect');
        });
        mockSocket.timeout.mockReturnValue({ emitWithAck: vi.fn(async (event) =>
            event === 'ping' ? probe() : { result: 'success', version: -1 }) });
        emitSocketEvent('connect');
        return client;
    }

    it('reconnects once after two unanswered probes on a silently broken socket', async () => {
        const probe = vi.fn(() => new Promise<void>((_, reject) =>
            setTimeout(() => reject(new Error('timeout')), 5000)));
        const client = connectedMachine(probe);
        const terminate = vi.fn();
        mockSocket.io.engine = {transport:{name:'websocket', ws:{terminate}}};
        await vi.advanceTimersByTimeAsync(29999);
        expect(terminate).not.toHaveBeenCalled();
        expect(mockSocket.disconnect).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1001);
        expect(probe).toHaveBeenCalledTimes(2);
        expect(terminate).toHaveBeenCalledOnce();
        expect(mockSocket.disconnect).toHaveBeenCalledOnce();
        expect(mockSocket.connect).toHaveBeenCalledOnce();
        client.shutdown();
    });

    it('uses engine heartbeats without extra healthy traffic and retires old probes', async () => {
        const probe = vi.fn().mockRejectedValueOnce(new Error('lost')).mockResolvedValue(undefined);
        const client = connectedMachine(probe);
        const heartbeat = mockSocket.io.on.mock.calls.find(([event]: string[]) => event === 'ping')[1];
        for (let i = 0; i < 240; i++) {
            await vi.advanceTimersByTimeAsync(15000);
            heartbeat();
        }
        expect(probe).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(20000);
        expect(probe).toHaveBeenCalledTimes(2);
        expect(mockSocket.disconnect).not.toHaveBeenCalled();
        client.shutdown();
        expect(mockSocket.io.off).toHaveBeenCalledWith('ping', heartbeat);
        await vi.advanceTimersByTimeAsync(120000);
        expect(probe).toHaveBeenCalledTimes(2);
    });

    it('cannot disconnect the replacement connection on a late failure', async () => {
        let fail!: (err: Error) => void;
        const probe = vi.fn(() => new Promise<void>((_, reject) => { fail = reject; }));
        const client = connectedMachine(probe);
        await vi.advanceTimersByTimeAsync(20000);
        emitSocketEvent('disconnect', 'transport close');
        emitSocketEvent('connect');
        fail(new Error('late'));
        await vi.advanceTimersByTimeAsync(1);
        expect(probe).toHaveBeenCalledOnce();
        expect(mockSocket.disconnect).not.toHaveBeenCalled();
        client.shutdown();
    });

    it('does not apply an old socket state acknowledgement after reconnect', async () => {
        const machine = makeMachine();
        const client = new ApiMachineClient('token', machine);
        client.connect();
        let finish!: () => void;
        mockSocket.timeout.mockReturnValue({ emitWithAck: vi.fn((_event, data) =>
            new Promise(resolve => { finish = () => resolve({ ...data, result: 'success', version: 9 }); })) });
        const pending = client.updateDaemonState(() => machine.daemonState);
        emitSocketEvent('disconnect', 'transport close');
        finish();
        await pending;
        expect(machine.daemonStateVersion).toBe(0);
        client.shutdown();
    });

    it('discards a stale socket after suspend and reconnects once', async () => {
        vi.useFakeTimers();
        const client = new ApiMachineClient('token', makeMachine());
        client.connect();
        mockSocket.connected = true;
        mockSocket.disconnect = vi.fn(() => {
            mockSocket.connected = false;
            emitSocketEvent('disconnect', 'io client disconnect');
        });
        mockSocket.volatile = { emit: vi.fn() };
        emitSocketEvent('connect');
        vi.setSystemTime(Date.now() + 120000);
        await vi.advanceTimersByTimeAsync(21000);
        expect(mockSocket.disconnect).toHaveBeenCalledOnce();
        expect(mockSocket.connect).toHaveBeenCalledOnce();
        client.shutdown();
    });

    it('cancels a scheduled network retry when authentication is rejected', async () => {
        vi.useFakeTimers();
        const client = new ApiMachineClient('token', makeMachine());
        client.connect();
        emitSocketEvent('connect_error', new Error('timeout'));
        emitSocketEvent('connect_error', new Error('Unauthorized'));
        await vi.advanceTimersByTimeAsync(5000);
        expect(mockSocket.connect).not.toHaveBeenCalled();
    });

    it('does not retry an authentication failure as a network outage', async () => {
        vi.useFakeTimers();
        const client = new ApiMachineClient('expired-token', makeMachine());
        client.connect();

        emitSocketEvent('connect_error', new Error('Invalid authentication token'));
        await vi.advanceTimersByTimeAsync(10_000);

        expect(mockSocket.connect).not.toHaveBeenCalled();
    });
});
