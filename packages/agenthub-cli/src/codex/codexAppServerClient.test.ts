import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SandboxConfig } from '@/persistence';

const {
    mockExecSync,
    mockInitializeSandbox,
    mockWrapForMcpTransport,
    mockSandboxCleanup,
    mockSpawn,
} = vi.hoisted(() => ({
    mockExecSync: vi.fn(),
    mockInitializeSandbox: vi.fn(),
    mockWrapForMcpTransport: vi.fn(),
    mockSandboxCleanup: vi.fn(),
    mockSpawn: vi.fn(),
}));

vi.mock('node:child_process', () => ({
    exec: (_cmd: string, _opts: unknown, done: Function) => done(null, mockExecSync()),
    spawn: mockSpawn,
}));

vi.mock('cross-spawn', () => ({
    spawn: mockSpawn,
}));

vi.mock('@/sandbox/manager', () => ({
    initializeSandbox: mockInitializeSandbox,
    wrapForMcpTransport: mockWrapForMcpTransport,
}));

vi.mock('@/ui/logger', () => ({
    logger: {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
    },
}));

vi.mock('../package.json', () => ({
    default: { version: '0.0.1-test' },
}));

type MockRpcMessage = {
    id?: number;
    method?: string;
    params?: any;
    result?: any;
};

function pushJsonLine(stdout: NodeJS.ReadableStream & { push: (chunk: string) => void }, payload: unknown) {
    stdout.push(JSON.stringify(payload) + '\n');
}

// Mock child process with stdin/stdout/stderr
function createMockProcess(opts?: {
    pid?: number;
    initializeDelayMs?: number;
    onRequest?: (msg: MockRpcMessage, stdout: NodeJS.ReadableStream & { push: (chunk: string) => void }) => void;
}) {
    const { Readable, Writable } = require('stream');
    const initializeDelayMs = opts?.initializeDelayMs ?? 5;
    const stdin = new Writable({ write: (_: any, __: any, cb: () => void) => cb() });
    const stdout = new Readable({ read() {} });
    const stderr = new Readable({ read() {} });
    const proc = Object.assign(new (require('events').EventEmitter)(), {
        stdin,
        stdout,
        stderr,
        pid: opts?.pid ?? 12345,
        kill: vi.fn(),
    });
    // Send initialize response immediately when stdin is written to
    const origWrite = stdin.write.bind(stdin);
    stdin.write = (data: any, ...args: any[]) => {
        try {
            const msg = JSON.parse(typeof data === 'string' ? data : data.toString());
            if (msg.method === 'initialize' && msg.id != null) {
                // Send response on next tick
                setTimeout(() => {
                    pushJsonLine(stdout, { id: msg.id, result: { userAgent: 'test' } });
                }, initializeDelayMs);
            }
            opts?.onRequest?.(msg, stdout);
        } catch {}
        return origWrite(data, ...args);
    };
    return proc;
}

