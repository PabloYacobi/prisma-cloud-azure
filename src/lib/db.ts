import pg from 'pg';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { config } from './config.js';
import { log } from './log.js';

let pool: pg.Pool | undefined;

// Passwordless login to Azure Database for PostgreSQL: the user-assigned
// managed identity is a Microsoft Entra admin of the server, and its access
// token is the password. Tokens last ~1 h; pg calls this on every new connection.
async function entraToken(): Promise<string> {
  const { DefaultAzureCredential } = await import('@azure/identity');
  const cred = new DefaultAzureCredential({ managedIdentityClientId: config.azureClientId || undefined });
  const tok = await cred.getToken('https://ossrdbms-aad.database.windows.net/.default');
  return tok.token;
}

export function db(): pg.Pool {
  if (!pool) {
    const usesEntra = !config.pg.password && !!config.azureClientId;
    pool = new pg.Pool({
      host: config.pg.host,
      port: config.pg.port,
      database: config.pg.database,
      user: config.pg.user,
      password: usesEntra ? entraToken : config.pg.password,
      ssl: config.pg.ssl ? { rejectUnauthorized: true } : undefined,
      max: 5,
      idleTimeoutMillis: 10_000,
    });
    log('info', 'db pool', { host: config.pg.host, auth: usesEntra ? 'entra-managed-identity' : 'password' });
  }
  return pool;
}

export async function closeDb() {
  if (pool) { await pool.end(); pool = undefined; }
}

// Idempotent migrations, serialized across replicas with an advisory lock.
export async function migrate() {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');
  const files = (await readdir(dir)).filter(f => f.endsWith('.sql')).sort();
  const c = await db().connect();
  try {
    await c.query('select pg_advisory_lock(7700001)');
    await c.query('create table if not exists schema_migrations (name text primary key, applied_at timestamptz default now())');
    for (const f of files) {
      const done = await c.query('select 1 from schema_migrations where name=$1', [f]);
      if (done.rowCount) continue;
      await c.query('begin');
      await c.query(await readFile(path.join(dir, f), 'utf8'));
      await c.query('insert into schema_migrations(name) values ($1)', [f]);
      await c.query('commit');
      log('info', 'migration applied', { file: f });
    }
  } catch (e) {
    await c.query('rollback').catch(() => {});
    throw e;
  } finally {
    await c.query('select pg_advisory_unlock(7700001)').catch(() => {});
    c.release();
  }
}

// Replaces `flock /run/lock/prisma-ingesta.lock` on the VPS: on Azure there can
// be several replicas, so the lock must live in the shared database.
export async function withJobLock<T>(key: number, fn: () => Promise<T>): Promise<{ skipped: true } | { skipped: false; value: T }> {
  const c = await db().connect();
  try {
    const r = await c.query<{ ok: boolean }>('select pg_try_advisory_lock($1) as ok', [key]);
    if (!r.rows[0].ok) return { skipped: true };
    try {
      return { skipped: false, value: await fn() };
    } finally {
      await c.query('select pg_advisory_unlock($1)', [key]);
    }
  } finally {
    c.release();
  }
}

export const LOCKS = { ingest: 7710001, pass: 7710002 } as const;
