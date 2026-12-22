import React from 'react';
import { expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
    Platform: { OS: 'web' },
    StyleSheet: { create: (styles: unknown) => styles },
    Switch: 'NativeSwitch',
}));
vi.mock('react-native-unistyles', () => ({
    useUnistyles: () => ({
        theme: {
            colors: {
                switch: {
                    track: { inactive: 'gray', active: 'orange' },
                    thumb: { inactive: 'white', active: 'white' },
                },
            },
        },
    }),
}));
vi.mock('./Deferred', () => ({ Deferred: ({ children }: { children: React.ReactNode }) => children }));

it('keeps the web switch at its natural size inside a clickable 44px label', async () => {
    const { Switch } = await import('./Switch');
    const onValueChange = vi.fn();
    const rendered = Switch({ accessibilityLabel: 'Example', value: true, onValueChange });
    const label = rendered.props.children;
    const control = label.props.children;

    expect(label.type).toBe('label');
    expect(label.props.style).toMatchObject({ minWidth: 44, minHeight: 44, alignItems: 'center' });
    expect(control.props.style).toBeUndefined();
    expect(control.props).toMatchObject({ accessibilityLabel: 'Example', value: true, onValueChange });
});
