import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { installNativeHost } from '@/testing/nativeHost';

const { act, create } = require('react-test-renderer');

afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
});

it.each([
    { width: 320, scale: 1, expected: 320 },
    { width: 1440, scale: 1, expected: 800 },
    { width: 320, scale: 2, expected: 320 },
])('keeps shared group content readable at $width px with text scale $scale', async ({ width, scale, expected }) => {
    installNativeHost();
    vi.doMock('@/utils/responsive', () => ({ getDeviceType: () => (width < 600 ? 'phone' : 'tablet') }));
    vi.doMock('@/utils/platform', () => ({ isRunningOnMac: () => false }));
    vi.doMock('@/components/ItemScaleContext', () => ({ useItemScale: () => (n: number) => n * scale }));
    vi.doMock('@/components/glass', () => ({ GlassSurface: 'GlassSurface' }));
    vi.doMock('@/constants/Typography', () => ({ Typography: { default: () => ({}) } }));
    const { Dimensions } = await import('react-native');
    vi.spyOn(Dimensions, 'get').mockReturnValue({ width, height: 780, scale: 2, fontScale: scale });
    const { ItemGroup } = await import('./ItemGroup');
    let view: ReturnType<typeof create>;
    await act(async () => {
        view = create(
            React.createElement(ItemGroup, { title: 'group title', footer: 'description', children: 'body' }),
        );
    });
    try {
        const container = view.root.findAllByType('View')[1].props.style;
        expect(container.width).toBe('100%');
        expect(Math.min(width, container.maxWidth)).toBe(expected);
        const labels = view.root.findAllByType('Text');
        expect(labels).toHaveLength(2);
        for (const label of labels) {
            const style = Object.assign({}, ...label.props.style);
            expect(style.fontSize).toBe(14 * scale);
            expect(style.lineHeight).toBeGreaterThanOrEqual(style.fontSize);
            expect(label.props.numberOfLines).toBeUndefined();
            expect(style.height).toBeUndefined();
        }
    } finally {
        await act(async () => view.unmount());
    }
});