async function waitFor(predicate: () => boolean, timeoutMs: number = 1000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() >= deadline) {
            throw new Error(`Timed out after ${timeoutMs}ms`);
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

const sandboxConfig: SandboxConfig = {
    enabled: true,
    workspaceRoot: '~/projects',
    sessionIsolation: 'workspace',
    customWritePaths: [],
    denyReadPaths: ['~/.ssh'],
    extraWritePaths: ['/tmp'],
    denyWritePaths: ['.env'],
    networkMode: 'allowed',
    allowedDomains: [],
    deniedDomains: [],
    allowLocalBinding: true,
};

describe('CodexAppServerClient sandbox integration', () => {
    const originalRustLog = process.env.RUST_LOG;

    beforeEach(() => {
        vi.clearAllMocks();
        process.env.RUST_LOG = originalRustLog;
        mockExecSync.mockReturnValue('codex-cli 0.107.0');
        mockInitializeSandbox.mockResolvedValue(mockSandboxCleanup);
        mockWrapForMcpTransport.mockResolvedValue({ command: 'sh', args: ['-c', 'wrapped codex app-server'] });
        mockSpawn.mockImplementation(() => createMockProcess());
    });

    it('waits for the terminal event after ten minutes by default', async () => {
        const { CodexAppServerClient } = await import('./codexAppServerClient');
        const client = new CodexAppServerClient();
        vi.spyOn(client as any, 'sendTurn').mockResolvedValue(undefined);
        vi.useFakeTimers();
        try {
            const result = client.sendTurnAndWait('long task');
            await vi.advanceTimersByTimeAsync(601_000);
            expect((client as any).pendingTurnCompletion).toBeTruthy();
            (client as any).resolvePendingTurn(false);
            await expect(result).resolves.toMatchObject({ aborted: false });
        } finally {
            vi.useRealTimers();
        }
    });

    it('returns a timeout reason when a turn never reaches a terminal event', async () => {
        const proc = createMockProcess({
            onRequest: (msg, stdout) => {
                if (msg.method === 'thread/start' && msg.id != null) {
                    setTimeout(() => pushJsonLine(stdout, {
                        id: msg.id,
                        result: { thread: { id: 'thread-timeout-1' } },
                    }), 0);
                }
                if (msg.method === 'turn/start' && msg.id != null) {
                    setTimeout(() => pushJsonLine(stdout, {
                        id: msg.id,
                        result: { turn: { id: 'turn-timeout-1' } },
                    }), 0);
                }
            },
        });
        mockSpawn.mockImplementationOnce(() => proc);

        const { CodexAppServerClient } = await import('./codexAppServerClient');
        const client = new CodexAppServerClient();
        await client.connect();
        await client.startThread({ model: 'gpt-test', cwd: '/tmp/project' });

        await expect(client.sendTurnAndWait('never completes', { turnTimeoutMs: 1 }))
            .resolves.toEqual({ aborted: true, reason: 'timeout' });
        await client.disconnect();
    });

    it('shares a single process across 16 concurrent connects', async () => {
        const { CodexAppServerClient } = await import('./codexAppServerClient');
        const client = new CodexAppServerClient();
        await Promise.all(Array.from({length: 16}, () => client.connect()));
        expect(mockSpawn).toHaveBeenCalledOnce();
        await client.disconnect();
    });

    it('does not start a late process when cancelled during the version probe', async () => {
        const { CodexAppServerClient } = await import('./codexAppServerClient');
        const client = new CodexAppServerClient();
        const pending = client.connect();
        await client.disconnect();
        await expect(pending).rejects.toThrow();
        expect(mockSpawn).not.toHaveBeenCalled();
        await client.connect();
        expect(mockSpawn).toHaveBeenCalledOnce();
        await client.disconnect();
    });

    it('releases a late sandbox without spawning if shutdown won', async () => {
        const { CodexAppServerClient } = await import('./codexAppServerClient');
        let finish!: () => void;
        mockInitializeSandbox.mockImplementationOnce(() =>
            new Promise(resolve => { finish = () => resolve(mockSandboxCleanup); }));
        const client = new CodexAppServerClient({ enabled: true } as SandboxConfig);
        const pending = client.connect();
        await vi.waitFor(() => expect(mockInitializeSandbox).toHaveBeenCalledOnce());
        await client.disconnect();
        finish();
        await expect(pending).rejects.toThrow();
        expect(mockSandboxCleanup).toHaveBeenCalledOnce();
        expect(mockSpawn).not.toHaveBeenCalled();
    });

    it('cleans up the spawned process when initialize handshake fails', async () => {
        const proc = createMockProcess({ pid: 2602 });
        mockSpawn.mockImplementationOnce(() => proc);
        const { CodexAppServerClient } = await import('./codexAppServerClient');
        const client = new CodexAppServerClient();
        const error = new Error('initialize failed');
        (client as any).request = vi.fn().mockRejectedValue(error);

        await expect(client.connect()).rejects.toBe(error);
        expect(proc.kill).toHaveBeenCalled();
        expect((client as any).process).toBeNull();
        expect((client as any).readline).toBeNull();
    });

    it('cancels a pending approval when the turn timeout closes the turn', async () => {
        const responses: MockRpcMessage[] = [];
        let releaseApproval: (() => void) | undefined;
        const proc = createMockProcess({
            onRequest: (msg, stdout) => {
                if (msg.id != null && msg.method === undefined && msg.result !== undefined) {
                    responses.push(msg);
                }
                if (msg.method === 'thread/start' && msg.id != null) {
                    setTimeout(() => pushJsonLine(stdout, {
                        id: msg.id,
                        result: { thread: { id: 'thread-approval-timeout' } },
                    }), 0);
                }
                if (msg.method === 'turn/start' && msg.id != null) {
                    setTimeout(() => {
                        pushJsonLine(stdout, {
                            id: msg.id,
                            result: { turn: { id: 'turn-approval-timeout' } },
                        });
                        pushJsonLine(stdout, {
                            id: 77,
                            method: 'item/commandExecution/requestApproval',
                            params: { itemId: 'approval-77', command: 'rm -rf /tmp/demo' },
                        });
                    }, 0);
                }
            },
        });
        mockSpawn.mockImplementationOnce(() => proc);

        const { CodexAppServerClient } = await import('./codexAppServerClient');
        const client = new CodexAppServerClient();
        client.setApprovalHandler(() => new Promise((resolve) => {
            releaseApproval = () => resolve('approved');
        }));
        await client.connect();
        await client.startThread({ model: 'gpt-test', cwd: '/tmp/project' });

        await expect(client.sendTurnAndWait('wait for approval', { turnTimeoutMs: 10 }))
            .resolves.toEqual({ aborted: true, reason: 'timeout' });
        await waitFor(() => responses.some((response) => response.id === 77));
        releaseApproval?.();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(responses.filter((response) => response.id === 77)).toHaveLength(1);
        expect(responses.find((response) => response.id === 77)?.result).toEqual({ decision: 'cancel' });
        await client.disconnect();
    });

    it('clears local thread state so the next prompt starts a fresh thread', async () => {
        const requests: MockRpcMessage[] = [];
        let nextThreadNumber = 1;
        const proc = createMockProcess({
            pid: 2601,
            onRequest: (msg, stdout) => {
                requests.push(msg);
                if (msg.method === 'thread/start' && msg.id != null) {
                    const threadId = `thread-${nextThreadNumber++}`;
                    setTimeout(() => pushJsonLine(stdout, {
                        id: msg.id,
                        result: {
                            thread: { id: threadId, path: `/tmp/${threadId}` },
                            model: 'gpt-test',
                            modelProvider: 'openai',
                            cwd: '/tmp/project',
                            approvalPolicy: 'on-request',
                            sandbox: { type: 'readOnly' },
                            reasoningEffort: null,
                        },
                    }), 0);
                }
            },
        });
        mockSpawn.mockImplementation(() => proc);
        const { CodexAppServerClient } = await import('./codexAppServerClient');
        const client = new CodexAppServerClient();

        await client.connect();
        await client.startThread({ model: 'gpt-test', cwd: '/tmp/project' });
        expect(client.threadId).toBe('thread-1');

        client.clearThreadState();
        expect(client.threadId).toBeNull();
        expect(client.turnId).toBeNull();
        expect(client.hasActiveThread()).toBe(false);

        await client.startThread({ model: 'gpt-test', cwd: '/tmp/project' });
        expect(client.threadId).toBe('thread-2');
        expect(requests.filter((message) => message.method === 'thread/start')).toHaveLength(2);
        await client.disconnect();
    });

    it('bounds completed turn deduplication memory while keeping the newest turns', async () => {
        const { CodexAppServerClient } = await import('./codexAppServerClient');
        const client = new CodexAppServerClient();
        const eventHandler = vi.fn();
        client.setEventHandler(eventHandler);

        for (let index = 0; index < 1100; index += 1) {
            (client as any).emitRawTurnCompletion(`turn-${index}`, 'completed', null, 'test');
        }

        const completedTurnIds = (client as any).completedTurnIds as Set<string>;
        expect(completedTurnIds.size).toBeLessThanOrEqual(1024);
        expect(completedTurnIds.has('turn-1099')).toBe(true);
        expect(completedTurnIds.has('turn-0')).toBe(false);
    });

    afterAll(() => {
        process.env.RUST_LOG = originalRustLog;
    });

    it('wraps transport when sandbox is enabled', async () => {
        // Dynamic import to ensure mocks are applied
        const { CodexAppServerClient } = await import('./codexAppServerClient');
        const client = new CodexAppServerClient(sandboxConfig);

        await client.connect();

        expect(mockInitializeSandbox).toHaveBeenCalledWith(sandboxConfig, process.cwd());
        expect(mockWrapForMcpTransport).toHaveBeenCalledWith('codex', ['app-server', '--listen', 'stdio://']);
        expect(mockSpawn).toHaveBeenCalledWith(
            'sh',
            ['-c', 'wrapped codex app-server'],
            expect.objectContaining({
                env: expect.objectContaining({
                    CODEX_SANDBOX: 'seatbelt',
                    RUST_LOG: expect.stringContaining('codex_core::rollout::list=off'),
                }),
            }),
        );
        expect(client.sandboxEnabled).toBe(true);

        await client.disconnect();
    });

    it('falls back to non-sandbox transport when sandbox initialization fails', async () => {
        mockInitializeSandbox.mockRejectedValue(new Error('sandbox init failed'));
        const { CodexAppServerClient } = await import('./codexAppServerClient');
        const client = new CodexAppServerClient(sandboxConfig);

        await client.connect();

        expect(mockWrapForMcpTransport).not.toHaveBeenCalled();
        expect(mockSpawn).toHaveBeenCalledWith(
            'codex',
            ['app-server', '--listen', 'stdio://'],
            expect.objectContaining({
                env: expect.objectContaining({
                    RUST_LOG: expect.stringContaining('codex_core::rollout::list=off'),
                }),
            }),
        );
        expect(client.sandboxEnabled).toBe(false);

        await client.disconnect();
    });

    it('resets sandbox on disconnect', async () => {
        const { CodexAppServerClient } = await import('./codexAppServerClient');
        const client = new CodexAppServerClient(sandboxConfig);

        await client.connect();
        await client.disconnect();

        expect(mockSandboxCleanup).toHaveBeenCalledTimes(1);
        expect(client.sandboxEnabled).toBe(false);
    });

    it('lists every visible model page from the Codex runtime catalog', async () => {
        const requests: MockRpcMessage[] = [];
        mockSpawn.mockImplementationOnce(() => createMockProcess({
            onRequest: (msg, stdout) => {
                if (msg.method !== 'model/list' || msg.id == null) return;
                requests.push(msg);
                const cursor = msg.params?.cursor ?? null;
                setTimeout(() => pushJsonLine(stdout, {
                    id: msg.id,
                    result: cursor === null ? {
                        data: [{
                            id: 'model-a', model: 'model-a', displayName: 'Model A', description: 'A',
                            hidden: false, isDefault: true,
                            supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Balanced' }],
                            defaultReasoningEffort: 'medium', serviceTiers: [],
                        }],
                        nextCursor: 'page-2',
                    } : {
                        data: [{
                            id: 'model-b', model: 'model-b', displayName: 'Model B', description: 'B',
                            hidden: false, isDefault: false,
                            supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'Deep' }],
                            defaultReasoningEffort: 'high',
                            serviceTiers: [{ id: 'fast', name: 'Fast', description: 'Faster responses' }],
                        }],
                        nextCursor: null,
                    },
                }), 0);
            },
        }));
        const { CodexAppServerClient } = await import('./codexAppServerClient');
        const client = new CodexAppServerClient();

        await client.connect();
        await expect(client.listModels()).resolves.toEqual([
            expect.objectContaining({ model: 'model-a', isDefault: true }),
            expect.objectContaining({
                model: 'model-b',
                serviceTiers: [{ id: 'fast', name: 'Fast', description: 'Faster responses' }],
            }),
        ]);
        expect(requests.map((request) => request.params)).toEqual([
            { cursor: null, limit: 100, includeHidden: false },
            { cursor: 'page-2', limit: 100, includeHidden: false },
        ]);
        await client.disconnect();
    });

    it('notifies the runner when app-server exits unexpectedly while idle', async () => {
        const proc = createMockProcess({ pid: 1901 });
        mockSpawn.mockImplementationOnce(() => proc);

        const { CodexAppServerClient } = await import('./codexAppServerClient');
        const client = new CodexAppServerClient();
        const fatalHandler = vi.fn();
        client.setFatalErrorHandler(fatalHandler);

        await client.connect();
        proc.emit('exit', 137, 'SIGKILL');

        await waitFor(() => fatalHandler.mock.calls.length === 1);
        expect(fatalHandler).toHaveBeenCalledWith(
            expect.objectContaining({
                message: 'Codex process exited (code=137, signal=SIGKILL)',
            }),
        );
    });

    it('resolves an active turn and notifies the runner when app-server exits', async () => {
        const proc = createMockProcess({
            pid: 1902,
            onRequest: (msg, stdout) => {
                if (msg.method === 'thread/start' && msg.id != null) {
                    setTimeout(() => pushJsonLine(stdout, {
                        id: msg.id,
                        result: {
                            thread: { id: 'thread-fatal-1', path: '/tmp/thread-fatal-1' },
                            model: 'gpt-test',
                            modelProvider: 'openai',
                            cwd: '/tmp/project',
                            approvalPolicy: 'on-request',
                            sandbox: { type: 'readOnly' },
                            reasoningEffort: null,
                        },
                    }), 0);
                }
                if (msg.method === 'turn/start' && msg.id != null) {
                    setTimeout(() => {
                        pushJsonLine(stdout, {
                            id: msg.id,
                            result: { turn: { id: 'turn-fatal-1', items: [], status: 'inProgress', error: null } },
                        });
                        pushJsonLine(stdout, {
                            method: 'turn/started',
                            params: {
                                threadId: 'thread-fatal-1',
                                turn: { id: 'turn-fatal-1', items: [], status: 'inProgress', error: null },
                            },
                        });
                    }, 0);
                }
            },
        });
        mockSpawn.mockImplementationOnce(() => proc);

        const { CodexAppServerClient } = await import('./codexAppServerClient');
        const client = new CodexAppServerClient();
        const fatalHandler = vi.fn();
        client.setFatalErrorHandler(fatalHandler);

        await client.connect();
        await client.startThread({
            model: 'gpt-test',
            cwd: '/tmp/project',
            approvalPolicy: 'on-request',
            sandbox: 'read-only',
        });
        const pendingTurn = client.sendTurnAndWait('wait for fatal', { turnTimeoutMs: 5000 });

        await waitFor(() => client.hasSteerableActiveTurn());
        proc.emit('exit', 137, 'SIGKILL');

        await expect(pendingTurn).resolves.toEqual({ aborted: true, reason: 'backend-failure' });
        await waitFor(() => fatalHandler.mock.calls.length === 1);
        expect(fatalHandler).toHaveBeenCalledWith(
            expect.objectContaining({ message: 'Codex process exited (code=137, signal=SIGKILL)' }),
        );
    });

    it('appends rollout log filter to existing RUST_LOG', async () => {
        process.env.RUST_LOG = 'info,codex_core=warn';
        const { CodexAppServerClient } = await import('./codexAppServerClient');
        const client = new CodexAppServerClient(sandboxConfig);

        await client.connect();

        expect(mockSpawn).toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            expect.objectContaining({
                env: expect.objectContaining({
                    RUST_LOG: 'info,codex_core=warn,codex_core::rollout::list=off',
                }),
            }),
        );

        await client.disconnect();
    });

    it('ignores stale process exit during reconnect initialize', async () => {
        const proc1 = createMockProcess({ pid: 1001, initializeDelayMs: 5 });
        const proc2 = createMockProcess({ pid: 1002, initializeDelayMs: 50 });
        mockSpawn
            .mockImplementationOnce(() => proc1)
            .mockImplementationOnce(() => proc2);

        const { CodexAppServerClient } = await import('./codexAppServerClient');
        const client = new CodexAppServerClient();

        await client.connect();
        await client.disconnect();

        const reconnect = client.connect();
        setTimeout(() => {
            proc1.emit('exit', 0, null);
        }, 10);

        await expect(reconnect).resolves.toBeUndefined();
        await client.disconnect();
    });

    it('reconnects and resumes the same thread after forced restart timeout', async () => {
        const firstProcessRequests: MockRpcMessage[] = [];
        const secondProcessRequests: MockRpcMessage[] = [];
        type CapturedEvent = { type: string; [key: string]: unknown };

        const proc1 = createMockProcess({
            pid: 2001,
            onRequest: (msg, stdout) => {
                firstProcessRequests.push(msg);

                if (msg.method === 'thread/start' && msg.id != null) {
                    setTimeout(() => {
                        pushJsonLine(stdout, {
                            id: msg.id,
                            result: {
                                thread: { id: 'thread-1', path: '/tmp/thread-1' },
                                model: 'gpt-test',
                                modelProvider: 'openai',
                                cwd: '/tmp/project',
                                approvalPolicy: 'on-request',
                                sandbox: { type: 'readOnly' },
                                reasoningEffort: null,
                            },
                        });
                    }, 0);
                }

                if (msg.method === 'turn/start' && msg.id != null) {
                    setTimeout(() => {
                        pushJsonLine(stdout, { id: msg.id, result: {} });
                        pushJsonLine(stdout, {
                            method: 'codex/event',
                            params: { msg: { type: 'task_started', turn_id: 'turn-1' } },
                        });
                    }, 0);
                }

                if (msg.method === 'turn/interrupt' && msg.id != null) {
                    setTimeout(() => {
                        pushJsonLine(stdout, { id: msg.id, result: { abortReason: 'interrupted' } });
                    }, 0);
                }
            },
        });

        const proc2 = createMockProcess({
            pid: 2002,
            onRequest: (msg, stdout) => {
                secondProcessRequests.push(msg);

                if (msg.method === 'thread/resume' && msg.id != null) {
                    setTimeout(() => {
                        pushJsonLine(stdout, {
                            id: msg.id,
                            result: {
                                thread: { id: 'thread-1', path: '/tmp/thread-1' },
                                turns: [{
                                    id: 'turn-1',
                                    status: 'completed',
                                    completedAt: 200,
                                    items: [{
                                        type: 'agentMessage',
                                        id: 'agent-recovered-1',
                                        text: 'recovered answer',
                                        phase: 'final_answer',
                                    }],
                                }],
                                model: 'gpt-test',
                                modelProvider: 'openai',
                                cwd: '/tmp/project',
                                approvalPolicy: 'on-request',
                                sandbox: { type: 'readOnly' },
                                reasoningEffort: null,
                            },
                        });
                    }, 0);
                }

                if (msg.method === 'thread/read' && msg.id != null) {
                    setTimeout(() => {
                        pushJsonLine(stdout, {
                            id: msg.id,
                            result: {
                                thread: {
                                    id: 'thread-1',
                                    turns: [{
                                        id: 'turn-1',
                                        status: 'completed',
                                        completedAt: 200,
                                        items: [{
                                            type: 'agentMessage',
                                            id: 'agent-recovered-1',
                                            text: 'recovered answer',
                                            phase: 'final_answer',
                                        }],
                                    }],
                                },
                            },
                        });
                    }, 0);
                }

                if (msg.method === 'turn/start' && msg.id != null) {
                    setTimeout(() => {
                        pushJsonLine(stdout, { id: msg.id, result: {} });
                        pushJsonLine(stdout, {
                            method: 'codex/event',
                            params: { msg: { type: 'task_started', turn_id: 'turn-2' } },
                        });
                        pushJsonLine(stdout, {
                            method: 'codex/event',
                            params: { msg: { type: 'task_complete', turn_id: 'turn-2' } },
                        });
                    }, 0);
                }
            },
        });

        mockSpawn
            .mockImplementationOnce(() => proc1)
            .mockImplementationOnce(() => proc2);

        const { CodexAppServerClient } = await import('./codexAppServerClient');
        const client = new CodexAppServerClient();
        const events: CapturedEvent[] = [];
        client.setEventHandler((msg) => {
            events.push(msg as CapturedEvent);
        });

        await client.connect();
        await client.startThread({
            model: 'gpt-test',
            cwd: '/tmp/project',
            approvalPolicy: 'on-request',
            sandbox: 'read-only',
        });

        const pendingTurn = client.sendTurnAndWait('hang forever', { turnTimeoutMs: 5000 });
        await waitFor(() => firstProcessRequests.some((msg) => msg.method === 'turn/start'));

        const abortResult = await client.abortTurnWithFallback({
            gracePeriodMs: 1,
            forceRestartOnTimeout: true,
        });

        await expect(pendingTurn).resolves.toEqual({ aborted: true, reason: 'interrupt' });
        expect(abortResult).toEqual({
            hadActiveTurn: true,
            aborted: true,
            forcedRestart: true,
            resumedThread: true,
        });
        expect(events).not.toContainEqual(expect.objectContaining({
            type: 'turn_aborted',
            turn_id: 'turn-1',
        }));
        expect(events).toContainEqual(expect.objectContaining({
            type: 'agent_message',
            turn_id: 'turn-1',
            item_id: 'agent-recovered-1',
            message: 'recovered answer',
            phase: 'final_answer',
        }));
        expect(events).toContainEqual(expect.objectContaining({
            type: 'task_complete',
            turn_id: 'turn-1',
            status: 'completed',
        }));

        const resumeRequest = secondProcessRequests.find((msg) => msg.method === 'thread/resume');
        expect(resumeRequest?.params).toEqual(expect.objectContaining({
            threadId: 'thread-1',
            model: 'gpt-test',
            cwd: '/tmp/project',
            approvalPolicy: 'on-request',
            sandbox: 'read-only',
            persistExtendedHistory: true,
        }));
        expect(client.threadId).toBe('thread-1');

        await expect(client.sendTurnAndWait('follow up after reconnect')).resolves.toEqual({ aborted: false });

        await client.disconnect();
    });

    it('steers an active turn with mobile guidance instead of starting another turn', async () => {
        const requests: MockRpcMessage[] = [];
        const proc = createMockProcess({
            pid: 2501,
            onRequest: (msg, stdout) => {
                requests.push(msg);

                if (msg.method === 'thread/start' && msg.id != null) {
                    setTimeout(() => {
                        pushJsonLine(stdout, {
                            id: msg.id,
                            result: {
                                thread: { id: 'thread-steer-1', path: '/tmp/thread-steer-1' },
                                model: 'gpt-test',
                                modelProvider: 'openai',
                                cwd: '/tmp/project',
                                approvalPolicy: 'on-request',
                                sandbox: { type: 'readOnly' },
                                reasoningEffort: null,
                            },
                        });
                    }, 0);
                }

                if (msg.method === 'turn/start' && msg.id != null) {
                    setTimeout(() => {
                        pushJsonLine(stdout, {
                            id: msg.id,
                            result: {
                                turn: { id: 'turn-steer-1', items: [], status: 'inProgress', error: null },
                            },
                        });
                        pushJsonLine(stdout, {
                            method: 'turn/started',
                            params: {
                                threadId: 'thread-steer-1',
                                turn: { id: 'turn-steer-1', items: [], status: 'inProgress', error: null },
                            },
                        });
                    }, 0);
                }

                if (msg.method === 'turn/steer' && msg.id != null) {
                    setTimeout(() => {
                        pushJsonLine(stdout, { id: msg.id, result: { turnId: 'turn-steer-1' } });
                        pushJsonLine(stdout, {
                            method: 'item/started',
                            params: {
                                threadId: 'thread-steer-1',
                                turnId: 'turn-steer-1',
                                item: {
                                    type: 'userMessage',
                                    id: 'steered-user-message',
                                    clientId: 'local-guidance-1',
                                    content: [{ type: 'text', text: 'Actually focus on failing tests first.' }],
                                },
                            },
                        });
                        pushJsonLine(stdout, {
                            method: 'turn/completed',
                            params: {
                                threadId: 'thread-steer-1',
                                turn: { id: 'turn-steer-1', items: [], status: 'completed', error: null },
                            },
                        });
                    }, 0);
                }
            },
        });
        mockSpawn.mockImplementationOnce(() => proc);

        const { CodexAppServerClient } = await import('./codexAppServerClient');
        const client = new CodexAppServerClient();

        await client.connect();
        await client.startThread({
            model: 'gpt-test',
            cwd: '/tmp/project',
            approvalPolicy: 'on-request',
            sandbox: 'read-only',
        });

        const pendingTurn = client.sendTurnAndWait('start a long task', { turnTimeoutMs: 5000 });
        await waitFor(() => requests.some((msg) => msg.method === 'turn/start'));
        await waitFor(() => client.hasSteerableActiveTurn());

        await expect(client.steerActiveTurn('Actually focus on failing tests first.', {
            clientUserMessageId: 'local-guidance-1',
        })).resolves.toEqual({ steered: true, turnId: 'turn-steer-1' });

        await expect(pendingTurn).resolves.toEqual({ aborted: false });

        const steerRequest = requests.find((msg) => msg.method === 'turn/steer');
        expect(steerRequest?.params).toEqual({
            threadId: 'thread-steer-1',
            expectedTurnId: 'turn-steer-1',
            clientUserMessageId: 'local-guidance-1',
            input: [{ type: 'text', text: 'Actually focus on failing tests first.' }],
        });
        expect(requests.filter((msg) => msg.method === 'turn/start')).toHaveLength(1);

        await client.disconnect();
    });

    it('maps raw item notifications into legacy events and deduplicates turn completion', async () => {
        const requests: MockRpcMessage[] = [];
        const proc = createMockProcess({
            pid: 3001,
            onRequest: (msg, stdout) => {
                requests.push(msg);

                if (msg.method === 'thread/start' && msg.id != null) {
                    setTimeout(() => {
                        pushJsonLine(stdout, {
                            id: msg.id,
                            result: {
                                thread: { id: 'thread-raw-1', path: '/tmp/thread-raw-1' },
                                model: 'gpt-test',
                                modelProvider: 'openai',
                                cwd: '/tmp/project',
                                approvalPolicy: 'never',
                                sandbox: { type: 'dangerFullAccess' },
                                reasoningEffort: null,
                            },
                        });
                    }, 0);
                }

                if (msg.method === 'turn/start' && msg.id != null) {
                    setTimeout(() => {
                        pushJsonLine(stdout, {
                            id: msg.id,
                            result: {
                                turn: { id: 'turn-raw-1', items: [], status: 'inProgress', error: null },
                            },
                        });
                        pushJsonLine(stdout, {
                            method: 'thread/status/changed',
                            params: { threadId: 'thread-raw-1', status: { type: 'active', activeFlags: [] } },
                        });
                        pushJsonLine(stdout, {
                            method: 'turn/started',
                            params: {
                                threadId: 'thread-raw-1',
                                turn: { id: 'turn-raw-1', items: [], status: 'inProgress', error: null },
                            },
                        });
                        pushJsonLine(stdout, {
                            method: 'item/started',
                            params: {
                                threadId: 'thread-raw-1',
                                turnId: 'turn-raw-1',
                                item: {
                                    type: 'commandExecution',
                                    id: 'call-1',
                                    command: '/bin/zsh -lc pwd',
                                    cwd: '/tmp/project',
                                    status: 'inProgress',
                                },
                            },
                        });
                        pushJsonLine(stdout, {
                            method: 'item/completed',
                            params: {
                                threadId: 'thread-raw-1',
                                turnId: 'turn-raw-1',
                                item: {
                                    type: 'commandExecution',
                                    id: 'call-1',
                                    command: '/bin/zsh -lc pwd',
                                    cwd: '/tmp/project',
                                    aggregatedOutput: '/tmp/project\n',
                                    exitCode: 0,
                                    durationMs: 1,
                                    status: 'completed',
                                },
                            },
                        });
                        pushJsonLine(stdout, {
                            method: 'item/completed',
                            params: {
                                threadId: 'thread-raw-1',
                                turnId: 'turn-raw-1',
                                item: {
                                    type: 'agentMessage',
                                    id: 'msg-1',
                                    text: 'done',
                                    phase: 'final_answer',
                                },
                            },
                        });
                        pushJsonLine(stdout, {
                            method: 'thread/status/changed',
                            params: { threadId: 'thread-raw-1', status: { type: 'idle' } },
                        });
                        pushJsonLine(stdout, {
                            method: 'turn/completed',
                            params: {
                                threadId: 'thread-raw-1',
                                turn: { id: 'turn-raw-1', items: [], status: 'completed', error: null },
                            },
                        });
                    }, 0);
                }
            },
        });

        mockSpawn.mockImplementation(() => proc);

        const { CodexAppServerClient } = await import('./codexAppServerClient');
        const client = new CodexAppServerClient();
        const events: Array<Record<string, unknown>> = [];
        client.setEventHandler((msg) => {
            events.push(msg as Record<string, unknown>);
        });

        await client.connect();
        await client.startThread({
            model: 'gpt-test',
            cwd: '/tmp/project',
            approvalPolicy: 'never',
            sandbox: 'danger-full-access',
        });

        await expect(client.sendTurnAndWait('run pwd')).resolves.toEqual({ aborted: false });

        expect(events).toEqual(expect.arrayContaining([
            expect.objectContaining({ type: 'task_started', turn_id: 'turn-raw-1' }),
            expect.objectContaining({ type: 'exec_command_begin', callId: 'call-1' }),
            expect.objectContaining({ type: 'exec_command_end', callId: 'call-1', output: '/tmp/project\n' }),
            expect.objectContaining({ type: 'agent_message', message: 'done' }),
        ]));
        expect(events.filter((event) => event.type === 'task_complete')).toHaveLength(1);

        await client.disconnect();
    });

    it('processes raw item notifications after a legacy event in a mixed protocol stream', async () => {
        const { CodexAppServerClient } = await import('./codexAppServerClient');
        const client = new CodexAppServerClient();
        const events: any[] = [];
        client.setEventHandler((event) => events.push(event));

        (client as any).handleNotification('codex/event', {
            msg: { type: 'task_started', turn_id: 'mixed-turn-1' },
        });
        (client as any).handleNotification('item/started', {
            item: {
                type: 'commandExecution',
                id: 'mixed-call-1',
                command: 'pwd',
                cwd: '/tmp/project',
            },
        });

        expect(events).toContainEqual({ type: 'task_started', turn_id: 'mixed-turn-1' });
        expect(events).toContainEqual({
            type: 'exec_command_begin',
            call_id: 'mixed-call-1',
            callId: 'mixed-call-1',
            command: 'pwd',
            cwd: '/tmp/project',
            description: 'pwd',
        });
    });

    it('sends per-turn model and execution policy overrides on an active thread', async () => {
        const requests: MockRpcMessage[] = [];
        let turnCount = 0;
        const proc = createMockProcess({
            pid: 3008,
            onRequest: (msg, stdout) => {
                requests.push(msg);

                if (msg.method === 'thread/start' && msg.id != null) {
                    setTimeout(() => {
                        pushJsonLine(stdout, {
                            id: msg.id,
                            result: {
                                thread: { id: 'thread-dynamic-policy', path: '/tmp/thread-dynamic-policy' },
                                model: 'gpt-initial',
                                modelProvider: 'openai',
                                cwd: '/tmp/project',
                                approvalPolicy: 'untrusted',
                                sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
                                reasoningEffort: null,
                            },
                        });
                    }, 0);
                }

                if (msg.method === 'turn/start' && msg.id != null) {
                    turnCount += 1;
                    const turnId = `turn-dynamic-policy-${turnCount}`;
                    setTimeout(() => {
                        pushJsonLine(stdout, {
                            id: msg.id,
                            result: {
                                turn: { id: turnId, items: [], status: 'inProgress', error: null },
                            },
                        });
                        pushJsonLine(stdout, {
                            method: 'turn/started',
                            params: {
                                threadId: 'thread-dynamic-policy',
                                turn: { id: turnId, items: [], status: 'inProgress', error: null },
                            },
                        });
                        pushJsonLine(stdout, {
                            method: 'turn/completed',
                            params: {
                                threadId: 'thread-dynamic-policy',
                                turn: { id: turnId, items: [], status: 'completed', error: null },
                            },
                        });
                    }, 0);
                }
            },
        });

        mockSpawn.mockImplementation(() => proc);

        const { CodexAppServerClient } = await import('./codexAppServerClient');
        const client = new CodexAppServerClient();

        await client.connect();
        await client.startThread({
            model: 'gpt-initial',
            cwd: '/tmp/project',
            approvalPolicy: 'untrusted',
            sandbox: 'workspace-write',
        });

        await expect(client.sendTurnAndWait('first turn')).resolves.toEqual({ aborted: false });
        await expect(client.sendTurnAndWait('second turn', {
            clientUserMessageId: 'client-user-message-2',
            model: 'gpt-switched',
            approvalPolicy: 'never',
            sandbox: 'danger-full-access',
            extraInputItems: [{ type: 'localImage', path: '/tmp/private-image.png' }],
        })).resolves.toEqual({ aborted: false });

        const turnRequests = requests.filter((msg) => msg.method === 'turn/start');
        expect(turnRequests).toHaveLength(2);
        expect(turnRequests[0].params).not.toMatchObject({
            model: 'gpt-switched',
            approvalPolicy: 'never',
        });
        expect(turnRequests[1].params).toMatchObject({
            threadId: 'thread-dynamic-policy',
            model: 'gpt-switched',
            approvalPolicy: 'never',
            sandboxPolicy: { type: 'dangerFullAccess' },
            clientUserMessageId: 'client-user-message-2',
            input: [
                { type: 'text', text: 'second turn' },
                { type: 'localImage', path: '/tmp/private-image.png' },
            ],
        });

        await client.disconnect();
    });

    it('maps raw file change items into legacy patch events', async () => {
        const proc = createMockProcess({
            pid: 3003,
            onRequest: (msg, stdout) => {
                if (msg.method === 'thread/read') {
                    pushJsonLine(stdout,{id:msg.id,result:{thread:{id:'thread-raw-3',turns:[
                        {id:'turn-raw-3',status:'completed',items:[]},
                    ]}}});
                }
                if (msg.method === 'thread/start' && msg.id != null) {
                    setTimeout(() => {
                        pushJsonLine(stdout, {
                            id: msg.id,
                            result: {
                                thread: { id: 'thread-raw-3', path: '/tmp/thread-raw-3' },
                                model: 'gpt-test',
                                modelProvider: 'openai',
                                cwd: '/tmp/project',
                                approvalPolicy: 'never',
                                sandbox: { type: 'dangerFullAccess' },
                                reasoningEffort: null,
                            },
                        });
                    }, 0);
                }

                if (msg.method === 'turn/start' && msg.id != null) {
                    setTimeout(() => {
                        pushJsonLine(stdout, {
                            id: msg.id,
                            result: {
                                turn: { id: 'turn-raw-3', items: [], status: 'inProgress', error: null },
                            },
                        });
                        pushJsonLine(stdout, {
                            method: 'turn/started',
                            params: {
                                threadId: 'thread-raw-3',
                                turn: { id: 'turn-raw-3', items: [], status: 'inProgress', error: null },
                            },
                        });
                        pushJsonLine(stdout, {
                            method: 'item/started',
                            params: {
                                threadId: 'thread-raw-3',
                                turnId: 'turn-raw-3',
                                item: {
                                    type: 'fileChange',
                                    id: 'patch-1',
                                    status: 'inProgress',
                                    changes: [{
                                        path: 'README.md',
                                        kind: { type: 'update', move_path: null },
                                        diff: '@@ -1 +1 @@',
                                    }],
                                },
                            },
                        });
                        pushJsonLine(stdout, {
                            method: 'item/completed',
                            params: {
                                threadId: 'thread-raw-3',
                                turnId: 'turn-raw-3',
                                item: {
                                    type: 'fileChange',
                                    id: 'patch-1',
                                    status: 'completed',
                                    changes: [{
                                        path: 'README.md',
                                        kind: { type: 'update', move_path: null },
                                        diff: '@@ -1 +1 @@',
                                    }],
                                },
                            },
                        });
                        pushJsonLine(stdout, {
                            method: 'item/completed',
                            params: {
                                threadId: 'thread-raw-3',
                                turnId: 'turn-raw-3',
                                item: {
                                    type: 'agentMessage',
                                    id: 'msg-3',
                                    text: 'patched',
                                    phase: 'final_answer',
                                },
                            },
                        });
                    }, 0);
                }
            },
        });

        mockSpawn.mockImplementation(() => proc);

        const { CodexAppServerClient } = await import('./codexAppServerClient');
        const client = new CodexAppServerClient();
        const events: Array<Record<string, unknown>> = [];
        client.setEventHandler((msg) => {
            events.push(msg as Record<string, unknown>);
        });

        await client.connect();
        await client.startThread({
            model: 'gpt-test',
            cwd: '/tmp/project',
            approvalPolicy: 'never',
            sandbox: 'danger-full-access',
        });

        await expect(client.sendTurnAndWait('patch the file')).resolves.toEqual({ aborted: false });

        expect(events).toEqual(expect.arrayContaining([
            expect.objectContaining({
                type: 'patch_apply_begin',
                callId: 'patch-1',
                changes: {
                    'README.md': {
                        diff: '@@ -1 +1 @@',
                        kind: { type: 'update', move_path: null },
                    },
                },
            }),
            expect.objectContaining({
                type: 'patch_apply_end',
                callId: 'patch-1',
                status: 'completed',
            }),
        ]));

        await client.disconnect();
    });

    it('hydrates v2 file change approvals from raw item metadata', async () => {
        const approvals: Array<Record<string, unknown>> = [];
        const proc = createMockProcess({
            pid: 3004,
            onRequest: (msg, stdout) => {
                if (msg.method === 'thread/start' && msg.id != null) {
                    setTimeout(() => {
                        pushJsonLine(stdout, {
                            id: msg.id,
                            result: {
                                thread: { id: 'thread-raw-4', path: '/tmp/thread-raw-4' },
                                model: 'gpt-test',
                                modelProvider: 'openai',
                                cwd: '/tmp/project',
                                approvalPolicy: 'on-request',
                                sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
                                reasoningEffort: null,
                            },
                        });
                        pushJsonLine(stdout, {
                            method: 'item/started',
                            params: {
                                threadId: 'thread-raw-4',
                                turnId: 'turn-raw-4',
                                item: {
                                    type: 'fileChange',
                                    id: 'patch-approval-1',
                                    status: 'inProgress',
                                    changes: [{
                                        path: 'README.md',
                                        kind: { type: 'update', move_path: null },
                                        diff: '@@ -1 +1 @@',
                                    }],
                                },
                            },
                        });
                        pushJsonLine(stdout, {
                            id: 99,
                            method: 'item/fileChange/requestApproval',
                            params: {
                                threadId: 'thread-raw-4',
                                turnId: 'turn-raw-4',
                                itemId: 'patch-approval-1',
                                reason: null,
                                grantRoot: null,
                            },
                        });
                    }, 0);
                }
            },
        });

        mockSpawn.mockImplementation(() => proc);

        const { CodexAppServerClient } = await import('./codexAppServerClient');
        const client = new CodexAppServerClient();
        client.setApprovalHandler(async (params) => {
            approvals.push(params as Record<string, unknown>);
            return 'approved';
        });

        await client.connect();
        await client.startThread({
            model: 'gpt-test',
            cwd: '/tmp/project',
            approvalPolicy: 'on-request',
            sandbox: 'workspace-write',
        });

        await waitFor(() => approvals.length === 1);

        expect(approvals[0]).toEqual(expect.objectContaining({
            type: 'patch',
            callId: 'patch-approval-1',
            fileChanges: {
                'README.md': {
                    diff: '@@ -1 +1 @@',
                    kind: { type: 'update', move_path: null },
                },
            },
            reason: null,
        }));

        await client.disconnect();
    });

    it('verifies durable completion after final answer when raw turn/completed is missing', async () => {
        const proc = createMockProcess({
            pid: 3002,
            onRequest: (msg, stdout) => {
                if (msg.method === 'thread/read') {
                    pushJsonLine(stdout,{id:msg.id,result:{thread:{id:'thread-raw-2',turns:[
                        {id:'turn-raw-2',status:'completed',items:[]},
                    ]}}});
                }
                if (msg.method === 'thread/start' && msg.id != null) {
                    setTimeout(() => {
                        pushJsonLine(stdout, {
                            id: msg.id,
                            result: {
                                thread: { id: 'thread-raw-2', path: '/tmp/thread-raw-2' },
                                model: 'gpt-test',
                                modelProvider: 'openai',
                                cwd: '/tmp/project',
                                approvalPolicy: 'never',
                                sandbox: { type: 'dangerFullAccess' },
                                reasoningEffort: null,
                            },
                        });
                    }, 0);
                }

                if (msg.method === 'turn/start' && msg.id != null) {
                    setTimeout(() => {
                        pushJsonLine(stdout, {
                            id: msg.id,
                            result: {
                                turn: { id: 'turn-raw-2', items: [], status: 'inProgress', error: null },
                            },
                        });
                        pushJsonLine(stdout, {
                            method: 'turn/started',
                            params: {
                                threadId: 'thread-raw-2',
                                turn: { id: 'turn-raw-2', items: [], status: 'inProgress', error: null },
                            },
                        });
                        pushJsonLine(stdout, {
                            method: 'item/completed',
                            params: {
                                threadId: 'thread-raw-2',
                                turnId: 'turn-raw-2',
                                item: {
                                    type: 'agentMessage',
                                    id: 'msg-2',
                                    text: 'still works',
                                    phase: 'final_answer',
                                },
                            },
                        });
                    }, 0);
                }
            },
        });

        mockSpawn.mockImplementation(() => proc);

        const { CodexAppServerClient } = await import('./codexAppServerClient');
        const client = new CodexAppServerClient();
        const events: Array<Record<string, unknown>> = [];
        client.setEventHandler((msg) => {
            events.push(msg as Record<string, unknown>);
        });

        await client.connect();
        await client.startThread({
            model: 'gpt-test',
            cwd: '/tmp/project',
            approvalPolicy: 'never',
            sandbox: 'danger-full-access',
        });

        await expect(client.sendTurnAndWait('say hi')).resolves.toEqual({ aborted: false });
        expect(events).toEqual(expect.arrayContaining([
            expect.objectContaining({ type: 'task_started', turn_id: 'turn-raw-2' }),
            expect.objectContaining({ type: 'agent_message', message: 'still works' }),
            expect.objectContaining({ type: 'task_complete', turn_id: 'turn-raw-2' }),
        ]));

        await client.disconnect();
    });

    it('responds to MCP elicitation requests with an action payload', async () => {
        const approvals: Array<Record<string, unknown>> = [];
        const requests: MockRpcMessage[] = [];
        const proc = createMockProcess({
            pid: 3007,
            onRequest: (msg, stdout) => {
                requests.push(msg);
                if (msg.method === 'thread/start' && msg.id != null) {
                    setTimeout(() => {
                        pushJsonLine(stdout, {
                            id: msg.id,
                            result: {
                                thread: { id: 'thread-raw-7', path: '/tmp/thread-raw-7' },
                                model: 'gpt-test',
                                modelProvider: 'openai',
                                cwd: '/tmp/project',
                                approvalPolicy: 'on-request',
                                sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
                                reasoningEffort: null,
                            },
                        });
                        pushJsonLine(stdout, {
                            id: 77,
                            method: 'mcpServer/elicitation/request',
                            params: {
                                threadId: 'thread-raw-7',
                                turnId: 'turn-raw-7',
                                serverName: 'agenthub',
                                mode: 'form',
                                _meta: {
                                    codex_approval_kind: 'mcp_tool_call',
                                    tool_title: 'Change Chat Title',
                                    tool_description: 'Change the title of the current chat session',
                                    tool_params: { title: 'Casual Greeting' },
                                },
                                message: 'Allow the agenthub MCP server to run tool "change_title"?',
                                requestedSchema: {
                                    type: 'object',
                                    properties: {},
                                },
                            },
                        });
                    }, 0);
                }
            },
        });

        mockSpawn.mockImplementation(() => proc);

        const { CodexAppServerClient } = await import('./codexAppServerClient');
        const client = new CodexAppServerClient();
        client.setApprovalHandler(async (params) => {
            approvals.push(params as Record<string, unknown>);
            return 'approved';
        });

        await client.connect();
        await client.startThread({
            model: 'gpt-test',
            cwd: '/tmp/project',
            approvalPolicy: 'on-request',
            sandbox: 'workspace-write',
        });

        await waitFor(() => approvals.length === 1);
        await waitFor(() => requests.some((msg) => msg.id === 77 && msg.result?.action === 'accept'));

        expect(approvals[0]).toEqual(expect.objectContaining({
            type: 'mcp',
            callId: 'agenthub:77',
            toolName: 'change_title',
            input: { title: 'Casual Greeting' },
            serverName: 'agenthub',
        }));
        expect(requests).toEqual(expect.arrayContaining([
            expect.objectContaining({
                id: 77,
                result: {
                    action: 'accept',
                    content: {},
                    _meta: null,
                },
            }),
        ]));

        await client.disconnect();
    });
});

