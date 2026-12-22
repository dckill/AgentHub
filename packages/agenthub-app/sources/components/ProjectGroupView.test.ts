import React from 'react';
import { expect, it, vi } from 'vitest';
import { installNativeHost } from '@/testing/nativeHost';
import { lightTheme } from '@/theme';
import { getProjectCardVisuals, getSessionSurfaces } from './sessionListVisuals';

it('keeps regular sessions visible and gates desktop takeover behind a project button and explicit selection', async () => {
    installNativeHost();
    vi.doMock('./ProjectEditSheet', () => ({ ProjectEditSheet: () => null }));
    vi.doMock('./ProjectDetailsSheet', () => ({ ProjectDetailsSheet: () => null }));
    vi.doMock('./ArchivedSessionsOverlay', () => ({ ArchivedSessionsOverlay: () => null }));
    vi.doMock('./ActionMenu', () => ({ ActionMenu: () => null }));
    vi.doMock('./SessionActionsPopover', () => ({ SessionActionsPopover: () => null }));
    vi.doMock('./StatusDot', () => ({ StatusDot: 'StatusDot' }));
    const { act, create } = require('react-test-renderer');
    const { ProjectGroupView } = await import('./ActiveSessionsGroupCompact');
    const { t } = await import('@/text');
    const { StyleSheet } = await import('react-native');
    const ops = await import('@/sync/ops');
    const { sync } = await import('@/sync/sync');
    const { storage } = await import('@/sync/storage');
    storage.setState({ machines: { pc: { id: 'pc', active: true } as any } });
    const generation = vi.spyOn(sync, 'getAccountGeneration').mockReturnValue(1);
    const spawn = vi
        .spyOn(ops, 'machineSpawnNewSession')
        .mockResolvedValue({ type: 'error', errorMessage: 'Machine busy' });
    const session = { id: 'hub', name: 'Build', flavor: 'codex', state: 'waiting' };
    const project = {
        key: 'pc:/demo',
        machineId: 'pc',
        displayName: 'Demo',
        displayPath: '/demo',
        path: '/demo',
        icon: 'icon:git@amber',
        activeSessions: [session],
        inactiveSessions: [{ ...session, id: 'past', name: 'Past work', state: 'disconnected', active: false }],
        archivedSessions: [{ ...session, id: 'hidden', name: 'Manual archive', state: 'disconnected', active: false }],
        officialCodexThreads: [
            {
                ...session,
                id: 'local',
                name: 'Desktop',
                source: 'official-codex',
                machineId: 'pc',
                path: '/demo',
                codexThreadId: 'thread',
            },
            {
                ...session,
                id: 'local-2',
                name: 'Other',
                source: 'official-claude',
                machineId: 'pc',
                path: '/demo',
                claudeSessionId: 'claude',
            },
        ],
    };
    let view: ReturnType<typeof create>;
    try {
        await act(async () => {
            view = create(React.createElement(ProjectGroupView, { project: project as any }));
        });
        const card = view.root.findByType('View');
        expect(card.props.style).toEqual(getProjectCardVisuals(lightTheme));
        const toggle = () => card.findByProps({ accessibilityLabel: t('project.computerSessions') });
        expect(toggle().props.accessibilityValue.text).toBe('2');
        expect(StyleSheet.flatten(toggle().parent.parent.props.style).backgroundColor).toBe(
            getSessionSurfaces(lightTheme).heading,
        );
        expect(card.findByProps({ accessibilityLabel: 'Build' })).toBeTruthy();
        expect(card.findByProps({ accessibilityLabel: 'Past work' })).toBeTruthy();
        expect(card.findAllByProps({ accessibilityLabel: 'Manual archive' })).toHaveLength(0);
        expect(view.root.findAllByProps({ role: 'dialog' })).toHaveLength(0);
        await act(async () => toggle().props.onPress());
        const sheet = () => view.root.findByProps({ role: 'dialog' });
        expect(sheet().findByProps({ accessibilityLabel: 'Desktop, Codex' })).toBeTruthy();
        await act(async () => sheet().findByProps({ accessibilityLabel: 'Other, Claude Code' }).props.onPress());
        expect(spawn).not.toHaveBeenCalled();
        const takeOver = () =>
            sheet().findByProps({ children: t('project.takeOverComputerSession') }).parent.props.onPress;
        const press = takeOver();
        await act(async () => {
            press();
            press();
        });
        expect(spawn).toHaveBeenCalledTimes(1);
        expect(spawn).toHaveBeenCalledWith(
            expect.objectContaining({ agent: 'claude', officialMirrorClaudeSessionId: 'claude' }),
        );
        expect(sheet().findByProps({ accessibilityRole: 'alert' }).props.children).toBe('Machine busy');
        generation.mockReturnValue(2);
        await act(async () => takeOver()());
        expect(spawn).toHaveBeenCalledTimes(1);
        await act(async () =>
            sheet()
                .findByProps({ accessibilityLabel: t('common.close') })
                .props.onPress(),
        );
        expect(view.root.findAllByProps({ role: 'dialog' })).toHaveLength(0);
        const { apiSocket } = await import('@/sync/apiSocket');
        const rpc = vi.spyOn(apiSocket, 'machineRPC').mockResolvedValue({
            revision: 'r1',
            truncated: false,
            busy: false,
            messages: [{ role: 'user', text: 'history' }],
        });
        const send = vi.spyOn(sync, 'sendMessage').mockResolvedValue({ sent: true, failedAttachments: 0 });
        const newer = {
            ...project,
            officialCodexThreads: project.officialCodexThreads.map((item) => ({ ...item, desktopPreview: 1 })),
        };
        await act(async () => view.update(React.createElement(ProjectGroupView, { project: newer as any })));
        await act(async () => toggle().props.onPress());
        await act(async () => sheet().findByProps({ accessibilityLabel: 'Desktop, Codex' }).props.onPress());
        expect(rpc).not.toHaveBeenCalled();
        await act(async () =>
            sheet()
                .findByProps({ children: t('files.preview') })
                .parent.props.onPress(),
        );
        expect(rpc).toHaveBeenCalledWith(
            'pc',
            'desktop-session-preview',
            { id: 'thread', cwd: '/demo', provider: 'codex' },
            expect.anything(),
        );
        expect(sheet().findByProps({ children: 'history' })).toBeTruthy();
        expect(spawn).toHaveBeenCalledTimes(1);
        const input = () => sheet().findByProps({ placeholder: t('session.inputPlaceholder') });
        await act(async () => input().props.onChangeText('follow-up'));
        rpc.mockResolvedValueOnce({ type: 'error', errorMessage: 'DESKTOP_CHANGED' });
        const submit = sheet().findByProps({ children: t('agentInput.send') }).parent.props.onPress;
        await act(async () => Promise.all([submit(), submit()]));
        expect(rpc).toHaveBeenCalledTimes(2);
        expect(rpc).toHaveBeenLastCalledWith(
            'pc',
            'desktop-session-claim',
            expect.objectContaining({ id: 'thread', revision: 'r1' }),
        );
        expect(input().props.value).toEqual('follow-up');
        expect(send).not.toHaveBeenCalled();
        await act(async () =>
            sheet()
                .findByProps({ accessibilityLabel: t('common.close') })
                .props.onPress(),
        );
        await act(async () =>
            view.update(
                React.createElement(ProjectGroupView, { project: { ...project, officialCodexThreads: [] } as any }),
            ),
        );
        expect(view.root.findAllByProps({ accessibilityLabel: t('project.computerSessions') })).toHaveLength(0);
        expect(view.root.findByProps({ accessibilityLabel: 'Build' })).toBeTruthy();
    } finally {
        await act(async () => view?.unmount());
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    }
}, 15000);
