import { db } from './index.js';
import { config } from '../config.js';
import { hashPassword } from '../lib/security.js';

/** Creates the first admin from ADMIN_EMAIL / ADMIN_PASSWORD when no admin exists yet. */
export async function ensureAdmin() {
  const admin = await db.one("SELECT id FROM users WHERE role = 'admin' LIMIT 1");
  if (admin) return;
  if (!config.admin.email || !config.admin.password) {
    console.warn('[seed] No admin user yet. Set ADMIN_EMAIL and ADMIN_PASSWORD and restart to create one.');
    return;
  }
  if (config.admin.password.length < 8) throw new Error('ADMIN_PASSWORD must be at least 8 characters');
  const existing = await db.one('SELECT id FROM users WHERE email = $1', [config.admin.email]);
  const hash = await hashPassword(config.admin.password);
  if (existing) {
    await db.query("UPDATE users SET role = 'admin', is_active = true, password_hash = $2 WHERE id = $1", [existing.id, hash]);
  } else {
    await db.query(
      "INSERT INTO users (name, email, password_hash, role) VALUES ($1, $2, $3, 'admin') ON CONFLICT (email) DO NOTHING",
      [config.admin.name, config.admin.email, hash],
    );
  }
  console.log(`[seed] Admin account ready: ${config.admin.email}`);
}
