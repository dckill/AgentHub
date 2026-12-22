import React from 'react';
import { it, vi, expect } from 'vitest';
import { installNativeHost } from './nativeHost';
it('offers daemon resume for both backends without a terminal command or experimental setting', async () => {
    installNativeHost();
    const { create, act } = require('react-test-renderer');
    const { storage } = await import('@/sync/storage');
    const { sync } = await import('@/sync/sync');
    const ops = await import('@/sync/ops');
    const { useSessionQuickActions } = await import('@/hooks/useSessionQuickActions');
    vi.spyOn(sync, 'getAccountGeneration').mockReturnValue(1);
    vi.spyOn(sync, 'refreshSessions').mockResolvedValue(undefined);
    const resume = vi.spyOn(ops, 'machineResumeSession').mockResolvedValue({ type: 'success', sessionId: 'history' });
    let actions!: ReturnType<typeof useSessionQuickActions>;
    const host = (active: boolean) => storage.setState({ machines: { pc: { id: 'pc', active } as any } });
    const session = {
        id: 'history',
        active: false,
        presence: 0,
        metadata: { machineId: 'pc', path: '/work', flavor: 'codex', codexThreadId: 'thread' },
    };
    function Probe({ metadata }: { metadata: object }) {
        actions = useSessionQuickActions({ ...session, metadata } as any);
        return null;
    }
    let screen: ReturnType<typeof create>;
    try {
        host(true);
        await act(async () => {
            screen = create(React.createElement(Probe, { metadata: session.metadata }));
        });
        expect(actions.canResume).toBe(true);
        await act(async () => actions.resumeSession());
        expect(resume).toHaveBeenCalledWith(expect.objectContaining({ machineId: 'pc', sessionId: 'history' }));
        await act(async () =>
            screen.update(
                React.createElement(Probe, { metadata: { machineId: 'pc', flavor: 'claude', claudeSessionId: 'c' } }),
            ),
        );
        expect(actions.canResume).toBe(true);
        await act(async () => {
            host(false);
        });
        expect(actions.canResume).toBe(false);
        expect(actions.canShowResume).toBe(true);
        await act(async () => {
            host(true);
            screen.update(React.createElement(Probe, { metadata: { machineId: 'pc' } }));
        });
        expect(actions.canResume).toBe(false);
    } finally {
        await act(async () => screen?.unmount());
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    }
});