it('rejects late raw and legacy completion before resetting a different active turn', async () => {
    const { CodexAppServerClient } = await import('./codexAppServerClient');
    const client = new CodexAppServerClient();
    const emit = vi.fn();
    client.setEventHandler(emit);
    const transport = client as any;
    transport._turnId = 'current';
    transport.handleNotification('turn/completed', { turn: { id: 'old', status: 'completed' } });
    transport.handleNotification('codex/event', { msg: { type: 'task_complete', turn_id: 'old' } });
    expect(client.turnId).toBe('current');
    expect(emit).not.toHaveBeenCalled();
});

it('waits for actual completion of thread compaction and sends no model prompt', async () => {
    const { CodexAppServerClient } = await import('./codexAppServerClient');
    const client = new CodexAppServerClient();
    const transport = client as any;
    transport._threadId = 'thread';
    const request = vi.spyOn(transport, 'request').mockResolvedValue({});
    const result = client.compactThreadAndWait();
    await Promise.resolve();
    expect(request).toHaveBeenCalledWith('thread/compact/start', { threadId: 'thread' });
    transport.handleNotification('turn/started', { turn: { id: 'compact' } });
    transport.handleNotification('turn/completed', { turn: { id: 'compact', status: 'completed' } });
    await expect(result).resolves.toEqual({ aborted: false });
});

