import React from 'react';
import { beforeAll, afterEach, expect, it, vi } from 'vitest';
import { installNativeHost, routeParams } from './nativeHost';

const h = React.createElement;
beforeAll(() => {
    installNativeHost();
    vi.doMock('@/utils/requestReview', () => ({ requestReview: vi.fn() }));
    vi.doMock('@/hooks/useUpdates', () => ({ useUpdates: () => {} }));
    vi.doMock('@/components/navigation/Header', () => ({ Header: () => null }));
    vi.doMock('@/components/SettingsViewWrapper', () => ({ SettingsViewWrapper: () => null }));
    vi.doMock('@/components/TabBar', () => ({ TabBar: 'Tabs' }));
    vi.doMock('@/components/UpdateBanner', () => ({ UpdateBanner: () => null }));
    vi.doMock('@/hooks/useEnsureSessionLoaded', () => ({ useEnsureSessionLoaded: () => {} }));
});
afterEach(() => {
    vi.restoreAllMocks();
    delete routeParams.id;
});
it('keeps the session list instance, query and waiting filter when switching tabs', async () => {
    const { MainView } = await import('@/components/MainView');
    const { storage } = await import('@/sync/storage');
    const { act, create } = require('react-test-renderer');
    storage.setState({
        isDataReady: true,
        projectListViewData: [{ type: 'machine-separator', machineId: 'm', machineName: 'Mac' }],
    } as any);
    let view: ReturnType<typeof create>;
    await act(async () => {
        view = create(h(MainView, { variant: 'phone' }));
    });
    try {
        const list = view.root.findByType('List');
        const input = () => view.root.findByType('TextInput');
        const toggle = () =>
            view.root.findAllByType('Pressable').find((x: any) => x.props.accessibilityState?.selected !== undefined);
        await act(async () => input().props.onChangeText('project'));
        await act(async () => toggle().props.onPress());
        for (const tab of ['settings', 'sessions'])
            await act(async () => view.root.findByType('Tabs').props.onTabPress(tab));
        expect(input().props.value).toBe('project');
        expect(toggle().props.accessibilityState.selected).toBe(true);
        expect(view.root.findByType('List')).toBe(list);
    } finally {
        await act(async () => view.unmount());
    }
});
it('does not empty a Git search when a focus refresh replaces the status snapshot', async () => {
    const { default: Screen } = await import('@/app/(app)/session/[id]/files');
    const { storage } = await import('@/sync/storage');
    const { sync } = await import('@/sync/sync');
    vi.spyOn(sync, 'getAccountGeneration').mockReturnValue(1);
    const git = await import('@/sync/gitStatusFiles');
    vi.spyOn(git, 'getGitStatusFiles').mockImplementation(() => new Promise(() => {}));
    const files = await import('@/sync/suggestionFile');
    const search = vi
        .spyOn(files, 'searchFiles')
        .mockResolvedValueOnce([
            { fileName: 'match.md', filePath: 'match.md', fullPath: '/match.md', fileType: 'file' },
        ])
        .mockImplementation(() => new Promise(() => {}));
    routeParams.id = 'abc';
    const snapshot = { totalStaged: 1, totalUnstaged: 0, stagedFiles: [], unstagedFiles: [] } as any;
    storage.getState().applyGitStatusFiles('abc', snapshot);
    const { act, create } = require('react-test-renderer');
    const { FlatList } = await import('react-native');
    let view: ReturnType<typeof create>;
    await act(async () => {
        view = create(h(Screen));
    });
    try {
        const input = () => view.root.findByType('TextInput');
        const staged = () =>
            view.root.findAllByType('Pressable').filter((x: any) => x.props.accessibilityRole === 'tab')[1];
        await act(async () => staged().props.onPress());
        const originalList = view.root.findByType(FlatList);
        vi.useFakeTimers();
        try {
            await act(async () => input().props.onChangeText('ma'));
            await act(async () => input().props.onChangeText('match'));
            expect(search).not.toHaveBeenCalled();
            await act(async () => {
                await vi.advanceTimersByTimeAsync(200);
            });
            expect(search).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
        const list = () => view.root.findByType(FlatList);
        expect(search).toHaveBeenCalled();
        const rows = list().props.data;
        expect(rows.length).toBeGreaterThan(0);
        await act(async () => storage.getState().applyGitStatusFiles('abc', { ...snapshot, totalStaged: 2 }));
        expect(list().props.data).toEqual(rows);
        await act(async () => input().props.onChangeText('other'));
        expect(list().props.data).toEqual([]);
        await act(async () => input().props.onChangeText(''));
        expect(staged().props.accessibilityState.selected).toBe(true);
        expect(list()).toBe(originalList);
    } finally {
        await act(async () => view.unmount());
    }
});
it('retains the transfer filter and row order across progress events', async () => {
    const { default: Screen } = await import('@/app/(app)/transfers');
    const { useFileTransferStore } = await import('@/sync/fileTransferStore');
    const { act, create } = require('react-test-renderer');
    const tasks = [1, 2].map((n) => ({
        id: String(n),
        machineId: 'm',
        fileName: 'file' + n,
        remotePath: '/file' + n,
        status: 'downloading',
        direction: 'download',
        downloadedBytes: 0,
        createdAt: n,
        updatedAt: n,
    })) as any;
    useFileTransferStore.setState({ tasks });
    let view: ReturnType<typeof create>;
    await act(async () => {
        view = create(h(Screen));
    });
    try {
        const { Modal } = await import('@/modal');
        const detail = vi.spyOn(Modal, 'show').mockReturnValue('test' as any);
        const active = () =>
            view.root.findAllByType('Pressable').filter((x: any) => x.props.accessibilityRole === 'tab')[1];
        await act(async () => active().props.onPress());
        const order = () =>
            view.root
                .findAllByType('Pressable')
                .map((x: any) => x.props.accessibilityLabel?.split(',')[0])
                .filter((s: any) => s?.startsWith('file'));
        expect(order()).toEqual(['file2', 'file1']);
        const scroll = view.root.findByType('ScrollView');
        const task = view.root
            .findAllByType('Pressable')
            .find((x: any) => x.props.accessibilityLabel?.startsWith('file1,'));
        await act(async () => task.props.onPress());
        expect(detail).toHaveBeenCalledOnce();
        await act(async () =>
            useFileTransferStore.setState({ tasks: [{ ...tasks[0], updatedAt: 3, downloadedBytes: 5 }, tasks[1]] }),
        );
        expect(view.root.findByType('ScrollView')).toBe(scroll);
        expect(active().props.accessibilityState.selected).toBe(true);
        expect(order()).toEqual(['file2', 'file1']);
    } finally {
        await act(async () => view.unmount());
    }
});
it('refreshes Git once per focus and ignores out-of-order reads on return or account change', async () => {
    const { useGitStatusFiles } = await import('@/hooks/useGitStatusFiles');
    const { storage } = await import('@/sync/storage');
    const { sync } = await import('@/sync/sync');
    const generation = vi.spyOn(sync, 'getAccountGeneration').mockReturnValue(1);
    const navigation = await import('@react-navigation/native');
    const focused = vi.spyOn(navigation, 'useIsFocused').mockReturnValue(true);
    const git = await import('@/sync/gitStatusFiles');
    const requests: ((result: any) => void)[] = [];
    vi.spyOn(git, 'getGitStatusFiles').mockImplementation(() => new Promise((resolve) => requests.push(resolve)));
    const { act, create } = require('react-test-renderer');
    let refresh: () => Promise<void>;
    function Probe() {
        refresh = useGitStatusFiles('focus').refresh;
        return null;
    }
    let view: ReturnType<typeof create>;
    await act(async () => {
        view = create(h(Probe));
    });
    try {
        expect(requests).toHaveLength(1);
        focused.mockReturnValue(false);
        await act(async () => view.update(h(Probe)));
        focused.mockReturnValue(true);
        await act(async () => view.update(h(Probe)));
        expect(requests).toHaveLength(2);
        const latest = { totalStaged: 3 };
        await act(async () => requests[1](latest));
        await act(async () => requests[0](null));
        expect(storage.getState().sessionGitStatusFiles.focus).toEqual(latest);
        expect(requests).toHaveLength(2);
        await act(async () => {
            void refresh();
        });
        generation.mockReturnValue(2);
        await act(async () => requests[2](null));
        expect(storage.getState().sessionGitStatusFiles.focus).toEqual(latest);
    } finally {
        await act(async () => view.unmount());
    }
});
