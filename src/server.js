// Entry point for a normal long-running server (local dev, Docker, Render, ...).
import { config } from './config.js';
import { closeDb } from './db/index.js';
import { ready } from './bootstrap.js';
import { createApp } from './http.js';

async function main() {
  await ready();
  const app = createApp();
  const server = app.listen(config.port, () => {
    console.log(`[api] SAAD API on http://localhost:${config.port}  (docs: /docs)`);
  });

  const shutdown = (signal) => {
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