it('cancels a pending form exactly once even when an answer arrives late', async () => {
    const { CodexAppServerClient } = await import('./codexAppServerClient');
    const client = new CodexAppServerClient();
    const transport = client as any;
    const respond = vi.spyOn(transport, 'respond').mockImplementation(() => {});
    let finish!: (result: unknown) => void;
    client.userInputHandler = () => new Promise(resolve => { finish = resolve; });
    const pending = transport.handleServerRequest(8, 'item/tool/requestUserInput', { itemId: 'ask', questions: [] });
    transport.cancelPendingApprovals();
    finish({ answers: { q: { answers: ['late'] } } });
    await pending;
    expect(respond).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenCalledWith(8, { answers: {} });
});

it('does not let a late turn/start acknowledgement attach to the next operation', async () => {
    const { CodexAppServerClient } = await import('./codexAppServerClient');
    const client = new CodexAppServerClient() as any;
    client._threadId = 't';
    let acknowledge!: (value: unknown) => void;
    client.request = () => new Promise(resolve => { acknowledge = resolve; });
    const pending = client.sendTurnAndWait('previous');
    client.resolvePendingTurn(true, 'interrupt');
    const next = { turnId: 'next', resolve: vi.fn() };
    client.pendingTurnCompletion = next;
    client._turnId = 'next';
    acknowledge({ turn: { id: 'old' } });
    await pending;
    expect(client._turnId).toBe('next');
    expect(next.turnId).toBe('next');
});

