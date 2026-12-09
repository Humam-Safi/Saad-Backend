import pg from 'pg';
import { config } from '../config.js';

// numeric and bigint come back as strings by default; the catalog only uses values that fit in a JS number.
pg.types.setTypeParser(1700, (v) => (v === null ? null : parseFloat(v)));
pg.types.setTypeParser(20, (v) => (v === null ? null : parseInt(v, 10)));

let driver = null;

async function createDriver() {
  if (config.databaseUrl) {
    const pool = new pg.Pool({
      connectionString: config.databaseUrl,
      max: Number(process.env.DB_POOL_MAX || 5),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 15_000, // serverless Postgres may need a few seconds to wake up
    });
    pool.on('error', (err) => console.error('[db] idle client error', err.message));
    return {
      kind: 'postgres',
      query: (text, params) => pool.query(text, params),
      exec: (sql) => pool.query(sql),
      async tx(fn) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const q = (text, params) => client.query(text, params);
          q.exec = (sql) => client.query(sql);
          const result = await fn(q);
          await client.query('COMMIT');
          return result;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        } finally {
          client.release();
        }
      },
      close: () => pool.end(),
    };
  }

  // Local development / tests: embedded Postgres (WASM), no database server needed.
  const { PGlite } = await import('@electric-sql/pglite');
  if (config.pgliteDir) {
    // PGlite only creates the last folder, so make sure the parents exist (e.g. ./.data).
    const { mkdirSync } = await import('node:fs');
    const path = await import('node:path');
    mkdirSync(path.dirname(path.resolve(config.pgliteDir)), { recursive: true });
  }
  const toNumber = (v) => (v === null ? null : Number(v));
  const db = new PGlite(config.pgliteDir || undefined, {
    parsers: { 20: toNumber, 1700: toNumber },
  });
  await db.waitReady;
  return {
    kind: 'pglite',
    query: (text, params) => db.query(text, params),
    exec: (sql) => db.exec(sql),
    tx: (fn) =>
      db.transaction((t) => {
        const q = (text, params) => t.query(text, params);
        q.exec = (sql) => t.exec(sql);
        return fn(q);
      }),
    close: () => db.close(),
  };
}

export async function initDb() {
  if (!driver) driver = await createDriver();
  return driver;
}

function ensure() {
  if (!driver) throw new Error('Database not initialised. Call initDb() first.');
  return driver;
}

export const db = {
  get kind() {
    return ensure().kind;
  },
  query: (text, params = []) => ensure().query(text, params),
  exec: (sql) => ensure().exec(sql),
  tx: (fn) => ensure().tx(fn),
  async one(text, params = []) {
    const { rows } = await ensure().query(text, params);
    return rows[0] ?? null;
  },
  async many(text, params = []) {
    const { rows } = await ensure().query(text, params);
    return rows;
  },
};

export async function closeDb() {
  if (driver) {
    await driver.close();
    driver = null;
  }
}
