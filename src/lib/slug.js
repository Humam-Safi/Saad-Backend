import crypto from 'node:crypto';
import { db } from '../db/index.js';

export function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[ً-ٰٟ]/g, '') // Arabic diacritics
    .replace(/[^a-z0-9؀-ۿ]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

/** Unique slug for `table`, built from the English name if given, else the Arabic one. */
export async function uniqueSlug(table, source, excludeId = null) {
  const base = slugify(source) || crypto.randomBytes(4).toString('hex');
  let candidate = base;
  for (let i = 0; i < 20; i++) {
    const row = await db.one(`SELECT id FROM ${table} WHERE slug = $1 AND ($2::uuid IS NULL OR id <> $2::uuid)`, [
      candidate,
      excludeId,
    ]);
    if (!row) return candidate;
    candidate = `${base}-${crypto.randomBytes(2).toString('hex')}`;
  }
  return `${base}-${Date.now()}`;
}
