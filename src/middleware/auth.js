import { db } from '../db/index.js';
import { verifyAccessToken } from '../lib/security.js';
import { forbidden, unauthorized } from '../lib/errors.js';

// Role → permissions. Visitors (no token) can only use public routes.
// To add a role later (e.g. "staff"), add it here and to the users.role CHECK constraint.
export const ROLE_PERMISSIONS = {
  admin: ['*'],
  customer: ['profile', 'cart', 'orders:own'],
};

export function can(user, permission) {
  const perms = ROLE_PERMISSIONS[user?.role] || [];
  return perms.includes('*') || perms.includes(permission);
}

async function loadUser(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return null;
  let payload;
  try {
    payload = verifyAccessToken(header.slice(7));
  } catch (err) {
    throw unauthorized(
      err.name === 'TokenExpiredError' ? 'انتهت صلاحية الجلسة' : 'رمز الدخول غير صالح',
      err.name === 'TokenExpiredError' ? 'TOKEN_EXPIRED' : 'INVALID_TOKEN',
    );
  }
  // Checked on every request so disabling a user or changing their role takes effect immediately.
  const user = await db.one('SELECT id, name, email, phone, role, is_active FROM users WHERE id = $1', [payload.sub]);
  if (!user || !user.is_active) throw unauthorized('الحساب غير موجود أو معطّل', 'ACCOUNT_DISABLED');
  return user;
}

/** Requires a valid token. */
export async function authenticate(req, res, next) {
  const user = await loadUser(req);
  if (!user) throw unauthorized();
  req.user = user;
  next();
}

/** Attaches req.user when a valid token is sent; visitors pass through. */
export async function optionalAuth(req, res, next) {
  req.user = await loadUser(req);
  next();
}

export function requirePermission(permission) {
  return (req, res, next) => {
    if (!req.user) throw unauthorized();
    if (!can(req.user, permission)) throw forbidden();
    next();
  };
}

export const requireAdmin = [authenticate, requirePermission('*')];
