import { expect, it, vi } from 'vitest';
import { codexDirectory, compareCatalog, inspectClaudeHistory } from './catalog';

it('annotates verified local records and never imports or mutates an SDK-only session', async () => {
    const local = { id: 'a', cwd: '/repo', archived: false };
    const read = vi
        .fn()
        .mockResolvedValueOnce({
            data: [{ id: 'a', cwd: '/other', parentThreadId: 'p', source: { subAgent: {} } }],
            nextCursor: 'more',
        })
        .mockResolvedValueOnce({ data: [{ id: 'b', cwd: '/other' }] });
    const sdk = { listSessions: async () => [{ sessionId: 'c', cwd: '/repo' }] };
    const rows = await compareCatalog([local], [{ ...local, id: 'c' }], () => codexDirectory(read), sdk as never);
    expect(rows).toEqual([
        { ...local, nativeMatch: false, nativeParent: 'p', nativeSource: 'subAgent' },
        { ...local, id: 'c', nativeMatch: true },
    ]);
    expect(read).toHaveBeenLastCalledWith('thread/list', { archived: false, limit: 100, cursor: 'more' });
    expect(local).not.toHaveProperty('nativeSource');
});
it('keeps local discovery on cursor loops and reads bounded subagent samples without storing contents', async () => {
    const local = { id: 'a', cwd: '/repo', archived: false };
    const rows = await compareCatalog([local], [], () => codexDirectory(async () => ({ data: [], nextCursor: 'x' })));
    expect(rows).toEqual([local]);
    const sdk = {
        getSessionMessages: async () => [{ uuid: 'a' }],
        listSubagents: async () => Array.from({ length: 10 }, (_, i) => String(i)),
        getSubagentMessages: vi.fn(async () => [{ message: 'private' }]),
    };
    await expect(inspectClaudeHistory(sdk as never, 'id', '/repo', [{ uuid: 'a' }, { uuid: 'b' }])).resolves.toEqual({
        matched: 1,
        agents: 10,
        sampled: 8,
    });
    expect(sdk.getSubagentMessages).toHaveBeenCalledTimes(8);
});
