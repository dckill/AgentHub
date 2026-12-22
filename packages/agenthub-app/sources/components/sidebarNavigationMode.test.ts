import { describe, expect, it } from 'vitest';
import { getSessionSidebarWidth, getSidebarNavigationMode } from './sidebarNavigationMode';

describe('getSidebarNavigationMode', () => {
    it('keeps the native drawer navigator state shape stable across authentication changes', () => {
        expect(getSidebarNavigationMode(false, 'android')).toBe('drawer');
        expect(getSidebarNavigationMode(true, 'android')).toBe('drawer');
        expect(getSidebarNavigationMode(false, 'ios')).toBe('drawer');
        expect(getSidebarNavigationMode(true, 'ios')).toBe('drawer');
    });

    it('does not construct the drawer tree before Web authentication', () => {
        expect(getSidebarNavigationMode(false, 'web')).toBe('slot');
        expect(getSidebarNavigationMode(true, 'web')).toBe('drawer');
    });
});

describe('getSessionSidebarWidth', () => {
    it.each([1280, 1440, 1920, 2560, 3827, 3840])('uses a full third of a %i px landscape browser', (width) => {
        expect(getSessionSidebarWidth(width, 900, true)).toBe(Math.ceil(width / 3));
    });

    it('retains existing portrait and native drawer sizing', () => {
        expect(getSessionSidebarWidth(1024, 1366, true)).toBe(307);
        expect(getSessionSidebarWidth(1920, 1080, false)).toBe(360);
        expect(getSessionSidebarWidth(720, 1280, false)).toBe(250);
    });
});
