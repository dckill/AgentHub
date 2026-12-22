import { describe, expect, it } from 'vitest';
import { darkTheme, lightTheme } from '@/theme';
import {
    getAgentLabelChipVisuals,
    getProjectCardVisuals,
    getSessionStateChip,
    getSessionRowVisuals,
    getSessionSurfaces,
} from './sessionListVisuals';

describe('getSessionStateChip', () => {
    it('maps active work states to AgentHub chip tones', () => {
        expect(getSessionStateChip('thinking', 'Pensando')).toEqual({ label: 'Pensando', tone: 'running' });
        expect(getSessionStateChip('permission_required', 'Permiso')).toEqual({ label: 'Permiso', tone: 'pending' });
        expect(getSessionStateChip('waiting', 'Listo')).toEqual({ label: 'Listo', tone: 'active' });
        expect(getSessionStateChip('disconnected', 'Sin conexión')).toEqual({ label: 'Sin conexión', tone: 'offline' });
    });
});

describe.each([lightTheme, darkTheme])('session list surfaces', (theme) => {
    it('reserves the tinted surface for the project heading and highlights selected sessions', () => {
        const card = getProjectCardVisuals(theme);
        expect(card.backgroundColor).toBe(theme.dark ? '#14181C' : '#FFFFFF');
        expect(getSessionRowVisuals(theme).backgroundColor).toBe(card.backgroundColor);
        expect(getSessionSurfaces(theme).heading).toBe(theme.dark ? '#222B33' : '#EDF3F8');
        expect(getSessionRowVisuals(theme, true).backgroundColor).toBe(theme.colors.accentSoft);
    });

    it('distinguishes Codex and Claude with readable text on each badge', () => {
        const codex = getAgentLabelChipVisuals(theme, 'codex');
        const claude = getAgentLabelChipVisuals(theme, 'claude');
        expect(codex.backgroundColor).not.toBe(claude.backgroundColor);
        for (const chip of [codex, claude]) {
            const luminances = [chip.backgroundColor, chip.textColor].map((hex) => {
                const [r, g, b] = hex
                    .slice(1)
                    .match(/../g)!
                    .map((channel) => {
                        const value = parseInt(channel, 16) / 255;
                        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
                    });
                return 0.2126 * r + 0.7152 * g + 0.0722 * b;
            });
            expect((Math.max(...luminances) + 0.05) / (Math.min(...luminances) + 0.05)).toBeGreaterThanOrEqual(4.5);
        }
    });
});
