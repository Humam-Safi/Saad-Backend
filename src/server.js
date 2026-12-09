import { config } from './config.js';
import { initDb, closeDb, db } from './db/index.js';
import { migrate } from './db/migrate.js';
import { ensureAdmin } from './db/seed.js';
import { storageKind } from './lib/images.js';
import { createApp } from './app.js';

async function main() {
  await initDb();
  console.log(`[db] using ${db.kind}${db.kind === 'pglite' ? ' (embedded, development only)' : ''}`);
  if (config.isProd && db.kind !== 'postgres') throw new Error('DATABASE_URL is required in production');
  if (config.isProd && storageKind === 'local') {
    console.warn('[images] CLOUDINARY_URL is not set: uploaded images will be lost on every restart.');
  }
  await migrate();
  await ensureAdmin();

  const app = createApp();
  const server = app.listen(config.port, () => {
    console.log(`[api] SAAD API on http://localhost:${config.port}  (docs: /docs)`);
  });

  const shutdown = async (signal) => {
    console.log(`[api] ${signal} received, shutting down`);
    server.close(async () => {
      await closeDb();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  console.error('[api] failed to start:', err);
  process.exit(1);
});
