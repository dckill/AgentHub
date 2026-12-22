import React from 'react';
import { beforeAll, expect, it, vi } from 'vitest';
import { installNativeHost } from './nativeHost';

declare global {
    interface ImportMeta {
        glob(pattern: string[]): Record<string, () => Promise<unknown>>;
    }
}

beforeAll(installNativeHost);

it('mounts the chat list with real storage, Markdown and grouped tools', async () => {
    const { ChatList } = await import('@/components/ChatList');
    const { storage } = await import('@/sync/storage');
    const { act, create } = require('react-test-renderer');
    const session = {
        id: 'chat',
        metadata: { flavor: 'codex', path: '/repo' },
        active: true,
        thinking: true,
    } as any;
    const messages = [
        { id: '3', kind: 'agent-text', text: '1. first step\n2. second step', createdAt: 3 },
        {
            id: '2',
            kind: 'tool-call',
            tool: {
                name: 'Bash',
                state: 'completed',
                input: { command: 'echo hidden' },
                result: 'private output',
            },
            children: [],
            createdAt: 2,
        },
        { id: '1', kind: 'user-text', text: 'my question', createdAt: 1 },
    ];
    storage.setState({
        sessions: { chat: session },
        sessionMessages: { chat: { messages, isLoaded: true, hasMoreBefore: true } as any },
    });
    let view: ReturnType<typeof create>;
    await act(async () => {
        view = create(React.createElement(ChatList, { session }));
    });
    const tree = JSON.stringify(view.toJSON());
    expect(tree).toContain('my question');
    expect(tree).toContain('first step');
    expect(tree).not.toContain('private output');
    await act(async () => view.unmount());
}, 20000);

it('renders the live composer and retains a new draft while sending', async () => {
    const { SessionViewLoaded } = await import('@/-session/SessionView');
    const { storage } = await import('@/sync/storage');
    const { sync } = await import('@/sync/sync');
    const { AgentInput } = await import('@/components/AgentInput');
    const { act, create } = require('react-test-renderer');
    const session = {
        id: 'session',
        metadata: { flavor: 'codex', path: '/repo', host: 'host' },
        createdAt: 1,
        updatedAt: 1,
        activeAt: Date.now(),
        presence: 'online',
        active: true,
        thinking: false,
    } as any;
    storage.setState({
        sessions: { session },
        sessionMessages: { session: { messages: [], isLoaded: true } as any },
    });
    let finish!: (result: { sent: boolean; failedAttachments: number }) => void;
    const promise = new Promise<{ sent: boolean; failedAttachments: number }>((resolve) => {
        finish = resolve;
    });
    const send = vi.spyOn(sync, 'sendMessage').mockReturnValue(promise);
    let view: ReturnType<typeof create>;
    await act(async () => {
        view = create(React.createElement(SessionViewLoaded, { sessionId: 'session', session, embedded: true }));
    });
    const input = () => view.root.findByType(AgentInput).props;
    await act(async () => input().onChangeText('one'));
    let pending!: Promise<void>;
    await act(async () => {
        pending = input().onSend();
    });
    expect(send).toHaveBeenCalledWith('session', 'one', expect.objectContaining({ source: 'chat' }));
    await act(async () => input().onChangeText('two'));
    await act(async () => {
        finish({ sent: true, failedAttachments: 0 });
        await pending;
    });
    expect(input().value).toBe('two');
    await act(async () => view.unmount());
    send.mockRestore();
}, 20000);

it('searches a collapsed directory, selects a file and restores collapse after clearing', async () => {
    const { DirectoryTreePanel } = await import('@/components/DirectoryTreePanel');
    const { act, create } = require('react-test-renderer');
    const onFileSelect = vi.fn();
    const props = {
        tree: [
            {
                name: 'src',
                path: '/src',
                type: 'directory',
                children: [{ name: '图.png', type: 'file', path: '/src/图.png', children: [] }],
            },
        ],
        expanded: new Set(),
        loadingPaths: new Set(),
        onToggle: vi.fn(),
        onFileSelect,
        onRetry: vi.fn(),
        isLoading: false,
        error: null,
    };
    let view: ReturnType<typeof create>;
    await act(async () => {
        view = create(React.createElement(DirectoryTreePanel, props as any));
    });
    const file = () => view.root.findAllByProps({ accessibilityLabel: '图.png' });
    expect(file()).toHaveLength(0);
    await act(async () => view.root.findByType('TextInput').props.onChangeText('图'));
    await act(async () => file()[0].props.onPress());
    expect(onFileSelect).toHaveBeenCalledWith('/src/图.png', '图.png');
    await act(async () => view.root.findByType('TextInput').props.onChangeText(''));
    expect(file()).toHaveLength(0);
    await act(async () => view.unmount());
});

