import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetBrowserSession, rememberBrowserSession, restoreBrowserSession } from './browserSession';

const credentials = { token: 'example-api-token', secret: 'example-account-secret' };
const server = 'https://api.example.test';
const week = 7 * 24 * 60 * 60 * 1000;

function storage() {
    const values = new Map<string, string>();
    return {
        values,
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
    };
}

describe('browser QR login on LAN HTTP', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.stubGlobal(
            'window',
            Object.assign(new EventTarget(), {
                localStorage: storage(),
                sessionStorage: storage(),
                location: { reload: vi.fn() },
                setTimeout,
                clearTimeout,
                isSecureContext: false,
            }),
        );
        vi.stubGlobal('document', new EventTarget());
    });
    afterEach(async () => {
        await forgetBrowserSession();
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });
    it('restores across refresh without extending the original seven days', async () => {
        await rememberBrowserSession(credentials, server);
        for (const store of [window.localStorage, window.sessionStorage]) {
            const serialized = JSON.stringify([...store.values.values()]);
            expect(serialized).not.toContain(credentials.token);
            expect(serialized).not.toContain(credentials.secret);
        }
        vi.advanceTimersByTime(week - 1);
        expect(await restoreBrowserSession(server)).toEqual(credentials);
        vi.advanceTimersByTime(1);
        expect(window.location.reload).toHaveBeenCalledOnce();
        expect(await restoreBrowserSession(server)).toBeNull();
        expect(window.localStorage.values.size).toBe(0);
    });
    it('does not restore in another tab, on a different server or after logout', async () => {
        await rememberBrowserSession(credentials, server);
        window.sessionStorage.values.clear();
        expect(await restoreBrowserSession(server)).toBeNull();
        await rememberBrowserSession(credentials, server);
        expect(await restoreBrowserSession('https://other.example.test')).toBeNull();
        await rememberBrowserSession(credentials, server);
        await forgetBrowserSession();
        expect(await restoreBrowserSession(server)).toBeNull();
        expect(window.sessionStorage.values.size).toBe(0);
        expect(window.localStorage.values.size).toBe(0);
    });
    it('rechecks expiration when a suspended page becomes visible', async () => {
        await rememberBrowserSession(credentials, server);
        vi.setSystemTime(Date.now() + week + 1);
        document.dispatchEvent(new Event('visibilitychange'));
        expect(window.location.reload).toHaveBeenCalledOnce();
    });
});
