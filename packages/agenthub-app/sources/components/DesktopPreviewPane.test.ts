import React from 'react';
import { expect, it, vi } from 'vitest';
import { DesktopPreviewPane } from './DesktopPreviewPane';

const { act, create } = require('react-test-renderer');
const env = vi.hoisted(() => ({
    preview: vi.fn(async () => ({
        messages: [{ role: 'assistant', text: '## 测试结果\n\n|范围|通过|\n|---|---:|\n|App|**2392**|' }],
        busy: false,
    })),
    send: vi.fn(async () => ({ sessionId: 'taken' })),
}));
vi.mock('./markdown/MarkdownView', () => ({ MarkdownView: 'Markdown' }));
vi.mock('./ChoiceSheet', () => ({ ChoiceSheet: 'Picker' }));
vi.mock('@/sync/ops', () => ({
    machineListCodexModels: vi.fn(async () => ({ models: [{ model: 'desktop-model', displayName: 'Desktop Model' }] })),
}));
vi.mock('react-native', () => ({
    ActivityIndicator: 'Spinner',
    Pressable: 'Pressable',
    ScrollView: 'Scroll',
    Text: 'Text',
    TextInput: 'Input',
    View: 'View',
}));
vi.mock('react-native-unistyles', () => ({
    StyleSheet: { create: () => ({}) },
    useUnistyles: () => ({ theme: { colors: {} } }),
}));
vi.mock('@/constants/Typography', () => ({ Typography: {} }));
vi.mock('@/text', () => ({ t: (key: string) => key, getCurrentLanguage: () => 'zh-Hans' }));
vi.mock('@/sync/apiSocket', () => ({ apiSocket: { machineRPC: env.preview } }));
vi.mock('@/sync/storage', () => ({ useMachine: () => ({ active: true }) }));
vi.mock('@/sync/sync', () => ({ sync: { getAccountGeneration: () => 1, onSessionVisible: vi.fn() } }));
vi.mock('@/sync/desktopTakeover', () => ({ sendDesktopPrompt: env.send }));

it.each(['codex', 'claude'])('keeps the %s draft and input mounted across compact layout changes', async (provider) => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    const props = {
        row: {
            machineId: 'machine',
            name: '[聊天对话串](codex://threads/example)',
            source: 'official-' + provider,
            path: '/repo',
            codexThreadId: 'thread',
            claudeSessionId: 'session',
        } as React.ComponentProps<typeof DesktopPreviewPane>['row'],
        generation: 1,
        lock: vi.fn(),
        onBack: vi.fn(),
        onOpen: vi.fn(),
    };
    const render = (compact: boolean) => React.createElement(DesktopPreviewPane, { ...props, compact });
    let view: any;
    await act(async () => {
        view = create(render(false));
    });
    try {
        expect(view.root.findByType('Markdown').props).toMatchObject({
            markdown: (await env.preview.mock.results[0].value).messages[0].text,
            showOptions: false,
        });
        expect(view.root.findAllByType('Text').some((node: any) => node.props.children === '聊天对话串')).toBe(true);
        const input = view.root.findByType('Input');
        const text = '第一行\n继续输入';
        await act(async () => input.props.onChangeText(text));
        for (const compact of [true, false, true]) {
            await act(async () => view.update(render(compact)));
            expect(view.root.findByType('Input')).toBe(input);
            expect(input.props.value).toBe(text);
        }
        expect(env.preview).toHaveBeenCalledTimes(1);
        expect(env.send).not.toHaveBeenCalled();
        const choose = async (title: string, label: string) => {
            const button = view.root
                .findAllByType('Pressable')
                .find((node: any) => node.props.accessibilityLabel?.startsWith(title));
            await act(async () => button.props.onPress());
            const option = view.root
                .findByType('Picker')
                .findAllByType('Pressable')
                .find((node: any) => node.findByType('Text').children.join('') === label);
            await act(async () => option.props.onPress());
        };
        await choose(
            'agentInput.permissionMode.title',
            provider === 'codex'
                ? 'agentInput.codexPermissionMode.yolo'
                : 'agentInput.permissionMode.bypassPermissions',
        );
        await choose('agentInput.model.title', provider === 'codex' ? 'Desktop Model' : 'sonnet 4.6');
        await choose('agentInput.effort.title', 'agentInput.effort.high');
        await act(async () => view.root.findAllByType('Pressable').at(-1).props.onPress());
        expect(env.send).toHaveBeenCalledTimes(1);
        expect(env.send).toHaveBeenCalledWith(
            expect.objectContaining({
                text,
                modes: {
                    permissionMode: provider === 'codex' ? 'yolo' : 'bypassPermissions',
                    modelMode: provider === 'codex' ? 'desktop-model' : 'sonnet',
                    effortLevel: 'high',
                },
                source: expect.objectContaining({ provider }),
            }),
        );
        expect(props.onOpen).toHaveBeenCalledWith('taken');
    } finally {
        await act(async () => view.unmount());
    }
});
