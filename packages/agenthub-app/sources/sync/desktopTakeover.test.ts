import { expect, it, vi } from 'vitest';
import { sendDesktopPrompt } from './desktopTakeover';
function fixture() {
    return {
        modes: { permissionMode: 'yolo', modelMode: 'gpt-5.5', effortLevel: 'medium' },
        machineId: 'pc',
        source: { provider: 'codex' as const, id: 'thread', cwd: '/p' },
        text: ' hello ',
        current: () => true,
        preview: { revision: 'rev', messages: [], truncated: false, busy: false },
        claim: vi.fn(async () => ({ type: 'success' as const, sessionId: 'hub' })),
        load: vi.fn(async () => ({
            id: 'hub',
            active: true,
            metadata: { host: 'pc', machineId: 'pc', path: '/p', codexThreadId: 'thread' },
        })),
        send: vi.fn(async () => ({ sent: true })),
    };
}
it('uses the exact preview and sends once after identity verification', async () => {
    const f = fixture();
    expect(await sendDesktopPrompt(f)).toEqual({ sessionId: 'hub' });
    expect(f.claim).toHaveBeenCalledWith({ ...f.source, revision: 'rev' });
    expect(f.send).toHaveBeenCalledExactlyOnceWith('hub', 'hello', f.modes);
});
it('does not send to a busy or different native session or after switching accounts', async () => {
    const f = fixture();
    expect(await sendDesktopPrompt({ ...f, preview: { ...f.preview, busy: true } })).toEqual({ failure: 'busy' });
    expect(f.claim).not.toHaveBeenCalled();
    const session = await f.load();
    for (const patch of [
        { machineId: 'other' },
        { codexThreadId: 'other' },
        { path: '/other' },
        { isSideChat: true },
    ]) {
        await sendDesktopPrompt({
            ...f,
            load: async () => ({ ...session, metadata: { ...session.metadata, ...patch } }),
        });
    }
    await sendDesktopPrompt({
        ...f,
        claim: async () => {
            f.current = () => false;
            return f.claim();
        },
        current: () => f.current(),
    });
    expect(f.send).not.toHaveBeenCalled();
});
it('never falls back to a second launch after a transport failure or a changed preview', async () => {
    const f = fixture();
    expect(
        await sendDesktopPrompt({ ...f, claim: async () => ({ type: 'error', errorMessage: 'DESKTOP_CHANGED' }) }),
    ).toEqual({ failure: 'changed' });
    f.claim.mockRejectedValue(new Error('timeout'));
    expect(await sendDesktopPrompt(f)).toEqual({ failure: 'uncertain' });
    expect(f.claim).toHaveBeenCalledTimes(1);
    expect(f.send).not.toHaveBeenCalled();
});

it('rejects a changed catalog or wrong provider permission without sending', async () => {
    const f = fixture();
    const loaded = await f.load();
    expect(
        await sendDesktopPrompt({
            ...f,
            load: async () => ({
                ...loaded,
                metadata: { ...loaded.metadata, models: [{ code: 'other', value: 'Other' }] },
            }),
        }),
    ).toEqual({ failure: 'modes' });
    expect(await sendDesktopPrompt({ ...f, modes: { ...f.modes, permissionMode: 'bypassPermissions' } })).toEqual({
        failure: 'modes',
    });
    expect(f.send).not.toHaveBeenCalled();
});
