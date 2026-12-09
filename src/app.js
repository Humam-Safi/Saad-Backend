import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import compression from 'compression';
import rateLimit from 'express-rate-limit';
import swaggerUi from 'swagger-ui-express';
import { config } from './config.js';
import api from './routes/index.js';
import { openapi } from './docs/openapi.js';
import { LOCAL_UPLOAD_DIR, storageKind } from './lib/images.js';
import { errorHandler, notFoundHandler } from './middleware/error.js';

export function createApp() {
  const app = express();
  app.set('trust proxy', 1); // behind Render's proxy: real client IP for rate limits
  app.disable('x-powered-by');

  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' }, contentSecurityPolicy: false }));
  app.use(
    cors({
      origin: config.corsOrigins.includes('*') ? true : config.corsOrigins,
      exposedHeaders: ['X-Cart-Token', 'X-Cache'],
      maxAge: 86400,
    }),
  );
  app.use(compression()); // gzip: keeps responses small on the free bandwidth quota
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

  // Health check for the uptime pinger. Does not touch the database (lets it sleep when idle).
  app.get('/health', (req, res) => res.json({ ok: true, time: new Date().toISOString() }));
  app.get('/', (req, res) => res.json({ name: 'SAAD API', docs: '/docs', health: '/health' }));

  app.get('/docs.json', (req, res) => res.json(openapi));
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openapi, { customSiteTitle: 'SAAD API Docs', swaggerOptions: { persistAuthorization: true } }));

  if (storageKind === 'local') {
    app.use('/uploads', express.static(LOCAL_UPLOAD_DIR, { maxAge: '7d' }));
  }

  app.use('/api/v1', api);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
