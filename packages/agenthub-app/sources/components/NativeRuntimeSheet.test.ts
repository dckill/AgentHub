import React from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { showNativeRuntime } from './NativeRuntimeSheet';

const { act, create } = require('react-test-renderer');
const env = vi.hoisted(() => ({
    modal: vi.fn(),
    confirm: vi.fn(),
    prompt: vi.fn(),
    rpc: vi.fn(),
    session: {
        active: true,
        presence: 'online',
        agentState: {
            native: {
                generation: 'generation',
                provider: 'claude',
                phase: 'idle',
                capabilities: ['stop-task', 'background'],
                tasks: [{ id: 'task', title: 'work', runId: 'r', toolUseId: 'u', status: 'running' }],
            },
        },
    },
    control: { mode: 'controller', controlEpoch: 1 },
}));
vi.mock('react-native', () => ({
    Text: 'Text',
    View: 'View',
    Pressable: 'Pressable',
    ScrollView: 'Scroll',
    useWindowDimensions: () => ({ width: 320, height: 440 }),
}));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'id' }));
vi.mock('@/components/glass', () => ({ GlassSurface: 'Glass' }));
vi.mock('@/text', () => ({ t: (key: string) => key, getCurrentLanguage: () => 'en' }));
vi.mock('@/modal', () => ({ Modal: { show: env.modal, confirm: env.confirm, prompt: env.prompt, alert: vi.fn() } }));
vi.mock('@/sync/storage', () => ({
    useSession: () => env.session,
    storage: { getState: () => ({ sessions: { s: env.session } }) },
}));
vi.mock('@/sync/sessionControlStore', () => {
    const getState = () => ({ sessions: { s: env.control } });
    return {
        useSessionControlStore: Object.assign(
            (select: (state: ReturnType<typeof getState>) => unknown) => select(getState()),
            { getState },
        ),
    };
});
vi.mock('@/sync/apiSocket', () => ({ apiSocket: { sessionRPC: env.rpc } }));
vi.mock('@/sync/sync', () => ({ sync: { getAccountGeneration: () => 1 } }));

beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    env.session.presence = 'online';
    env.control = { mode: 'controller', controlEpoch: 1 };
    env.rpc.mockResolvedValue({ ok: true });
});
async function render() {
    showNativeRuntime('s');
    const { component, props } = env.modal.mock.calls[0][0];
    let view: any;
    await act(async () => {
        view = create(React.createElement(component, props));
    });
    return {
        buttons: () => view.root.findAllByProps({ accessibilityRole: 'button' }),
        close: () => act(async () => view.unmount()),
    };
}
it('renders a read-only task list for observers', async () => {
    env.control.mode = 'observer';
    const view = await render();
    expect(view.buttons()).toHaveLength(1);
    await view.close();
});
it('discards a stop confirmed after a transfer of control', async () => {
    const view = await render();
    env.confirm.mockImplementation(async () => {
        env.control = { mode: 'observer', controlEpoch: 2 };
        return true;
    });
    await act(async () => view.buttons().at(-1).props.onPress());
    expect(env.confirm).toHaveBeenCalledOnce();
    expect(env.rpc).not.toHaveBeenCalled();
    await view.close();
});
it('sends one task and run under a double tap', async () => {
    const view = await render();
    const start = view.buttons()[1].props.onPress;
    await act(async () => {
        start();
        start();
    });
    expect(env.rpc).toHaveBeenCalledOnce();
    expect(env.rpc).toHaveBeenCalledWith('s', 'native-action', {
        generation: 'generation',
        action: { type: 'background', id: 'task', runId: 'r' },
    });
    await view.close();
});

it('shows last known tasks without offering stale controls when presence expires', async () => {
    env.session.presence = 'offline';
    const view = await render();
    expect(view.buttons()).toHaveLength(1);
    expect(env.rpc).not.toHaveBeenCalled();
    await view.close();
});

it.each([true, false])('binds review to the displayed manifest, consent=%s', async (consent) => {
    const state = env.session.agentState.native;
    const before = state.capabilities;
    Object.assign(state, { capabilities: ['delegate', 'preview-review'], sourceTurnId: 'turn' });
    const view = await render();
    try {
        const digest = 'b'.repeat(64);
        env.rpc.mockResolvedValueOnce({
            ok: true,
            preview: { baseCommit: 'a'.repeat(40), digest, cwd: '/repo', files: ['a/f b/f'], bytes: 45 },
        });
        env.prompt.mockResolvedValueOnce('aaaaaaa').mockResolvedValueOnce('summary');
        env.confirm.mockResolvedValueOnce(consent);
        await act(async () => view.buttons().at(-1).props.onPress());
        expect(env.confirm.mock.calls[0][1]).toContain(digest);
        expect(env.confirm.mock.calls[0][1]).toContain('a/f b/f');
        expect(env.rpc).toHaveBeenCalledTimes(consent ? 2 : 1);
        if (consent)
            expect(env.rpc.mock.calls[1][2].action).toMatchObject({ type: 'delegate', expectedDigest: digest });
    } finally {
        Object.assign(state, { capabilities: before, sourceTurnId: undefined });
        await view.close();
    }
});

it.each(['codex', 'claude'])('groups %s runtime data and expands skills without sending commands', async (provider) => {
    const state = env.session.agentState.native;
    const previous = { ...state };
    Object.assign(state, {
        provider,
        context: { used: 250, max: 1000 },
        capabilities: ['reload-skills'],
        phase: 'running',
    });
    Object.assign(env.session, {
        metadata: {
            skills: Array.from({ length: 12 }, (_, i) => 'skill-' + i),
            slashCommands: ['skill-0', 'diff'],
            mcpServers: [{ name: 'local', status: 'connected' }],
        },
    });
    showNativeRuntime('s');
    const { component, props } = env.modal.mock.calls[0][0];
    let view: any;
    try {
        await act(async () => {
            view = create(React.createElement(component, props));
        });
        const texts = () => view.root.findAllByType('Text').map((node: any) => node.props.children);
        expect(texts()).toEqual(
            expect.arrayContaining([
                provider === 'claude' ? 'Claude Code' : 'Codex',
                'Running',
                'work',
                'local',
                'connected',
                'Skills',
                'Commands',
                'diff',
            ]),
        );
        expect(texts().filter((text: string) => text === 'skill-0')).toHaveLength(1);
        expect(texts()).not.toContain('skill-11');
        expect(view.root.findByProps({ accessibilityRole: 'progressbar' }).props.accessibilityValue.now).toBe(25);
        expect(view.root.findByProps({ accessibilityLabel: 'Reload skills' }).props.disabled).toBe(true);
        const toggle = () =>
            view.root
                .findAllByProps({ accessibilityRole: 'button' })
                .find((b: any) => b.props.accessibilityState?.expanded !== undefined);
        await act(async () => toggle().props.onPress());
        expect(texts()).toContain('skill-11');
        await act(async () => toggle().props.onPress());
        expect(texts()).not.toContain('skill-11');
        expect(env.rpc).not.toHaveBeenCalled();
    } finally {
        Object.assign(state, previous, { context: undefined });
        Reflect.deleteProperty(env.session, 'metadata');
        await act(async () => view.unmount());
    }
});
