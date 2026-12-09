import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import compression from 'compression';
import rateLimit from 'express-rate-limit';
import { config } from './config.js';
import api from './routes/index.js';
import { openapi } from './docs/openapi.js';
import { LOCAL_UPLOAD_DIR, storageKind } from './lib/images.js';
import { errorHandler, notFoundHandler } from './middleware/error.js';

// Swagger UI loaded from a CDN: works the same on a normal server and on serverless hosts
// (where files inside node_modules are not served).
const DOCS_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>SAAD API Docs</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui.css"></head>
<body><div id="ui"></div>
<script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
<script>window.ui = SwaggerUIBundle({ url: './docs.json', dom_id: '#ui', persistAuthorization: true, deepLinking: true });</script>
</body></html>`;

/**
 * Builds the Express app.
 * @param {{ beforeApi?: import('express').RequestHandler }} options
 *   beforeApi runs before every /api request (used on serverless to connect the database lazily).
 */
export function createApp({ beforeApi } = {}) {
  const app = express();
  app.set('trust proxy', 1); // behind the host's proxy: real client IP for rate limits
  app.disable('x-powered-by');

  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' }, contentSecurityPolicy: false }));
  app.use(
    cors({
      origin: config.corsOrigins.includes('*') ? true : config.corsOrigins,
      exposedHeaders: ['X-Cart-Token', 'X-Cache'],
      maxAge: 86400,
    }),
  );
  app.use(compression()); // gzip: keeps responses small on free bandwidth quotas
  app.use(express.json({ limit: '1mb' }));

  // General safety net against abuse: 300 requests/minute per IP.
  app.use(
    '/api',
    rateLimit({
      windowMs: 60 * 1000,
      limit: 300,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      skip: () => config.isTest,
      message: { error: { code: 'TOO_MANY_REQUESTS', message: 'طلبات كثيرة، جرّب بعد قليل' } },
    }),
  );

  // Health check for uptime pingers. Does not touch the database (lets it sleep when idle).
  app.get('/health', (req, res) => res.json({ ok: true, time: new Date().toISOString() }));
  app.get('/', (req, res) => res.json({ name: 'SAAD API', docs: '/docs', health: '/health' }));
  app.get('/docs.json', (req, res) => res.json(openapi));
  app.get(['/docs', '/docs/'], (req, res) => res.type('html').send(DOCS_HTML.replace('./docs.json', '/docs.json')));

  if (storageKind === 'local' && !config.isServerless) {
    app.use('/uploads', express.static(LOCAL_UPLOAD_DIR, { maxAge: '7d' }));
  }

  if (beforeApi) app.use('/api', beforeApi);
  app.use('/api/v1', api);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
