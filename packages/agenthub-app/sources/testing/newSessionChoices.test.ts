import React from 'react';
import { it, expect, vi } from 'vitest';
import { installNativeHost } from './nativeHost';

it('selects a new-session model and permission directly and dismisses the agent menu without cycling', async () => {
    installNativeHost();
    vi.doMock('@/auth/AuthContext', () => ({ useAuth: () => ({ credentials: null }) }));
    vi.doMock('@/components/MultiTextInput', () => ({ MultiTextInput: 'TextInput', MULTI_TEXT_INPUT_LINE_HEIGHT: 20 }));
    const { act, create } = require('react-test-renderer');
    const { default: Screen } = await import('@/app/(app)/new/index');
    const { useNewSessionDraft } = await import('@/hooks/useNewSessionDraft');
    const { t } = await import('@/text');
    let view: ReturnType<typeof create>;
    const open = async (label: string) => {
        const control = view.root
            .findAllByType('Pressable')
            .find((item: any) => item.props.accessibilityLabel?.startsWith(label));
        expect(control, label).toBeTruthy();
        await act(async () => control.props.onPress());
        return view.root.findByType('Modal').findAllByProps({ accessibilityRole: 'radio' });
    };
    try {
        await act(async () => {
            view = create(React.createElement(Screen));
        });
        const draft = useNewSessionDraft.getState();
        const agents = await open(t('newSession.setup.agent.title'));
        expect(agents).toHaveLength(2);
        expect(useNewSessionDraft.getState().agentType).toBe(draft.agentType);
        await act(async () => view.root.findByType('Modal').props.onRequestClose());
        expect(useNewSessionDraft.getState().agentType).toBe(draft.agentType);
        const models = await open(t('agentInput.model.title'));
        expect(models.length).toBeGreaterThan(1);
        const last = models[models.length - 1];
        const name = last.props.accessibilityLabel;
        await act(async () => last.props.onPress());
        expect(view.root.findAllByType('Modal')).toHaveLength(0);
        expect(
            (await open(t('agentInput.model.title'))).find((item: any) => item.props.accessibilityState.checked).props
                .accessibilityLabel,
        ).toEqual(name);
        await act(async () => view.root.findByType('Modal').props.onRequestClose());
        const permissions = await open(t('newSession.setup.permission.title'));
        const permission = permissions.find((item: any) => !item.props.accessibilityState.checked);
        await act(async () => permission.props.onPress());
        expect(useNewSessionDraft.getState().permissionMode).not.toBe(draft.permissionMode);
    } finally {
        await act(async () => view?.unmount());
        vi.unstubAllGlobals();
    }
});