it('loads every production router entry with a usable default component', async () => {
    const routes = import.meta.glob(['../app/**/*.tsx', '!../app/**/dev/**']);
    expect(Object.keys(routes).length).toBeGreaterThan(35);
    for (const [path, load] of Object.entries(routes)) {
        const entry = (await load()) as { default?: any };
        expect(typeof entry.default === 'function' || !!entry.default?.$$typeof, path).toBe(true);
    }
}, 30000);

const { act, create } = require('react-test-renderer');
const h = React.createElement;
async function render(element: React.ReactElement, check: (root: any, text: string) => void | Promise<void>) {
    let view: ReturnType<typeof create>;
    await act(async () => {
        view = create(element);
    });
    try {
        await check(
            view.root,
            JSON.stringify(view.toJSON(), (key, value) => (key === '_owner' ? undefined : value)),
        );
    } finally {
        await act(async () => view.unmount());
    }
}
it('keeps browser lazy routes and the native stack usable', async () => {
    const { Stack } = await import('@/components/TransitionStack');
    const { SessionViewRoute } = await import('@/-session/SessionViewRoute.web');
    const { SharedLinksRoute } = await import('@/-external-share/SharedLinksRoute.web');
    const { AccountSettingsRoute } = await import('@/-settings/AccountSettingsRoute.web');
    for (const component of [Stack, SessionViewRoute, SharedLinksRoute, AccountSettingsRoute])
        expect(typeof component).toBe('function');
    const { loadBundledMermaidScript } = await import('@/components/markdown/mermaidNativeAsset.native');
    expect(await loadBundledMermaidScript()).toMatch(/mermaid.*mermaidjs/);
});

