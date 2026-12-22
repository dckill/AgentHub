import React from 'react';
import { expect, it, vi } from 'vitest';
import { useDraft } from './useDraft';

const { act, create } = require('react-test-renderer');
const mock = vi.hoisted(() => ({ focused: true, sessions: { a: { draft: '旧稿' }, b: { draft: '另一稿' } } }));
vi.mock('react-native', () => ({ AppState: { addEventListener: () => ({ remove: vi.fn() }) } }));
vi.mock('@react-navigation/native', () => ({ useIsFocused: () => mock.focused }));
vi.mock('@/sync/storage', () => ({ storage: { getState: () => ({
    sessions: mock.sessions,
    updateSessionDraft: (id: 'a'|'b', draft: string) => { mock.sessions[id].draft = draft; },
}) } }));

it('restores on focus, persists the latest edit on switch, and never resurrects sent text', async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    let edit!: (value: string) => void;
    let clear!: () => void;
    let displayed = '';
    function Harness({ id }: { id: string }) {
        const [value, setValue] = React.useState('');
        displayed = value;
        edit = setValue;
        clear = useDraft(id, value, setValue).clearDraft;
        return null;
    }
    let view: ReturnType<typeof create>;
    await act(async () => { view = create(React.createElement(Harness, { id: 'a' })); });
    expect(displayed).toBe('旧稿');
    await act(async () => edit('最后一次输入'));
    await act(async () => view.update(React.createElement(Harness, { id: 'b' })));
    expect(mock.sessions.a.draft).toBe('最后一次输入');
    expect(displayed).toBe('另一稿');
    await act(async () => edit('发送'));
    await act(async () => { clear(); edit(''); });
    await act(async () => view.unmount());
    expect(mock.sessions.b.draft).toBeFalsy();
});
