import pg from 'pg';
import { attachDatabasePool } from '@vercel/functions';
import { HttpError } from './http.js';

const { Pool, types } = pg;

// int8 (count(*), bigint columns) as JS numbers. Every bigint we store fits safely.
types.setTypeParser(20, (v) => parseInt(v, 10));
// numeric as JS numbers.
types.setTypeParser(1700, (v) => parseFloat(v));

/**
 * Finds the Postgres connection string. The Vercel Marketplace (Neon) adds
 * DATABASE_URL by default, or <PREFIX>_DATABASE_URL when a custom prefix is chosen.
 */
export function databaseUrl() {
  const env = process.env;
  if (env.DATABASE_URL) return env.DATABASE_URL;
  if (env.POSTGRES_URL) return env.POSTGRES_URL;
  const keys = Object.keys(env).sort();
  for (const k of keys) {
    if (/_DATABASE_URL$/.test(k) && env[k]) return env[k];
  }
  for (const k of keys) {
    if (/_POSTGRES_URL$/.test(k) && env[k]) return env[k];
  }
  return null;
}

function poolConfig(raw) {
  const u = new URL(raw);
  const mode = (u.searchParams.get('sslmode') || '').toLowerCase();
  for (const k of ['sslmode', 'channel_binding', 'sslrootcert', 'sslcert', 'sslkey', 'uselibpqcompat']) u.searchParams.delete(k);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const local = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '';
  const ssl = mode === 'disable' || (local && !mode) ? false : { rejectUnauthorized: true };
  return {
    connectionString: u.toString(),
    ssl,
    max: 5,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
    query_timeout: 20_000,
    application_name: 'collect-app',
  };
}

let pool = null;

export function hasDatabase() {
  return !!databaseUrl();
}

export function getPool() {
  if (pool) return pool;
  const url = databaseUrl();
  if (!url) throw new HttpError(503, 'setup_required', 'The database isn’t connected yet.');
  pool = new Pool(poolConfig(url));
  pool.on('error', (err) => console.error('[db] idle client error', err && err.message));
  try {
    attachDatabasePool(pool);
  } catch (e) {
    // Only matters on Vercel; ignore elsewhere.
  }
  return pool;
}

export async function q(text, params) {
  return getPool().query(text, params);
}

/** Runs fn(client) inside a transaction. */
export async function tx(fn) {
  const client = await getPool().connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch (e2) {
      broken = true; // the connection is unusable; discard it on release
    }
    throw e;
  } finally {
    client.release(broken || undefined);
  }
}
