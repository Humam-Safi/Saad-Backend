import { Router } from 'express';
import { db } from '../../db/index.js';
import { parse, z, uuid, optionalText, bool } from '../../lib/validate.js';
import { pageQuery, pageMeta, sqlParams } from '../../lib/pagination.js';
import { notFound } from '../../lib/errors.js';
import { clearPublicCache } from '../../lib/cache.js';
import { logActivity } from '../../lib/activity.js';
import { reviewSummary, toAdminReview } from '../../services/reviews.js';

const router = Router();
const STATUSES = ['pending', 'approved', 'hidden'];

const SELECT = `SELECT r.*, u.email AS user_email FROM reviews r LEFT JOIN users u ON u.id = r.user_id`;

// GET /admin/reviews?status=&rating=&search=&featured=&page=&limit=
router.get('/', async (req, res) => {
  const q = parse(
    z.object({
      ...pageQuery,
      status: z.enum(STATUSES).optional(),
      rating: z.coerce.number().int().min(1).max(5).optional(),
      featured: bool.optional(),
      search: z.string().trim().max(100).optional(),
    }),
    req.query,
  );
  const { values, push } = sqlParams();
  const where = [];
  if (q.status) where.push(`r.status = ${push(q.status)}`);
  if (q.rating) where.push(`r.rating = ${push(q.rating)}`);
  if (q.featured !== undefined) where.push(`r.is_featured = ${push(q.featured)}`);
  if (q.search) {
    const s = push(`%${q.search}%`);
    where.push(`(r.customer_name ILIKE ${s} OR r.comment ILIKE ${s} OR r.city ILIKE ${s})`);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const countValues = [...values];
  const [total, rows, counts, summary] = await Promise.all([
    db.one(`SELECT COUNT(*) AS n FROM reviews r ${whereSql}`, countValues),
    db.many(`${SELECT} ${whereSql} ORDER BY r.created_at DESC LIMIT ${push(q.limit)} OFFSET ${push((q.page - 1) * q.limit)}`, values),
    db.many('SELECT status, COUNT(*) AS n FROM reviews GROUP BY status'),
    reviewSummary(),
  ]);
  const byStatus = { pending: 0, approved: 0, hidden: 0 };
  for (const c of counts) byStatus[c.status] = Number(c.n);
  res.json({ data: rows.map(toAdminReview), meta: pageMeta(q.page, q.limit, Number(total.n)), counts: byStatus, summary });
});

// PATCH /admin/reviews/:id — { status?, is_featured?, admin_reply? }
router.patch('/:id', async (req, res) => {
  const id = parse(uuid, req.params.id);
  const data = parse(
    z.object({ status: z.enum(STATUSES).optional(), is_featured: z.boolean().optional(), admin_reply: optionalText(1000) }),
    req.body,
  );
  const current = await db.one('SELECT * FROM reviews WHERE id = $1', [id]);
  if (!current) throw notFound('الرأي غير موجود');
  await db.query(
    `UPDATE reviews SET status = COALESCE($2, status),
       is_featured = COALESCE($3, is_featured),
       admin_reply = CASE WHEN $4::boolean THEN $5 ELSE admin_reply END,
       approved_at = CASE WHEN $2 = 'approved' AND status <> 'approved' THEN now() ELSE approved_at END,
       updated_at = now()
     WHERE id = $1`,
    [id, data.status ?? null, data.is_featured ?? null, data.admin_reply !== undefined, data.admin_reply ?? null],
  );
  const row = await db.one(`${SELECT} WHERE r.id = $1`, [id]);
  clearPublicCache();
  await logActivity(req, 'review.update', 'review', id, data);
  res.json({ review: toAdminReview(row) });
});

// DELETE /admin/reviews/:id
router.delete('/:id', async (req, res) => {
  const id = parse(uuid, req.params.id);
  const current = await db.one('SELECT * FROM reviews WHERE id = $1', [id]);
  if (!current) throw notFound('الرأي غير موجود');
  await db.query('DELETE FROM reviews WHERE id = $1', [id]);
  clearPublicCache();
  await logActivity(req, 'review.delete', 'review', id, { customer_name: current.customer_name, rating: current.rating });
  res.json({ ok: true });
});

export default router;
