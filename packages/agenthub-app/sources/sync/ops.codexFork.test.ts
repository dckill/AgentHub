import { beforeEach, describe, expect, it, vi } from 'vitest';

const { machineRPC, refreshSessions, generation } = vi.hoisted(() => ({
    generation: vi.fn(() => 1),
    machineRPC: vi.fn(),
    refreshSessions: vi.fn(),
}));

vi.mock('./apiSocket', () => ({
    apiSocket: { machineRPC },
    getAgentHubClientId: () => 'web/test',
}));
vi.mock('./serverConfig', () => ({ getServerUrl: () => 'https://server.test' }));

vi.mock('./sync', () => ({
    sync: { getAccountGeneration: generation, refreshSessions, getCredentials: vi.fn(() => null) },
}));

describe('codex fork ops', () => {
    beforeEach(() => {
        generation.mockReturnValue(1);
        machineRPC.mockReset();
        refreshSessions.mockReset();
    });

    const source = { kind: 'codex' as const, sessionId: 's', machineId: 'm', directory: '/repo', codexThreadId: 't' };

    it('prevents a spawn after the account changed during a fork', async () => {
        const { forkAndSpawn } = await import('./ops');
        machineRPC.mockImplementationOnce(async () => {
            generation.mockReturnValue(2);
            return { type: 'success', newCodexThreadId: 'child' };
        });
        expect((await forkAndSpawn(source)).type).toBe('error');
        expect(machineRPC).toHaveBeenCalledOnce();
    });

    it('coalesces repeated taps while keeping different forks and side chats independent', async () => {
        const { forkAndSpawn, spawnSideChat } = await import('./ops');
        let counter = 0;
        machineRPC.mockImplementation(async (_, method) => method === 'spawn-agenthub-session'
            ? { type: 'success', sessionId: String(++counter) }
            : { type: 'success', newCodexThreadId: 'child' });
        const results = await Promise.all([forkAndSpawn(source), forkAndSpawn(source), spawnSideChat(source),
            forkAndSpawn(source, { cutAfterItemId: 'other' })]);
        expect(results[0]).toEqual(results[1]);
        expect(counter).toBe(3);
        await forkAndSpawn(source);
        expect(counter).toBe(4);
    });

    it('forks a full Codex thread and spawns a Codex session resumed to the new thread', async () => {
        machineRPC.mockImplementation(async (_machineId: string, method: string) => {
            if (method === 'codex-fork-thread') {
                return { type: 'success', newCodexThreadId: 'thread-forked' };
            }
            if (method === 'spawn-agenthub-session') {
                return { type: 'success', sessionId: 'agenthub-forked' };
            }
            throw new Error(`unexpected method ${method}`);
        });

        const { forkAndSpawn } = await import('./ops');
        const result = await forkAndSpawn({
            kind: 'codex',
            sessionId: 'agenthub-source',
            machineId: 'machine-1',
            directory: '/tmp/project',
            codexThreadId: 'thread-source',
        });

        expect(result).toEqual({ type: 'success', sessionId: 'agenthub-forked' });
        expect(machineRPC).toHaveBeenNthCalledWith(
            1,
            'machine-1',
            'codex-fork-thread',
            { directory: '/tmp/project', codexThreadId: 'thread-source' },
        );
        expect(machineRPC).toHaveBeenNthCalledWith(
            2,
            'machine-1',
            'spawn-agenthub-session',
            expect.objectContaining({
                agent: 'codex',
                directory: '/tmp/project',
                resumeCodexThreadId: 'thread-forked',
                parentSessionId: 'agenthub-source',
            }),
        );
        expect(refreshSessions).toHaveBeenCalledTimes(1);
    });

    it('duplicates a Codex thread from a selected user item before spawning', async () => {
        machineRPC.mockImplementation(async (_machineId: string, method: string) => {
            if (method === 'codex-duplicate-thread') {
                return { type: 'success', newCodexThreadId: 'thread-cut' };
            }
            if (method === 'spawn-agenthub-session') {
                return { type: 'success', sessionId: 'agenthub-cut' };
            }
            throw new Error(`unexpected method ${method}`);
        });

        const { forkAndSpawn } = await import('./ops');
        const result = await forkAndSpawn({
            kind: 'codex',
            sessionId: 'agenthub-source',
            machineId: 'machine-1',
            directory: '/tmp/project',
            codexThreadId: 'thread-source',
        }, {
            cutAfterItemId: 'user-item-2',
            forkedFromMessageId: 'message-2',
        });

        expect(result).toEqual({ type: 'success', sessionId: 'agenthub-cut' });
        expect(machineRPC).toHaveBeenNthCalledWith(
            1,
            'machine-1',
            'codex-duplicate-thread',
            { directory: '/tmp/project', codexThreadId: 'thread-source', cutAfterItemId: 'user-item-2' },
        );
        expect(machineRPC).toHaveBeenNthCalledWith(
            2,
            'machine-1',
            'spawn-agenthub-session',
            expect.objectContaining({
                agent: 'codex',
                resumeCodexThreadId: 'thread-cut',
                forkedFromMessageId: 'message-2',
            }),
        );
    });
});
