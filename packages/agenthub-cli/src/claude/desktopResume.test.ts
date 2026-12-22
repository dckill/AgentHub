import { expect, it, vi } from 'vitest';
import { claudeRemote } from './claudeRemote';
const mock = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@/claude/sdk', () => ({ query: mock.query, AbortError: class extends Error {} }));
vi.mock('@/modules/watcher/awaitFileExist', () => ({ awaitFileExist: async () => true }));
vi.mock('@/lib', () => ({ logger: { debug: vi.fn() } }));

it.each([true, false])('only accepts the requested Claude SDK session (match %s)', async (match) => {
    const id = '93a9705e-bc6a-406d-8dce-8acc014dedbd';
    const found = vi.fn();
    const onMessage = vi.fn();
    mock.query.mockImplementation(async function* () {
        yield { type: 'system', subtype: 'init', session_id: match ? id : 'unexpected' };
    });
    const run = claudeRemote({
        path: '/repo',
        sessionId: null,
        hookSettingsPath: '/repo/settings.json',
        onReady: vi.fn(),
        expectedDesktopId: id,
        allowedTools: [],
        canCallTool: vi.fn(),
        isAborted: () => false,
        onSessionFound: found,
        onMessage,
        nextMessage: async () => ({ message: 'hi', mode: { permissionMode: 'default' } as any }),
    });
    if (match) {
        await run;
        expect(found).toHaveBeenCalledWith(id);
    } else {
        await expect(run).rejects.toThrow(/different desktop session/);
        expect(found).not.toHaveBeenCalled();
        expect(onMessage).not.toHaveBeenCalled();
    }
    expect(mock.query).toHaveBeenLastCalledWith(
        expect.objectContaining({ options: expect.objectContaining({ resume: id }) }),
    );
});

it('acknowledges remote Claude replays without publishing another chat message', async () => {
    const onMessage = vi.fn();
    const event = vi.fn();
    const input = vi.fn();
    const result = { type: 'result', subtype: 'success' };
    const tool = {
        type: 'user',
        message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'call' }],
        },
    };
    const ids: string[] = [];
    mock.query.mockImplementation(async function* ({ prompt }) {
        for await (const sent of prompt) {
            ids.push(sent.uuid);
            const replay = { ...sent, isReplay: true };
            yield replay;
            if (ids.length === 1) {
                yield { ...replay, uuid: 'other-input' };
                yield { ...replay, parent_tool_use_id: 'child' };
                yield { ...replay, ...tool };
                yield { ...sent, uuid: 'new-message' };
            }
            yield { type: 'assistant', message: { role: 'assistant', content: [] } };
            yield result;
        }
    });
    const inputs = [
        {
            message: '你好',
            mode: { permissionMode: 'default' as const, localKey: 'first' },
        },
        {
            message: '你好',
            mode: { permissionMode: 'default' as const, localKey: 'second' },
            images: [{ mimeType: 'image/png' as const, data: 'aQ==' }],
        },
    ];
    await claudeRemote({
        path: '/repo',
        sessionId: null,
        hookSettingsPath: '/repo/settings.json',
        onReady: vi.fn(),
        allowedTools: [],
        canCallTool: vi.fn(),
        isAborted: () => false,
        onSessionFound: vi.fn(),
        onMessage,
        runtime: { patch: vi.fn(), start: async () => {}, input, event } as any,
        nextMessage: async () => inputs.shift() ?? null,
    });
    expect(new Set(ids).size).toBe(2);
    for (const uuid of ids) {
        expect(event).toHaveBeenCalledWith(expect.objectContaining({ type: 'user', isReplay: true, uuid }));
    }
    const published = onMessage.mock.calls.map(([message]) => message);
    expect(published.filter((m) => m.type === 'user')).toEqual([
        expect.objectContaining({ uuid: 'other-input' }),
        expect.objectContaining({ parent_tool_use_id: 'child' }),
        expect.objectContaining(tool),
        expect.objectContaining({ uuid: 'new-message' }),
    ]);
    expect(published.filter((m) => m.type === 'assistant')).toHaveLength(2);
    expect(published.filter((m) => m.type === 'result')).toHaveLength(2);
});