it('shows a compact diff, bounded usage and a disabled permission control', async () => {
    const { DiffView } = await import('@/components/diff/DiffView');
    const { UsageBar } = await import('@/components/usage/UsageBar');
    const { PermissionModeSelector } = await import('@/components/PermissionModeSelector');
    const { CompactGitStatus } = await import('@/components/CompactGitStatus');
    const { ProjectGitStatus } = await import('@/components/ProjectGitStatus');
    const { ExternalLink } = await import('@/components/ExternalLink');
    const { FABWide } = await import('@/components/FABWide');
    const press = vi.fn();
    await render(
        h(
            React.Fragment,
            null,
            h(DiffView, { oldText: 'before', newText: 'after' }),
            h(UsageBar, { value: 15, maxValue: 10, label: 'quota', showPercentage: true }),
            h(PermissionModeSelector, {
                mode: { name: 'Plan', key: 'plan' } as any,
                onModeChange: vi.fn(),
                disabled: true,
            }),
            h(CompactGitStatus, { sessionId: 'missing' }),
            h(ProjectGitStatus, { sessionId: 'missing' }),
            h(ExternalLink, { href: 'https://example.org' }, 'external'),
            h(FABWide, { onPress: press }),
        ),
        (root, text) => {
            for (const value of ['before', 'after', '150.0%', '100%', 'external']) expect(text).toContain(value);
            expect(root.findByProps({ accessibilityLabel: 'Plan' }).props.disabled).toBe(true);
            root.findByProps({ onPress: press }).props.onPress();
            expect(press).toHaveBeenCalledOnce();
        },
    );
});
it('renders all platform session menus without dropping their trigger', async () => {
    const { SessionActionsNativeMenu } = await import('@/components/SessionActionsNativeMenu');
    const ios = await import('@/components/SessionActionsNativeMenu.ios');
    const web = await import('@/components/SessionActionsNativeMenu.web');
    const session = { id: 'a', metadata: { flavor: 'claude', path: '/repo' }, active: false } as any;
    for (const Menu of [SessionActionsNativeMenu, ios.SessionActionsNativeMenu, web.SessionActionsNativeMenu]) {
        await render(h(Menu, { session, children: h('Text', null, 'select me') }), (_, text) => {
            expect(text).toContain('select me');
        });
    }
});
it('keeps the original input and label inside keyboard and loading wrappers', async () => {
    const { AgentContentView } = await import('@/components/AgentContentView.ios');
    const { PlaceholderContainerView } = await import('@/components/PlaceholderContainerView');
    const { ShimmerView } = await import('@/components/ShimmerView');
    const { Shaker } = await import('@/components/Shaker.web');
    const { PlusPlus } = await import('@/components/PlusPlus');
    const web = await import('@/components/PlusPlus.web');
    const { FileIcon } = await import('@/components/FileIcon.web');
    const input = h(Shaker, null, h('Text', null, 'write here'));
    const content = h(PlaceholderContainerView, {
        children: h(ShimmerView, { children: h('Text', null, 'loading') }),
    });
    await render(
        h(
            React.Fragment,
            null,
            h(AgentContentView, { content, input }),
            h(PlusPlus, { fontSize: 14 }),
            h(web.PlusPlus, { fontSize: 14 }),
            h(FileIcon, { fileName: 'file.ts' }),
        ),
        (_, text) => {
            expect(text).toContain('write here');
            expect(text).toContain('loading');
        },
    );
});
it('does not submit Enter while an IME is composing', async () => {
    const { MultiTextInput } = await import('@/components/MultiTextInput.web');
    const press = vi.fn(() => true);
    await render(h(MultiTextInput, { value: '测试', onChangeText: vi.fn(), onKeyPress: press } as any), (root) => {
        const textbox = root.findByType('textarea');
        const event = {
            key: 'Enter',
            nativeEvent: { isComposing: true },
            preventDefault: vi.fn(),
            stopPropagation: vi.fn(),
        };
        textbox.props.onKeyDown(event);
        expect(press).not.toHaveBeenCalled();
        textbox.props.onKeyDown({ ...event, nativeEvent: { isComposing: false } });
        expect(press).toHaveBeenCalledOnce();
    });
});
it('provides pairing, a manual connection fallback and an isolated demo session', async () => {
    const { AuthProvider } = await import('@/auth/AuthContext');
    const { OAuthViewUnsupported } = await import('@/components/OAuthView');
    const { ConnectButton } = await import('@/components/ConnectButton');
    const { useConnectAccount } = await import('@/hooks/useConnectAccount');
    const { useDemoMessages } = await import('@/hooks/useDemoMessages');
    const { storage } = await import('@/sync/storage');
    const messages: any[] = [{ id: 'demo', createdAt: 1, kind: 'user-text', text: 'test' }];
    let id = '';
    function Pairing() {
        const { isLoading } = useConnectAccount();
        id = useDemoMessages(messages);
        return isLoading ? null : h(ConnectButton);
    }
    await render(
        h(AuthProvider, {
            initialCredentials: null,
            children: h(React.Fragment, null, h(Pairing), h(OAuthViewUnsupported, { name: 'Claude' })),
        }),
        (_, text) => {
            expect(text).toContain('agenthub connect claude');
            expect(storage.getState().sessionMessages[id].messages).toHaveLength(1);
        },
    );
    expect(storage.getState().sessionMessages[id]).toBeUndefined();
});
it('shows both options in the searchable selector', async () => {
    const { SearchableListSelector } = await import('@/components/SearchableListSelector');
    const select = vi.fn();
    const props = {
        config: {
            getItemId: String,
            getItemTitle: String,
            getItemIcon: () => null,
            formatForDisplay: String,
            parseFromDisplay: String,
            filterItem: (x: string, q: string) => x.includes(q),
            searchPlaceholder: 'search',
            recentSectionTitle: 'recent',
            favoritesSectionTitle: 'pins',
            noItemsMessage: 'empty',
        },
        items: ['one', 'two'],
        selectedItem: null,
        onSelect: select,
    };
    await render(h(SearchableListSelector, props as any), (_, text) => {
        expect(text).toContain('one');
        expect(text).toContain('two');
    });
});

