import React from 'react';
import { expect, it, vi } from 'vitest';
import { ChatImage, LinkedImage, ProjectImage } from './ChatImage';

const { act, create } = require('react-test-renderer');
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const read = vi.hoisted(() => vi.fn());
vi.mock('react-native', () => ({
    ActivityIndicator: 'Spinner', Pressable: 'Button', Text: 'Text', View: 'View', Modal: 'Dialog',
    useWindowDimensions: () => ({ width: 320, height: 568 }),
}));
vi.mock('react-native-unistyles', () => ({useUnistyles: () => ({theme: {colors:{}}})}));
vi.mock('react-native-safe-area-context', () => ({useSafeAreaInsets: () => ({top:20})}));
vi.mock('expo-image', () => ({Image:'Image'}));
vi.mock('@/modal', () => ({Modal:{confirm:vi.fn()}}));
vi.mock('@/text', () => ({t:(key:string) => key}));
vi.mock('@/sync/sync', () => ({sync:{getAccountGeneration:()=>1}}));
vi.mock('@/utils/filePreviewLoader', () => ({loadFilePreviewContent:read}));

it('fits a narrow screen, opens a closable dialog and offers a retry on decode failure', async () => {
    const retry = vi.fn();
    let view: ReturnType<typeof create>;
    await act(async () => { view = create(React.createElement(ChatImage, {name:'图.png',uri:'data:image/png;base64,x',retry})); });
    const button = () => view.root.findAllByType('Button')[0];
    expect(button().props.style.width).toBeLessThanOrEqual(248);
    await act(async () => button().props.onPress());
    expect(view.root.findByType('Dialog').props.visible).toBe(true);
    await act(async () => view.root.findByType('Dialog').props.onRequestClose());
    await act(async () => view.root.findByType('Image').props.onError());
    expect(button().props.accessibilityLabel).toBe('common.retry');
    await act(async () => button().props.onPress());
    expect(retry).toHaveBeenCalledOnce();
    await act(async () => view.unmount());
});

it('loads URLs on tap only and never shows an earlier private link after navigation', async () => {
    let view: ReturnType<typeof create>;
    const link = (uri: string) => React.createElement(LinkedImage,{uri});
    await act(async () => { view = create(link('https://img.example/a.jpg')); });
    expect(view.root.findAllByType('Image')).toHaveLength(0);
    await act(async () => view.root.findByType('Button').props.onPress());
    expect(view.root.findByType('Image').props.source.uri).toBe('https://img.example/a.jpg');
    await act(async () => view.update(link('https://img.example/b.jpg')));
    expect(view.root.findAllByType('Image')).toHaveLength(0);
    await act(async () => view.unmount());
});

it('cancels an old file read when the same path moves to another session', async () => {
    let view: ReturnType<typeof create>;
    let finish!: (value: object) => void;
    read.mockReturnValueOnce(new Promise(resolve => {finish = resolve;}));
    const file = (sessionId:string) => React.createElement(ProjectImage, {sessionId,path:'/repo/image.png'});
    await act(async () => { view = create(file('a')); });
    expect(read).not.toHaveBeenCalled();
    await act(async () => { void view.root.findByType('Button').props.onPress(); });
    await act(async () => view.update(file('b')));
    expect(read.mock.calls[0][0].signal.aborted).toBe(true);
    await act(async () => finish({imageUri:'old'}));
    expect(view.root.findAllByType('Image')).toHaveLength(0);
    read.mockResolvedValueOnce({imageUri:'new'});
    await act(async () => view.root.findByType('Button').props.onPress());
    expect(view.root.findByType('Image').props.source.uri).toBe('new');
    await act(async () => view.unmount());
});
