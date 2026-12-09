import { Router } from 'express';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import { db } from '../db/index.js';
import { config } from '../config.js';
import { parse, z, email, password, requiredText, phone } from '../lib/validate.js';
import { hashPassword, verifyPassword, signAccessToken, randomToken, sha256 } from '../lib/security.js';
import { conflict, unauthorized } from '../lib/errors.js';
import { logActivity } from '../lib/activity.js';
import { authenticate } from '../middleware/auth.js';
import { mergeGuestCart, CART_TOKEN_HEADER } from '../services/cart.js';

const router = Router();

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip: () => config.isTest,
  message: { error: { code: 'TOO_MANY_REQUESTS', message: 'محاولات كثيرة، جرّب بعد ربع ساعة' } },
});

export const publicUser = (u) => ({
  id: u.id,
  name: u.name,
  email: u.email,
  phone: u.phone ?? null,
  role: u.role,
  is_active: u.is_active,
  last_login_at: u.last_login_at ?? null,
  created_at: u.created_at,
});

async function issueTokens(user) {
  const accessToken = signAccessToken(user);
  const refreshToken = randomToken(48);
  await db.query(
    `INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
     VALUES ($1, $2, now() + make_interval(days => $3::int))`,
    [user.id, sha256(refreshToken), config.jwt.refreshTtlDays],
  );
  const { exp } = jwt.decode(accessToken);
  return {
    token_type: 'Bearer',
    access_token: accessToken,
    access_token_expires_at: new Date(exp * 1000).toISOString(),
    refresh_token: refreshToken,
  };
}

// POST /auth/register — customer self sign-up (optional for shoppers)
router.post('/register', authLimiter, async (req, res) => {
  const body = parse(
    z.object({ name: requiredText(100), email, password, phone: phone.optional().nullable() }),
    req.body,
  );
  const exists = await db.one('SELECT id FROM users WHERE email = $1', [body.email]);
  if (exists) throw conflict('البريد الإلكتروني مستخدم مسبقاً', 'EMAIL_TAKEN');

  const user = await db.one(
    `INSERT INTO users (name, email, phone, password_hash, role, last_login_at)
     VALUES ($1, $2, $3, $4, 'customer', now()) RETURNING *`,
    [body.name, body.email, body.phone ?? null, await hashPassword(body.password)],
  );
  await mergeGuestCart(req.headers[CART_TOKEN_HEADER], user.id);
  req.user = user;
  await logActivity(req, 'auth.register', 'user', user.id);
  res.status(201).json({ user: publicUser(user), ...(await issueTokens(user)) });
});

// POST /auth/login — admins and customers
router.post('/login', authLimiter, async (req, res) => {
  const body = parse(z.object({ email, password: z.string().min(1, 'حقل مطلوب') }), req.body);
  const user = await db.one('SELECT * FROM users WHERE email = $1', [body.email]);
  if (!user || !(await verifyPassword(body.password, user.password_hash))) {
    throw unauthorized('البريد الإلكتروني أو كلمة السر غير صحيحة', 'INVALID_CREDENTIALS');
  }
  if (!user.is_active) throw unauthorized('الحساب معطّل، تواصل مع الإدارة', 'ACCOUNT_DISABLED');

  const updated = await db.one('UPDATE users SET last_login_at = now() WHERE id = $1 RETURNING *', [user.id]);
  if (updated.role === 'customer') await mergeGuestCart(req.headers[CART_TOKEN_HEADER], updated.id);
  req.user = updated;
  await logActivity(req, 'auth.login', 'user', updated.id);
  res.json({ user: publicUser(updated), ...(await issueTokens(updated)) });
});

// POST /auth/refresh — exchange a refresh token for a new pair (the old one stops working)
router.post('/refresh', authLimiter, async (req, res) => {
  const { refresh_token } = parse(z.object({ refresh_token: z.string().min(10) }), req.body);
  const row = await db.one(
    `UPDATE refresh_tokens SET revoked_at = now()
     WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()
     RETURNING user_id`,
    [sha256(refresh_token)],
  );
  if (!row) throw unauthorized('انتهت الجلسة، سجّل الدخول من جديد', 'INVALID_REFRESH_TOKEN');
  const user = await db.one('SELECT * FROM users WHERE id = $1', [row.user_id]);
  if (!user || !user.is_active) throw unauthorized('الحساب معطّل', 'ACCOUNT_DISABLED');
  res.json({ user: publicUser(user), ...(await issueTokens(user)) });
});

// POST /auth/logout — revokes the given refresh token
router.post('/logout', async (req, res) => {
  const { refresh_token } = parse(z.object({ refresh_token: z.string().optional() }), req.body);
  if (refresh_token) {
    await db.query('UPDATE refresh_tokens SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL', [sha256(refresh_token)]);
  }
  res.json({ ok: true });
});

// POST /auth/logout-all — signs the user out everywhere
router.post('/logout-all', authenticate, async (req, res) => {
  await db.query('UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [req.user.id]);
  res.json({ ok: true });
});

export default router;
