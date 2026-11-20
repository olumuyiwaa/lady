#!/usr/bin/env node
/**
 * Runs `prisma migrate deploy` against a DIRECT database connection.
 *
 * Migrations take a Postgres advisory lock, which does not work through
 * Neon's pooled endpoint (the "-pooler" host, pgbouncer): the lock times out
 * with P1002. The app itself should keep using the pooled DATABASE_URL.
 *
 * Connection used, first match wins:
 *   1. DIRECT_URL                      (set this explicitly if you can)
 *   2. DATABASE_URL minus "-pooler"    (Neon: same database, direct endpoint)
 *   3. DATABASE_URL as is
 */
const { spawnSync } = require('child_process');

// Plain node does not read .env the way the prisma CLI does, so do it here (a no-op on Render).
try {
  require('dotenv').config();
} catch (_) {
  /* dotenv not installed: rely on the real environment */
}

const direct =
  process.env.DIRECT_URL ||
  (process.env.DATABASE_URL || '').replace(/(@[^/.:]+)-pooler(\.)/, '$1$2');

if (!direct) {
  console.error('DATABASE_URL (or DIRECT_URL) is not set');
  process.exit(1);
}

const result = spawnSync('npx', ['prisma', 'migrate', 'deploy'], {
  stdio: 'inherit',
  env: { ...process.env, DATABASE_URL: direct },
});
process.exit(result.status === null ? 1 : result.status);