it('discards an open new-folder prompt after switching machines and retries a failed listing', async () => {
    const { FolderBrowser } = await import('@/components/FolderBrowser');
    const { sync } = await import('@/sync/sync');
    const { Modal } = await import('@/modal');
    const ops = await import('@/sync/ops');
    const { t } = await import('@/text');
    vi.spyOn(sync, 'getAccountGeneration').mockReturnValue(3);
    const list = vi.spyOn(ops, 'machineListDirectory').mockResolvedValue({ success: true, entries: [] });
    const make = vi.spyOn(ops, 'machineCreateDirectory').mockResolvedValue({ success: true });
    let finish!: (name: string) => void;
    vi.spyOn(Modal, 'prompt').mockReturnValue(
        new Promise((resolve) => {
            finish = resolve;
        }),
    );
    const screen = (machineId: string) => h(FolderBrowser, { machineId, homeDir: '/repo', onSelectPath: vi.fn() });
    let view: ReturnType<typeof create>;
    try {
        await act(async () => {
            view = create(screen('first'));
        });
        let pending!: Promise<void>;
        await act(async () => {
            pending = view.root.findByProps({ accessibilityLabel: t('newSession.newFolder') }).props.onPress();
        });
        list.mockRejectedValueOnce(new Error('offline'));
        await act(async () => view.update(screen('second')));
        await act(async () => {
            finish('late');
            await pending;
        });
        expect(make).not.toHaveBeenCalled();
        await act(async () => view.root.findByProps({ accessibilityLabel: t('common.retry') }).props.onPress());
        expect(list).toHaveBeenLastCalledWith('second', '/repo');
        expect(list).toHaveBeenCalledTimes(3);
    } finally {
        await act(async () => view?.unmount());
        vi.restoreAllMocks();
    }
});
it('never resolves a previous Markdown document against a newly selected machine', async () => {
    const { FilePreviewPanel } = await import('@/components/FilePreviewPanel');
    const { sync } = await import('@/sync/sync');
    const loader = await import('@/utils/filePreviewLoader');
    const markdown = await import('@/utils/markdownFilePreview');
    const { MarkdownModeTabs } = await import('@/components/FileViewerHeader');
    const parse = vi.spyOn(markdown, 'loadMarkdownImageMapForFile').mockResolvedValue({});
    vi.spyOn(sync, 'getAccountGeneration').mockReturnValue(3);
    const read = vi
        .spyOn(loader, 'loadFilePreviewContent')
        .mockResolvedValueOnce({
            content: '![a](./one.png)',
            encoding: 'utf8',
            isBinary: false,
            previewKind: 'text',
            skippedLargeFile: false,
            truncated: false,
        })
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValueOnce({
            content: 'two',
            encoding: 'utf8',
            isBinary: false,
            previewKind: 'text',
            skippedLargeFile: false,
            truncated: false,
        });
    const screen = (machineId: string) =>
        h(FilePreviewPanel, { machineId, filePath: '/note.md', fileName: 'note.md', onClose: vi.fn() });
    let view: ReturnType<typeof create>;
    try {
        await act(async () => {
            view = create(screen('first'));
        });
        expect(parse).not.toHaveBeenCalled();
        await act(async () => view.root.findByType(MarkdownModeTabs).props.onChange('preview'));
        expect(parse).toHaveBeenCalledOnce();
        await act(async () => view.update(screen('second')));
        expect(read.mock.calls[0][0].signal?.aborted).toBe(true);
        expect(parse).toHaveBeenCalledOnce();
        const retry = view.root.findAllByType('Pressable').find((item: any) => !item.props.accessibilityLabel);
        await act(async () => retry.props.onPress());
        expect(read).toHaveBeenCalledTimes(3);
        expect(parse).toHaveBeenCalledOnce();
        await act(async () => view.root.findByType(MarkdownModeTabs).props.onChange('preview'));
        expect(parse.mock.calls.at(-1)?.[0]).toMatchObject({ source: { id: 'second' }, markdown: 'two' });
    } finally {
        await act(async () => view?.unmount());
        vi.restoreAllMocks();
    }
});

it('isolates the full-screen preview when navigating to the same path on another session', async () => {
    const { default: Screen } = await import('@/app/(app)/session/[id]/file');
    const { routeParams } = await import('./nativeHost');
    const { sync } = await import('@/sync/sync');
    const { encodeSessionFileRoutePath } = await import('@/utils/sessionFileLinks');
    const loader = await import('@/utils/filePreviewLoader');
    const markdown = await import('@/utils/markdownFilePreview');
    const { MarkdownModeTabs } = await import('@/components/FileViewerHeader');
    const parse = vi.spyOn(markdown, 'loadMarkdownImageMapForFile').mockResolvedValue({});
    vi.spyOn(sync, 'getAccountGeneration').mockReturnValue(3);
    vi.spyOn(loader, 'loadFilePreviewContent').mockImplementation(async ({ source }) => ({
        content: source.id,
        encoding: 'utf8',
        isBinary: false,
        previewKind: 'text',
        skippedLargeFile: false,
        truncated: false,
    }));
    routeParams.path = encodeSessionFileRoutePath('/file.md');
    routeParams.id = 'alpha';
    let view: ReturnType<typeof create>;
    try {
        await act(async () => {
            view = create(h(Screen));
        });
        expect(parse).not.toHaveBeenCalled();
        await act(async () => view.root.findByType(MarkdownModeTabs).props.onChange('preview'));
        routeParams.id = 'beta';
        // A real navigation context update also re-renders memoized route components.
        await act(async () => view.update(h(Screen, { testID: 'beta' } as any)));
        expect(parse).toHaveBeenCalledOnce();
        await act(async () => view.root.findByType(MarkdownModeTabs).props.onChange('preview'));
        expect(parse.mock.calls.map(([args]) => [args.source.id, args.markdown])).toEqual([
            ['alpha', 'alpha'],
            ['beta', 'beta'],
        ]);
    } finally {
        await act(async () => view?.unmount());
        delete routeParams.id;
        delete routeParams.path;
        vi.restoreAllMocks();
    }
});
