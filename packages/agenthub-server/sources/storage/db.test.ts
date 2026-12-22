import { afterEach, describe, expect, it, vi } from 'vitest';

const originalProvider = process.env.DB_PROVIDER;
const originalUrl = process.env.DATABASE_URL;

afterEach(async () => {
    vi.resetModules();
    if (originalProvider === undefined) delete process.env.DB_PROVIDER;
    else process.env.DB_PROVIDER = originalProvider;
    if (originalUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalUrl;
});

describe('database provider selection', () => {
    it('uses the in-memory PGlite adapter when no Postgres configuration exists', async () => {
        delete process.env.DB_PROVIDER;
        delete process.env.DATABASE_URL;
        const storage = await import('./db');

        expect(storage.getPGlite()).not.toBeNull();
        await storage.disconnectDatabase();
    });

    it('uses the Postgres adapter when DATABASE_URL is configured', async () => {
        delete process.env.DB_PROVIDER;
        process.env.DATABASE_URL = 'postgresql://user:password@127.0.0.1:5432/agenthub';
        const storage = await import('./db');

        expect(storage.getPGlite()).toBeNull();
        await storage.disconnectDatabase();
    });

    it('rejects an explicit Postgres provider without a connection string', async () => {
        process.env.DB_PROVIDER = 'postgres';
        delete process.env.DATABASE_URL;

        await expect(import('./db')).rejects.toThrow('DATABASE_URL is required when DB_PROVIDER=postgres');
    });
});
