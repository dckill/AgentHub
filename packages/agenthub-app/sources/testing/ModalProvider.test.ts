import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Modal } from '@/modal/ModalManager';
import { ModalProvider } from '@/modal/ModalProvider';

const { act, create } = require('react-test-renderer');
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock('react-native', () => ({
    Platform: { OS: 'android', select: () => ({}) },
    StyleSheet: { create: (s: unknown) => s },
    Modal: 'Dialog',
    KeyboardAvoidingView: 'Keyboard',
    TouchableWithoutFeedback: 'Backdrop',
    Animated: {
        View: 'AnimatedView',
        Value: class {
            interpolate() {
                return 1;
            }
        },
        timing: () => ({ start: vi.fn(), stop: vi.fn() }),
    },
    Text: 'Text',
    View: 'View',
}));
vi.mock('react-native-keyboard-controller', () => ({ KeyboardAvoidingView: 'Keyboard' }));
vi.mock('react-native-unistyles', () => ({ useUnistyles: () => ({ theme: { colors: { overlay: {} } } }) }));
vi.mock('@/text', () => ({ t: (k: string) => k }));
vi.mock('@/constants/Typography', () => ({ Typography: { default: () => ({}) } }));
vi.mock('@/components/glass', () => ({ GlassButton: 'Button', GlassTextField: 'Input' }));
vi.mock('@/modal/components/CustomModal', () => ({ CustomModal: 'Custom' }));
vi.mock('@/modal/components/CenteredModalFrame', () => ({
    CenteredModalFrame: ({ children, footer }: { children: React.ReactNode; footer: React.ReactNode }) =>
        React.createElement(React.Fragment, null, children, footer),
}));

let view: ReturnType<typeof create>;
const dialog = () => view.root.findByType('Dialog').props;
const buttons = () => view.root.findAllByType('Button');
beforeEach(() => {
    act(() => {
        view = create(React.createElement(ModalProvider, { children: null }));
    });
});
afterEach(() => {
    act(() => {
        Modal.hideAll();
        view.unmount();
    });
});

it('coalesces passive duplicates until dismissed and allows the next operation', () => {
    act(() => {
        Modal.alert('Saved');
        Modal.alert('Saved');
    });
    act(() => buttons()[0].props.onPress());
    expect(view.toJSON()).toBeNull();
    act(() => Modal.alert('Saved'));
    expect(dialog().accessibilityLabel).toBe('Saved');
});

it('runs each action once even when the same button is tapped twice', () => {
    const first = vi.fn(),
        second = vi.fn();
    act(() => {
        Modal.alert('Retry', '', [{ text: 'Go', onPress: first }]);
        Modal.alert('Retry', '', [{ text: 'Go', onPress: second }]);
    });
    const press = buttons()[0].props.onPress;
    act(() => {
        press();
        press();
    });
    expect(first).toHaveBeenCalledTimes(1);
    act(() => buttons()[0].props.onPress());
    expect(second).toHaveBeenCalledTimes(1);
});

it('keeps the typed name while notifications arrive and uses one Android resize and animation path', async () => {
    let result!: Promise<string | null>;
    act(() => {
        result = Modal.prompt('Rename');
    });
    const input = () => view.root.findByType('Input').props;
    expect(view.root.findByType('Keyboard').props).toMatchObject({
        enabled: true,
        automaticOffset: true,
        behavior: 'padding',
    });
    act(() => input().onChangeText('Mac'));
    act(() => Modal.alert('Connection'));
    expect(input().value).toBe('Mac');
    const submit = input().onSubmitEditing;
    act(() => {
        submit();
        submit();
    });
    await expect(result).resolves.toBe('Mac');
    expect(dialog().accessibilityLabel).toBe('Connection');
    expect(dialog().animationType).toBe('none');
    expect(view.root.findByType('Keyboard').props.enabled).toBe(false);
});

it('settles pending requests on Android back and hideAll', async () => {
    let confirm!: Promise<boolean>, prompt!: Promise<string | null>;
    act(() => {
        confirm = Modal.confirm('Proceed');
        prompt = Modal.prompt('Name');
    });
    act(() => dialog().onRequestClose());
    await expect(confirm).resolves.toBe(false);
    expect(dialog().accessibilityLabel).toBe('Name');
    act(() => Modal.hideAll());
    await expect(prompt).resolves.toBeNull();
});

it('resets consecutive prompts and ignores delayed events from the previous one', async () => {
    let first!: Promise<string | null>, second!: Promise<string | null>;
    act(() => {
        first = Modal.prompt('A', '', { defaultValue: 'first' });
        second = Modal.prompt('B', '', { defaultValue: 'second' });
    });
    const previous = dialog().onRequestClose;
    act(() => buttons()[1].props.onPress());
    act(() => previous());
    expect(view.root.findByType('Input').props.value).toBe('second');
    act(() => dialog().onRequestClose());
    await expect(first).resolves.toBe('first');
    await expect(second).resolves.toBeNull();
});

it('queues a custom sheet behind an active prompt and allows a nested confirmation', async () => {
    let name!: Promise<string | null>, answer!: Promise<boolean>;
    act(() => {
        name = Modal.prompt('Name');
        Modal.show({ component: () => null });
    });
    expect(dialog().accessibilityLabel).toBe('Name');
    act(() => dialog().onRequestClose());
    await expect(name).resolves.toBeNull();
    expect(view.root.findByType('Custom')).toBeDefined();
    act(() => {
        answer = Modal.confirm('Accept');
    });
    act(() => buttons()[1].props.onPress());
    await expect(answer).resolves.toBe(true);
    expect(view.root.findByType('Custom')).toBeDefined();
});
