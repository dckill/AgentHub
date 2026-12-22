import * as React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { act, create } = require('react-test-renderer') as {
    act: (callback: () => Promise<void> | void) => Promise<void>;
    create: (element: React.ReactElement) => { unmount: () => void; update: (element: React.ReactElement) => void };
};

const mockSource = {
    getDirectoryTree: vi.fn(),
    listDirectory: vi.fn(),
    isMethodAvailable: vi.fn(),
};

vi.mock('@/utils/directoryTreeSource', () => ({
    createDirectoryTreeSource: vi.fn(() => mockSource),
    getDirectoryBrowserRootPath: vi.fn(() => '/repo'),
}));

vi.mock('@/sync/sync', () => ({
    sync: { getAccountGeneration: () => 1 },
}));

import { useDirectoryTree } from './useDirectoryTree';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const flushEffects = async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('useDirectoryTree RPC presence gate', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockSource.getDirectoryTree.mockResolvedValue({
            success: true,
            tree: { name: 'repo', path: '/repo', type: 'directory', children: [] },
        });
        mockSource.listDirectory.mockResolvedValue({ success: true, entries: [] });
        mockSource.isMethodAvailable.mockResolvedValue(false);
    });

    it('does not call getDirectoryTree when the session RPC handler is not online', async () => {
        let latest: ReturnType<typeof useDirectoryTree> | null = null;

        function Harness() {
            latest = useDirectoryTree({ kind: 'session', sessionId: 'session-1' }, '/repo');
            return null;
        }
        let renderer: { unmount: () => void } | null = null;

        await act(async () => {
            renderer = create(React.createElement(Harness));
            await flushEffects();
        });

        expect(mockSource.isMethodAvailable).toHaveBeenCalledWith('getDirectoryTree');
        expect(mockSource.getDirectoryTree).not.toHaveBeenCalled();
        expect((latest as any)?.error).toBe('Session connection is not ready yet. Try again after it reconnects.');
        await act(async () => {
            renderer?.unmount();
        });
    });
});

it('isolates lazy reads by machine and avoids duplicate expansion RPCs', async () => {
    let state!: ReturnType<typeof useDirectoryTree>;
    let view!: ReturnType<typeof create>;
    let resolve!: (data: unknown) => void;
    mockSource.isMethodAvailable.mockResolvedValue(true);
    mockSource.getDirectoryTree.mockResolvedValue({ success: true, tree: { children: [{ name: 'src', path: '/repo/src', type: 'directory' }] } });
    mockSource.listDirectory.mockReturnValue(new Promise(done => { resolve = done; }));
    function Harness({ id }: { id: string }) {
        state = useDirectoryTree({ kind: 'machine', machineId: id }, '/repo');
        return null;
    }
    await act(async () => { view = create(React.createElement(Harness, { id: 'a' })); });
    await act(async () => { void state.toggleNode('/repo/src'); void state.toggleNode('/repo/src'); });
    await act(async () => { view.update(React.createElement(Harness, { id: 'b' })); });
    await act(async () => { resolve({ success: true, entries: [{ name: 'a-only', type: 'file' }] }); });
    expect(state.tree[0].children).toEqual([]);
    expect(mockSource.listDirectory).toHaveBeenCalledOnce();
    expect(state.loadingPaths.size).toBe(0);
    await act(async () => view.unmount());
});
