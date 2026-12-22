import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { installNativeHost } from '@/testing/nativeHost';
import { FOLDER_PALETTES } from '@/utils/projectIcons';

const { act, create } = require('react-test-renderer');

afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
});

it('previews paired ink and saves the folder, symbol and name together', async () => {
    installNativeHost();
    const { ProjectEditSheet } = await import('./ProjectEditSheet');
    const { t, getCurrentLanguage } = await import('@/text');
    const { projectFolderLabels } = await import('@/text/projectFolderLabels');
    const save = vi.fn();
    const close = vi.fn();
    let view: ReturnType<typeof create>;
    try {
        await act(async () => {
            view = create(
                React.createElement(ProjectEditSheet, {
                    visible: true,
                    projectKey: 'pc:/demo',
                    initialIcon: 'icon:terminal',
                    initialName: 'Demo',
                    onSave: save,
                    onClose: close,
                }),
            );
        });
        const { lightTheme } = await import('@/theme');
        expect(
            view.root.findByProps({ name: 'git-branch-outline', color: lightTheme.colors.textSecondary }),
        ).toBeTruthy();
        const press = async (accessibilityLabel: string) =>
            act(async () => {
                view.root.findByProps({ accessibilityLabel }).props.onPress();
            });
        await press(projectFolderLabels[getCurrentLanguage()].colors.amber);
        await press(t('project.selectIconAccessibility', { icon: 'git' }));
        expect(view.root.findAllByProps({ name: 'git-branch-outline', color: FOLDER_PALETTES.amber.ink })).toHaveLength(
            2,
        );
        await act(async () => view.root.findByType('TextInput').props.onChangeText('Hub'));
        await press(t('common.save'));
        expect(save).toHaveBeenCalledWith('pc:/demo', 'Hub', 'icon:git@amber');
        expect(close).toHaveBeenCalledTimes(1);
    } finally {
        await act(async () => view?.unmount());
    }
});

it('expands search matches independently and restores the collapsed machine when clearing the search', async () => {
    installNativeHost();
    const data = [
        { type: 'machine-separator', machineId: 'pc', machineName: 'Laptop' },
        {
            type: 'project-group',
            project: {
                key: 'pc:/demo',
                displayName: 'Demo',
                path: '/demo',
                machineId: 'pc',
                activeSessions: [{ id: 'one', name: 'Build', needsAnswer: true }],
                archivedSessions: [],
                officialCodexThreads: [],
            },
        },
    ];
    vi.doMock('@/sync/storage', () => ({
        useProjectListViewData: () => data,
        useSetting: () => [],
        storage: () => '',
        useAllMachines: () => [],
    }));
    vi.doMock('@/sync/sync', () => ({ sync: { getAccountGeneration: () => null } }));
    vi.doMock('@/sync/gitStatusSync', () => ({ gitStatusSync: { getSync: () => ({ invalidate: vi.fn() }) } }));
    vi.doMock('@/utils/requestReview', () => ({ requestReview: vi.fn() }));
    vi.doMock('./UpdateBanner', () => ({ UpdateBanner: 'UpdateBanner' }));
    vi.doMock('./ActiveSessionsGroupCompact', () => ({ MachineSeparator: 'Machine', ProjectGroupView: 'Project' }));
    const { SessionsList } = await import('./SessionsList');
    let view: ReturnType<typeof create>;
    try {
        await act(async () => {
            view = create(React.createElement(SessionsList));
        });
        const machine = () => view.root.findByType('Machine').props;
        const search = async (text: string) =>
            act(async () => view.root.findByType('TextInput').props.onChangeText(text));
        await act(async () => machine().onToggleCollapsed('pc'));
        expect(view.root.findAllByType('Project')).toHaveLength(0);
        await search('Build');
        expect(view.root.findAllByType('Project')).toHaveLength(1);
        expect(machine().collapsed).toBe(false);
        await act(async () => machine().onToggleCollapsed('pc'));
        expect(view.root.findAllByType('Project')).toHaveLength(0);
        await search('Demo');
        expect(view.root.findAllByType('Project')).toHaveLength(1);
        await search('');
        expect(machine().collapsed).toBe(true);
        expect(view.root.findAllByType('Project')).toHaveLength(0);
        const toggleWaiting = () => act(async () => view.root.findByType('Pressable').props.onPress());
        await toggleWaiting();
        expect(machine().collapsed).toBe(false);
        expect(view.root.findAllByType('Project')).toHaveLength(1);
        await toggleWaiting();
        expect(machine().collapsed).toBe(true);
    } finally {
        await act(async () => view?.unmount());
    }
});
