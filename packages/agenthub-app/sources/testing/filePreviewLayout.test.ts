import React from 'react';
import { beforeAll, expect, it, vi } from 'vitest';
import { installNativeHost } from './nativeHost';

beforeAll(installNativeHost);

it('keeps the same scroll host and search state through repeated previews', async () => {
    const { MobileFileBrowser } = await import('@/components/MobileFileBrowser');
    const { act, create } = require('react-test-renderer');
    const h = React.createElement;
    const { ScrollView, TextInput, Text } = await import('react-native');
    function List() {
        const [value, setValue] = React.useState('');
        return h(ScrollView, null, h(TextInput, { value, onChangeText: setValue }));
    }
    const screen = (open: boolean) =>
        h(MobileFileBrowser, { preview: open ? h(Text, null, 'note.md') : null, children: h(List) });
    let view: ReturnType<typeof create>;
    await act(async () => {
        view = create(screen(false));
    });
    try {
        const scroll = view.root.findByType('ScrollView');
        await act(async () => view.root.findByType('TextInput').props.onChangeText('note'));
        for (const open of [true, false, true, false]) {
            await act(async () => view.update(screen(open)));
            expect(view.root.findByType('ScrollView')).toBe(scroll);
            expect(view.root.findByType('TextInput').props.value).toBe('note');
            expect(view.root.findAllByProps({ importantForAccessibility: 'no-hide-descendants' }).length > 0).toBe(
                open,
            );
        }
    } finally {
        await act(async () => view.unmount());
    }
});
it('exposes both markdown modes and switches selection without changing the file', async () => {
    const { MarkdownModeTabs } = await import('@/components/FileViewerHeader');
    const { act, create } = require('react-test-renderer');
    const change = vi.fn();
    const screen = (mode: 'source' | 'preview') => React.createElement(MarkdownModeTabs, { mode, onChange: change });
    let view: ReturnType<typeof create>;
    await act(async () => {
        view = create(screen('source'));
    });
    try {
        const tabs = () =>
            view.root.findAllByType('Pressable').filter((node: any) => node.props.accessibilityRole === 'tab');
        expect(tabs().map((node: any) => node.props.accessibilityState.selected)).toEqual([true, false]);
        await act(async () => tabs()[1].props.onPress());
        expect(change).toHaveBeenCalledWith('preview');
        await act(async () => view.update(screen('preview')));
        expect(tabs().map((node: any) => node.props.accessibilityState.selected)).toEqual([false, true]);
    } finally {
        await act(async () => view.unmount());
    }
});