it('rejects overlapping turn and compact operations without replacing the original waiter', async () => {
    const { CodexAppServerClient } = await import('./codexAppServerClient');
    const client = new CodexAppServerClient() as any;
    client._threadId = 't';
    client.request = vi.fn(async () => { throw new Error('unexpected request'); });
    const first = { turnId: 'first', resolve: vi.fn() };
    client.pendingTurnCompletion = first;
    await expect(client.compactThreadAndWait()).rejects.toThrow(/already/);
    expect(client.pendingTurnCompletion).toBe(first);
    expect(client.request).not.toHaveBeenCalled();
});

it('keeps grant scopes separate and only returns the explicitly approved permission subset', async () => {
    const { CodexAppServerClient } = await import('./codexAppServerClient');
    const client = new CodexAppServerClient() as any;
    client._threadId='ours';
    const decision=vi.fn().mockResolvedValueOnce('denied').mockResolvedValueOnce('approved');
    client.setApprovalHandler(decision);
    client.respond=vi.fn();
    const fileSystem={read:['/tmp/work'],write:null};
    await client.handleServerRequest('1','item/permissions/requestApproval',{threadId:'ours',permissions:{network:{enabled:true},fileSystem}});
    expect(decision).toHaveBeenCalledTimes(2);
    expect(client.respond).toHaveBeenCalledWith('1',{scope:'turn',permissions:{fileSystem}});
    await client.handleServerRequest(1,'item/permissions/requestApproval',{threadId:'other',permissions:{network:{enabled:true}}});
    expect(client.respond).toHaveBeenCalledWith(1,{scope:'turn',permissions:{}});
    expect(decision).toHaveBeenCalledTimes(2);
});

