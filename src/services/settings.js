import { db } from '../db/index.js';

export const SETTINGS_DEFAULTS = {
  usd_rate: null, // SYP per 1 USD. null = prices shown in SYP only.
  store_name: 'صاد',
  store_phone: null,
  whatsapp: null,
  instagram: null,
  tiktok: null,
  delivery_note: 'توصيل مجاني داخل حمص، وشحن لكل المحافظات',
};

let cached = null;

export async function getSettings() {
  if (cached) return cached;
  const rows = await db.many('SELECT key, value FROM settings');
  const result = { ...SETTINGS_DEFAULTS };
  for (const { key, value } of rows) {
    if (key in SETTINGS_DEFAULTS) result[key] = value; // jsonb is parsed by the driver
  }
  cached = result;
  return result;
}

export async function updateSettings(patch) {
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in SETTINGS_DEFAULTS)) continue;
    await db.query(
      `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [key, JSON.stringify(value)],
    );
  }
  cached = null;
  return getSettings();
}

export function toUsd(amountSyp, rate) {
  if (amountSyp === null || amountSyp === undefined || !rate) return null;
  return Math.round((Number(amountSyp) / Number(rate)) * 100) / 100;
}
