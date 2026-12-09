import crypto from 'node:crypto';
import { config } from '../config.js';

// Small in-memory cache for public catalog responses.
// Any admin change to products, categories, stock or settings clears it, so data is never stale
// and the database is only hit on a cache miss (keeps free-tier database usage low).
const store = new Map();
const MAX_ENTRIES = 500;

export function clearPublicCache() {
  store.clear();
}

export function publicCache() {
  return (req, res, next) => {
    if (req.method !== 'GET' || config.isTest) return next();
    const key = req.originalUrl + '|' + (req.headers['accept-language'] || '').slice(0, 5);
    const hit = store.get(key);
    if (hit && hit.expires > Date.now()) {
      res.set('X-Cache', 'HIT');
      res.set('ETag', hit.etag);
      res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=300');
      if (req.headers['if-none-match'] === hit.etag) return res.status(304).end();
      return res.type('application/json').send(hit.body);
    }

    const originalJson = res.json.bind(res);
    res.json = (payload) => {
      if (res.statusCode === 200) {
        const body = JSON.stringify(payload);
        const etag = `W/"${crypto.createHash('sha1').update(body).digest('base64url')}"`;
        if (store.size >= MAX_ENTRIES) store.delete(store.keys().next().value);
        store.set(key, { body, etag, expires: Date.now() + config.publicCacheTtlSec * 1000 });
        res.set('X-Cache', 'MISS');
        res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=300');
      }
      return originalJson(payload);
    };
    next();
  };
}
