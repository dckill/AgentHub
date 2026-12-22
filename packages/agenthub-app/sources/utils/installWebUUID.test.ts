import { afterEach, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';

afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
});

it('creates a device ID on a LAN page with only getRandomValues', async () => {
    const getRandomValues = vi.fn((bytes: Uint8Array) => webcrypto.getRandomValues(bytes));
    vi.stubGlobal('crypto', { getRandomValues });
    await import('./installWebUUID.web');
    const id = crypto.randomUUID();
    expect(id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    expect(crypto.randomUUID()).not.toBe(id);
    expect(getRandomValues).toHaveBeenCalledTimes(2);
});

it('keeps the browser UUID function on secure origins', async () => {
    const randomUUID = vi.fn();
    vi.stubGlobal('crypto', { randomUUID, getRandomValues: vi.fn() });
    await import('./installWebUUID.web');
    expect(crypto.randomUUID).toBe(randomUUID);
});

it('leaves UUID generation unavailable without secure randomness', async () => {
    vi.stubGlobal('crypto', {});
    await import('./installWebUUID.web');
    expect(crypto.randomUUID).toBeUndefined();
});