it('resolves only the string request and drops its delayed decision after server resolution',async()=>{
    const { CodexAppServerClient }=await import('./codexAppServerClient');
    const client=new CodexAppServerClient() as any;
    client._threadId='t';
    client.respond=vi.fn();
    client.onRequestResolved=vi.fn();
    let finish!:(answer:string)=>void;
    client.setApprovalHandler(vi.fn().mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve})).mockResolvedValue('approved_for_session'));
    const input={threadId:'t',permissions:{network:{enabled:true}}};
    const first=client.handleServerRequest('1','item/permissions/requestApproval',input);
    const second=client.handleServerRequest(1,'item/permissions/requestApproval',input);
    client.handleNotification('serverRequest/resolved',{threadId:'t',requestId:'1'});
    finish('approved');
    await Promise.all([first,second]);
    expect(client.onRequestResolved).toHaveBeenCalledOnce();
    expect(client.respond).toHaveBeenCalledOnce();
    expect(client.respond).toHaveBeenCalledWith(1,{permissions:input.permissions,scope:'session'});
});

it('keeps an automatic native turn interruptible and ignores late or foreign events',async()=>{
    const { CodexAppServerClient }=await import('./codexAppServerClient');
    const client=new CodexAppServerClient() as any;
    client._threadId='t';
    client.runtime={event:vi.fn()};
    const emit=vi.fn();
    client.setEventHandler(emit);
    client.handleNotification('turn/started',{threadId:'t',turn:{id:'auto'}});
    expect(client.hasSteerableActiveTurn()).toBe(true);
    const waiter=client.waitForAutomaticTurns();
    client.handleNotification('turn/started',{threadId:'t',turn:{id:'old'}});
    client.handleNotification('turn/completed',{threadId:'foreign',turn:{id:'auto',status:'completed'}});
    expect(client.turnId).toBe('auto');
    for(let i=0;i<2;i++)client.handleNotification('turn/completed',{threadId:'t',turn:{id:'auto',status:'failed'}});
    await waiter;
    expect(emit.mock.calls.map(([msg])=>msg.type)).toEqual(['task_started','task_complete']);
    expect(emit.mock.calls[1][0].status).toBe('failed');
});

it('reconciles a lost steer reply only with the client ID in that turn',async()=>{
    const { CodexAppServerClient }=await import('./codexAppServerClient');
    const client=new CodexAppServerClient() as any;
    Object.assign(client,{_threadId:'t',_turnId:'a',connected:true,pendingTurnCompletion:{turnId:'a'},
        request:vi.fn().mockRejectedValue(new Error('lost reply')),readThread:vi.fn().mockResolvedValue({thread:{id:'t',
            turns:[{id:'a',items:[{id:'q',type:'userMessage',clientId:'known'}]}]}})});
    await expect(client.steerActiveTurn('one',{clientUserMessageId:'other'})).resolves.toMatchObject({reason:'unconfirmed'});
    await expect(client.steerActiveTurn('two',{clientUserMessageId:'known'})).resolves.toEqual({steered:true,turnId:'a'});
});
