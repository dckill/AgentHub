import { expect, it } from 'vitest';
import { listMarkerLayout } from './listLayout';

it('anchors every marker to the first line at all font and chat scales', () => {
    for (const scale of [0.5, 0.8, 1]) {
        for (const fontScale of [1, 1.35, 2]) {
            const s = (value: number) => Math.round(value * scale);
            const marker = listMarkerLayout(s, fontScale, 3);
            expect(marker.marginTop * 2 + marker.height).toBeCloseTo(s(24) * fontScale);
            expect(marker.width).toBeGreaterThanOrEqual(3 * s(11) * fontScale * 0.65);
        }
    }
});
