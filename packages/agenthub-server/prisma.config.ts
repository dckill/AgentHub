import { defineConfig } from 'prisma/config';

// `prisma generate` only needs a syntactically valid datasource URL. Runtime
// database selection remains in storage/db.ts (PGlite by default), while real
// Postgres deployments always provide DATABASE_URL before querying or migrating.
const generateOnlyDatabaseUrl = 'postgresql://unused:unused@127.0.0.1:5432/agenthub';

export default defineConfig({
    schema: 'prisma/schema.prisma',
    datasource: { url: process.env.DATABASE_URL ?? generateOnlyDatabaseUrl },
});
