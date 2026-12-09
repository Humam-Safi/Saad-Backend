import { config } from './config.js';
import { initDb, db } from './db/index.js';
import { migrate } from './db/migrate.js';
import { ensureAdmin } from './db/seed.js';
import { storageKind } from './lib/images.js';

let readyPromise = null;

/** Connects the database, applies migrations and creates the first admin. Runs once per process. */
export function ready() {
  if (!readyPromise) {
    readyPromise = (async () => {
      await initDb();
      if (config.isProd && db.kind !== 'postgres') throw new Error('DATABASE_URL is required in production');
      if (config.isProd && storageKind === 'local') {
        console.warn('[images] CLOUDINARY_URL is not set: image uploads will fail or be lost.');
      }
      await migrate({ log: !config.isTest });
      await ensureAdmin();
      console.log(`[db] using ${db.kind}`);
    })().catch((err) => {
      readyPromise = null; // retry on the next request instead of staying broken
      throw err;
    });
  }
  return readyPromise;
}
