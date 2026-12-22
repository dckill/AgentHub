import { PGlite } from '@electric-sql/pglite';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

const root = resolve(__dirname, '../..');

// Compare database structures, so comments, whitespace and column ordering are immaterial.
async function schemaAfter(statements: string[]) {
    const db = new PGlite();
    try {
        for (const sql of statements) await db.exec(sql);
        const columns = await db.query(`
            SELECT table_name, column_name, udt_name, character_maximum_length, numeric_precision,
                   numeric_scale, datetime_precision, is_nullable, column_default
            FROM information_schema.columns WHERE table_schema = 'public'
            ORDER BY table_name, column_name`);
        // PostgreSQL creates a unique index for UNIQUE constraints. Compare it
        // once via pg_indexes, regardless of the spelling used by a migration.
        const constraints = await db.query(`
            SELECT conrelid::regclass::text AS relation, pg_get_constraintdef(oid) AS definition
            FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype IN ('p','f')
            ORDER BY relation, definition`);
        const indexes = await db.query(`
            SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY indexdef`);
        return { columns: columns.rows, constraints: constraints.rows, indexes: indexes.rows };
    } finally {
        await db.close();
    }
}

it('replays every migration and matches the structure generated from the Prisma schema', async () => {
    const migrations = resolve(root, 'prisma/migrations');
    const sql = readdirSync(migrations, { withFileTypes: true })
        .filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
        .map(name => readFileSync(resolve(migrations, name, 'migration.sql'), 'utf8'));
    const target = execFileSync(process.execPath, [
        require.resolve('prisma/build/index.js'), 'migrate', 'diff', '--from-empty',
        '--to-schema', 'prisma/schema.prisma', '--script',
    ], { cwd: root, encoding: 'utf8', timeout: 30_000 });
    const replay = await schemaAfter(sql);
    // Partial sweep indexes are maintained by SQL migrations, outside the Prisma model.
    const model = await schemaAfter([target, `
        CREATE INDEX "Session_active_lastActiveAt_idx" ON "Session" ("lastActiveAt") WHERE active = true;
        CREATE INDEX "Machine_active_lastActiveAt_idx" ON "Machine" ("lastActiveAt") WHERE active = true;
    `]);
    expect(replay).toEqual(model);
}, 60_000);
