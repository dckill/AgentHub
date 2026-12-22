import { expect, it, vi } from 'vitest';
import { apiSocket } from './apiSocket';
import { listOfficialCodexThreads } from './officialThreads';
vi.mock('./apiSocket', () => ({ apiSocket: { machineRPC: vi.fn() } }));

it('downloads a complete desktop snapshot and rejects a repeated cursor', async () => {
    const rpc = vi.mocked(apiSocket.machineRPC);
    const row = { id: 'one', machineId: 'pc', cwd: '/repo', title: 'A', updatedAt: 1, archived: false };
    rpc.mockResolvedValueOnce({ type: 'success', threads: [row], nextCursor: 'two' }).mockResolvedValueOnce({
        type: 'success',
        threads: [{ ...row, id: 'two' }],
    });
    const result = await listOfficialCodexThreads('pc', { paths: ['/repo'] });
    expect(result.map((r) => r.id)).toEqual(['one', 'two']);
    rpc.mockResolvedValue({ type: 'success', threads: [], nextCursor: 'repeat' });
    await expect(listOfficialCodexThreads('pc', { paths: ['/repo'] })).rejects.toThrow();
});

it('refreshes healthy providers without wiping a temporarily unreadable catalog', async () => {
    const cached = {
        id: 'one',
        machineId: 'pc',
        cwd: '/repo',
        title: 'A',
        updatedAt: 1,
        archived: false,
        provider: 'claude' as const,
    };
    const rpc = vi.mocked(apiSocket.machineRPC);
    rpc.mockResolvedValue({ type: 'success', threads: [], failedProviders: ['claude'] });
    expect(
        await listOfficialCodexThreads('pc', { paths: ['/repo'] }, () => [cached, { ...cached, provider: 'codex' }]),
    ).toEqual([cached]);
});
