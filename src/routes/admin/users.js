import { Router } from 'express';
import { db } from '../../db/index.js';
import { parse, z, uuid, email, password, requiredText, phone, bool } from '../../lib/validate.js';
import { pageQuery, pageMeta, sqlParams } from '../../lib/pagination.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { hashPassword } from '../../lib/security.js';
import { logActivity } from '../../lib/activity.js';
import { publicUser } from '../auth.js';

const router = Router();
const role = z.enum(['admin', 'customer'], { errorMap: () => ({ message: 'الدور يجب أن يكون admin أو customer' }) });

// GET /admin/users?search=&role=&is_active=&page=&limit=
router.get('/', async (req, res) => {
  const q = parse(
    z.object({
      ...pageQuery,
      search: z.string().trim().max(100).optional(),
      role: role.optional(),
      is_active: bool.optional(),
      sort: z.enum(['newest', 'oldest', 'name', 'last_login']).default('newest'),
    }),
    req.query,
  );
  const { values, push } = sqlParams();
  const where = ['true'];
  if (q.search) {
    const t = push(`%${q.search}%`);
    where.push(`(name ILIKE ${t} OR email ILIKE ${t} OR phone ILIKE ${t})`);
  }
  if (q.role) where.push(`role = ${push(q.role)}`);
  if (q.is_active !== undefined) where.push(`is_active = ${push(q.is_active)}`);
  const order = { newest: 'created_at DESC', oldest: 'created_at ASC', name: 'name ASC', last_login: 'last_login_at DESC NULLS LAST' }[q.sort];

  const total = Number((await db.one(`SELECT COUNT(*) AS n FROM users WHERE ${where.join(' AND ')}`, values)).n);
  const rows = await db.many(
    `SELECT * FROM users WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ${push(q.limit)} OFFSET ${push((q.page - 1) * q.limit)}`,
    values,
  );
  const counts = await db.one(
    `SELECT COUNT(*) FILTER (WHERE role = 'admin') AS admins, COUNT(*) FILTER (WHERE role = 'customer') AS customers,
            COUNT(*) FILTER (WHERE NOT is_active) AS disabled FROM users`,
  );
  res.json({
    data: rows.map(publicUser),
    meta: pageMeta(q.page, q.limit, total),
    counts: { admins: Number(counts.admins), customers: Number(counts.customers), disabled: Number(counts.disabled) },
  });
});

// GET /admin/users/:id — with order request history
router.get('/:id', async (req, res) => {
  const id = parse(uuid, req.params.id);
  const user = await db.one('SELECT * FROM users WHERE id = $1', [id]);
  if (!user) throw notFound('المستخدم غير موجود');
  const orders = await db.many(
    'SELECT id, number, status, subtotal, created_at FROM order_requests WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20',
    [id],
  );
  res.json({ user: publicUser(user), recent_orders: orders.map((o) => ({ ...o, subtotal: Number(o.subtotal) })) });
});

// POST /admin/users
router.post('/', async (req, res) => {
  const body = parse(
    z.object({ name: requiredText(100), email, password, phone: phone.nullable().optional(), role: role.default('customer'), is_active: z.boolean().default(true) }),
    req.body,
  );
  if (await db.one('SELECT id FROM users WHERE email = $1', [body.email])) throw conflict('البريد الإلكتروني مستخدم مسبقاً', 'EMAIL_TAKEN');
  const user = await db.one(
    `INSERT INTO users (name, email, phone, password_hash, role, is_active) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [body.name, body.email, body.phone ?? null, await hashPassword(body.password), body.role, body.is_active],
  );
  await logActivity(req, 'user.create', 'user', user.id, { email: user.email, role: user.role });
  res.status(201).json({ user: publicUser(user) });
});

async function assertNotLastAdmin(userId) {
  const n = Number((await db.one("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND is_active AND id <> $1", [userId])).n);
  if (n === 0) throw badRequest('لا يمكن إزالة آخر أدمن فعّال', null, 'LAST_ADMIN');
}

// PATCH /admin/users/:id
router.patch('/:id', async (req, res) => {
  const id = parse(uuid, req.params.id);
  const body = parse(
    z.object({
      name: requiredText(100).optional(),
      email: email.optional(),
      phone: phone.nullable().optional(),
      role: role.optional(),
      is_active: z.boolean().optional(),
      password: password.optional(),
    }),
    req.body,
  );
  const user = await db.one('SELECT * FROM users WHERE id = $1', [id]);
  if (!user) throw notFound('المستخدم غير موجود');

  const losingAdmin = user.role === 'admin' && ((body.role && body.role !== 'admin') || body.is_active === false);
  if (losingAdmin) await assertNotLastAdmin(id);
  if (body.email && body.email !== user.email && (await db.one('SELECT id FROM users WHERE email = $1', [body.email]))) {
    throw conflict('البريد الإلكتروني مستخدم مسبقاً', 'EMAIL_TAKEN');
  }

  const updated = await db.one(
    `UPDATE users SET
       name = COALESCE($2, name), email = COALESCE($3, email),
       phone = CASE WHEN $4::boolean THEN $5 ELSE phone END,
       role = COALESCE($6, role), is_active = COALESCE($7, is_active),
       password_hash = COALESCE($8, password_hash), updated_at = now()
     WHERE id = $1 RETURNING *`,
    [id, body.name ?? null, body.email ?? null, body.phone !== undefined, body.phone ?? null, body.role ?? null, body.is_active ?? null,
      body.password ? await hashPassword(body.password) : null],
  );
  // Disabled users and password resets sign the user out of all devices.
  if (body.is_active === false || body.password) {
    await db.query('UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [id]);
  }
  const { password: _pw, ...changes } = body;
  await logActivity(req, 'user.update', 'user', id, { ...changes, ...(body.password ? { password_reset: true } : {}) });
  res.json({ user: publicUser(updated) });
});

// DELETE /admin/users/:id
router.delete('/:id', async (req, res) => {
  const id = parse(uuid, req.params.id);
  if (id === req.user.id) throw badRequest('لا يمكنك حذف حسابك', null, 'CANNOT_DELETE_SELF');
  const user = await db.one('SELECT * FROM users WHERE id = $1', [id]);
  if (!user) throw notFound('المستخدم غير موجود');
  if (user.role === 'admin') await assertNotLastAdmin(id);
  await db.query('DELETE FROM users WHERE id = $1', [id]);
  await logActivity(req, 'user.delete', 'user', id, { email: user.email });
  res.json({ ok: true });
});

export default router;
