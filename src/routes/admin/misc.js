import { Router } from 'express';
import { db } from '../../db/index.js';
import { parse, z, uuid, optionalText } from '../../lib/validate.js';
import { pageQuery, pageMeta, sqlParams } from '../../lib/pagination.js';
import { dateStr, rangeToInstants } from '../../lib/dates.js';
import { clearPublicCache } from '../../lib/cache.js';
import { logActivity } from '../../lib/activity.js';
import { getSettings, updateSettings } from '../../services/settings.js';

const router = Router();

// GET /admin/settings
router.get('/settings', async (req, res) => {
  res.json({ settings: await getSettings() });
});

// PATCH /admin/settings — exchange rate and store contact info
router.patch('/settings', async (req, res) => {
  const body = parse(
    z.object({
      usd_rate: z.coerce.number().positive('سعر الصرف يجب أن يكون أكبر من صفر').nullable().optional(),
      store_name: optionalText(100),
      store_phone: optionalText(30),
      whatsapp: optionalText(30),
      instagram: optionalText(200),
      tiktok: optionalText(200),
      delivery_note: optionalText(300),
    }),
    req.body,
  );
  const patch = Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined));
  const settings = await updateSettings(patch);
  clearPublicCache();
  await logActivity(req, 'settings.update', 'settings', null, patch);
  res.json({ settings });
});

// GET /admin/activity?user_id=&action=&entity_type=&from=&to=
router.get('/activity', async (req, res) => {
  const q = parse(
    z.object({
      ...pageQuery,
      limit: z.coerce.number().int().min(1).max(200).default(50),
      user_id: uuid.optional(),
      action: z.string().max(60).optional(),
      entity_type: z.string().max(40).optional(),
      entity_id: z.string().max(60).optional(),
      from: dateStr.optional(),
      to: dateStr.optional(),
    }),
    req.query,
  );
  const { values, push } = sqlParams();
  const where = ['true'];
  if (q.user_id) where.push(`a.user_id = ${push(q.user_id)}`);
  if (q.action) where.push(`a.action LIKE ${push(q.action + '%')}`);
  if (q.entity_type) where.push(`a.entity_type = ${push(q.entity_type)}`);
  if (q.entity_id) where.push(`a.entity_id = ${push(q.entity_id)}`);
  if (q.from || q.to) {
    const { start, end } = rangeToInstants(q.from || '2000-01-01', q.to || '2999-12-31');
    where.push(`a.created_at >= ${push(start)} AND a.created_at < ${push(end)}`);
  }
  const w = where.join(' AND ');
  const total = Number((await db.one(`SELECT COUNT(*) AS n FROM activity_logs a WHERE ${w}`, values)).n);
  const rows = await db.many(
    `SELECT a.*, u.name AS user_name, u.email AS user_email FROM activity_logs a LEFT JOIN users u ON u.id = a.user_id
     WHERE ${w} ORDER BY a.created_at DESC LIMIT ${push(q.limit)} OFFSET ${push((q.page - 1) * q.limit)}`,
    values,
  );
  res.json({
    data: rows.map((a) => ({
      id: Number(a.id),
      action: a.action,
      entity_type: a.entity_type,
      entity_id: a.entity_id,
      details: a.details,
      user: a.user_id ? { id: a.user_id, name: a.user_name, email: a.user_email } : null,
      ip: a.ip,
      created_at: a.created_at,
    })),
    meta: pageMeta(q.page, q.limit, total),
  });
});

export default router;
