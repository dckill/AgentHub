import React from 'react';
import { it, expect, vi } from 'vitest';
import { installNativeHost } from './nativeHost';

it('changes composer groups without changing the selection and closes once after choosing', async () => {
    installNativeHost();
    vi.doMock('@/components/haptics', () => ({ hapticsLight: vi.fn() }));
    const { act, create } = require('react-test-renderer');
    const { AgentInputSettingsOverlay } = await import('@/components/AgentInputSettingsOverlay');
    const dismiss = vi.fn();
    const model = vi.fn();
    const effort = vi.fn();
    const options = [
        { name: 'First', key: 'first' },
        { name: 'Second', key: 'second' },
    ];
    const props = {
        isCodex: true,
        isWide: false,
        availableModes: options,
        permissionModeKey: 'second',
        availableModels: options,
        modelModeKey: 'first',
        availableEffortLevels: options,
        effortLevelKey: 'first',
        onDismiss: dismiss,
        onModelModeChange: model,
        onEffortLevelChange: effort,
        withSandboxSuffix: (label: string) => label,
    };
    let view: ReturnType<typeof create>;
    const controls = (role: string) => view.root.findAllByProps({ accessibilityRole: role });
    try {
        await act(async () => {
            view = create(React.createElement(AgentInputSettingsOverlay, props));
        });
        expect(controls('tab')).toHaveLength(3);
        expect(controls('radio')[1].props.accessibilityState.checked).toBe(true);
        await act(async () => controls('tab')[1].props.onPress());
        expect(controls('radio')[0].props.accessibilityState.checked).toBe(true);
        expect(model).not.toHaveBeenCalled();
        await act(async () => controls('radio')[1].props.onPress());
        expect(model).toHaveBeenCalledExactlyOnceWith(options[1]);
        expect(dismiss).toHaveBeenCalledTimes(1);
        await act(async () => controls('tab')[2].props.onPress());
        await act(async () => controls('radio')[1].props.onPress());
        expect(effort).toHaveBeenCalledExactlyOnceWith(options[1]);
        await act(async () =>
            view.update(React.createElement(AgentInputSettingsOverlay, { ...props, availableEffortLevels: [] })),
        );
        expect(controls('tab')).toHaveLength(2);
        expect(controls('tab')[1].props.accessibilityState.selected).toBe(true);
        await act(async () => view.root.findByType('Modal').props.onRequestClose());
        expect(dismiss).toHaveBeenCalledTimes(3);
    } finally {
        await act(async () => view?.unmount());
        vi.unstubAllGlobals();
    }
});
