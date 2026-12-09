import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { db, initDb, closeDb } from './index.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');

export async function migrate({ log = true } = {}) {
  await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  const applied = new Set((await db.many('SELECT name FROM schema_migrations')).map((r) => r.name));
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();

  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = await readFile(path.join(dir, file), 'utf8');
    const done = await db.tx(async (q) => {
      // Several serverless instances may start at once: only one applies each migration.
      await q('SELECT pg_advisory_xact_lock(727201)');
      const { rows } = await q('SELECT 1 FROM schema_migrations WHERE name = $1', [file]);
      if (rows.length) return false;
      await q.exec(sql);
      await q('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
      return true;
    });
    if (done && log) console.log(`[db] applied migration ${file}`);
  }
}

// `npm run migrate`
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  await initDb();
  await migrate();
  await closeDb();
}
