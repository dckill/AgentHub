import React from 'react';
const { act, create } = require('react-test-renderer') as {
    act: (callback: () => Promise<void>) => Promise<void>;
    create: (element: React.ReactElement) => {
        update: (element: React.ReactElement) => void;
        unmount: () => void;
        root: {
            findAllByProps: (
                props: object,
            ) => Array<{ props: { accessibilityState: { checked: boolean }; onPress: () => void } }>;
        };
    };
};
import { expect, it, vi } from 'vitest';
import { DuplicateSheet } from './DuplicateSheet';

const state = vi.hoisted(() => ({
    row: {
        id: 's',
        activeAt: 0,
        metadata: { machineId: 'm', path: '/repo', flavor: 'codex', codexThreadId: 'thread' },
    },
    list: vi.fn(async () => ({
        type: 'success',
        points: [
            { itemId: 'a', timestamp: 100, text: 'same' },
            { itemId: 'b', timestamp: 200, text: 'same' },
        ],
    })),
    fork: vi.fn(async () => ({ type: 'success', sessionId: 'child' })),
    push: vi.fn(),
}));
vi.mock('react-native', () => ({
    ActivityIndicator: 'Spinner',
    Pressable: 'Pressable',
    ScrollView: 'Scroll',
    Text: 'Text',
    View: 'View',
    useWindowDimensions: () => ({ height: 568, width: 320 }),
}));
vi.mock('react-native-unistyles', () => ({
    StyleSheet: { create: () => ({}) },
    useUnistyles: () => ({ theme: { colors: { button: { primary: { tint: 'white' } } } } }),
}));
vi.mock('@/components/glass', () => ({ GlassSurface: 'Glass' }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'a1000000-0000-4000-8000-000000000001' }));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: state.push }) }));
vi.mock('@/modal', () => ({ Modal: { alert: vi.fn() } }));
vi.mock('@/text', () => ({ getCurrentLanguage: () => 'en', t: (key: string) => key }));
vi.mock('@/sync/storage', () => ({ useSession: () => state.row }));
vi.mock('@/sync/sync', () => ({ sync: { getAccountGeneration: () => 1 } }));
vi.mock('@/sync/ops', () => ({ codexListRewindPoints: state.list, forkAndSpawn: state.fork }));

it('preserves the manual choice through heartbeat renders and only spawns once on double tap', async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const render = () =>
        React.createElement(DuplicateSheet, { sessionId: 's', initialRewindPointId: 'a', onClose: vi.fn() });
    let view!: ReturnType<typeof create>;
    await act(async () => {
        view = create(render());
    });
    const rows = () => view.root.findAllByProps({ accessibilityRole: 'radio' });
    expect(rows()[1].props.accessibilityState.checked).toBe(true);
    expect(view.root.findAllByProps({ 'aria-checked': true })).toHaveLength(1);
    await act(async () => {
        rows()[0].props.onPress();
    });
    for (let tick = 1; tick <= 5; tick++) {
        state.row = { ...state.row, activeAt: tick };
        await act(async () => {
            view.update(render());
        });
    }
    expect(state.list).toHaveBeenCalledOnce();
    expect(rows()[0].props.accessibilityState.checked).toBe(true);
    const submit = view.root.findAllByProps({ accessibilityRole: 'button' }).at(-1)!.props.onPress;
    await act(async () => {
        submit();
        submit();
    });
    expect(state.fork).toHaveBeenCalledOnce();
    expect(state.fork).toHaveBeenCalledWith(expect.objectContaining({ codexThreadId: 'thread' }), {
        cutAfterItemId: 'b',
        forkedFromMessageId: undefined,
        includeAnswer: false,
        operationId: 'a1000000-0000-4000-8000-000000000001',
    });
    expect(state.push).toHaveBeenCalledWith('/session/child');
    await act(async () => {
        view.unmount();
    });
});
