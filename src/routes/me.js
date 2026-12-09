import { Router } from 'express';
import { db } from '../db/index.js';
import { parse, z, requiredText, phone, password } from '../lib/validate.js';
import { badRequest } from '../lib/errors.js';
import { hashPassword, verifyPassword } from '../lib/security.js';
import { pageQuery, pageMeta } from '../lib/pagination.js';
import { logActivity } from '../lib/activity.js';
import { authenticate } from '../middleware/auth.js';
import { publicUser } from './auth.js';

const router = Router();
router.use(authenticate);

// GET /me
router.get('/', async (req, res) => {
  const user = await db.one('SELECT * FROM users WHERE id = $1', [req.user.id]);
  res.json({ user: publicUser(user) });
});

// PATCH /me — name and phone (email changes go through the admin)
router.patch('/', async (req, res) => {
  const body = parse(z.object({ name: requiredText(100).optional(), phone: phone.nullable().optional() }), req.body);
  const user = await db.one(
    `UPDATE users SET name = COALESCE($2, name),
       phone = CASE WHEN $3::boolean THEN $4 ELSE phone END, updated_at = now()
     WHERE id = $1 RETURNING *`,
    [req.user.id, body.name ?? null, body.phone !== undefined, body.phone ?? null],
  );
  res.json({ user: publicUser(user) });
});

// POST /me/password
router.post('/password', async (req, res) => {
  const body = parse(z.object({ current_password: z.string().min(1, 'حقل مطلوب'), new_password: password }), req.body);
  const user = await db.one('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
  if (!(await verifyPassword(body.current_password, user.password_hash))) {
    throw badRequest('كلمة السر الحالية غير صحيحة', { current_password: 'غير صحيحة' }, 'WRONG_PASSWORD');
  }
  await db.query('UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1', [req.user.id, await hashPassword(body.new_password)]);
  // Sign out other devices
  await db.query('UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [req.user.id]);
  await logActivity(req, 'user.change_password', 'user', req.user.id);
  res.json({ ok: true, message: 'تم تغيير كلمة السر. سجّل الدخول من جديد على الأجهزة الأخرى' });
});

const STATUS_LABELS = { new: 'قيد المراجعة', contacted: 'تم التواصل', converted: 'تم البيع', cancelled: 'ملغي' };

// GET /me/orders — the customer's order requests
router.get('/orders', async (req, res) => {
  const q = parse(z.object(pageQuery), req.query);
  const total = Number((await db.one('SELECT COUNT(*) AS n FROM order_requests WHERE user_id = $1', [req.user.id])).n);
  const orders = await db.many(
    `SELECT id, number, status, subtotal, governorate, address, notes, created_at
     FROM order_requests WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
    [req.user.id, q.limit, (q.page - 1) * q.limit],
  );
  const items = orders.length
    ? await db.many('SELECT request_id, product_id, product_name, size, quantity, unit_price FROM order_request_items WHERE request_id = ANY($1::uuid[])', [
        orders.map((o) => o.id),
      ])
    : [];
  res.json({
    data: orders.map((o) => ({
      ...o,
      subtotal: Number(o.subtotal),
      status_label: STATUS_LABELS[o.status],
      items: items
        .filter((i) => i.request_id === o.id)
        .map(({ request_id, unit_price, ...i }) => ({ ...i, unit_price: Number(unit_price), line_total: Number(unit_price) * i.quantity })),
    })),
    meta: pageMeta(q.page, q.limit, total),
  });
});

export default router;
