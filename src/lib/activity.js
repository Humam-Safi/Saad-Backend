import { db } from '../db/index.js';

/** Records an admin/customer action. Never throws: logging must not break the request. */
export async function logActivity(req, action, entityType = null, entityId = null, details = null) {
  try {
    await db.query(
      `INSERT INTO activity_logs (user_id, action, entity_type, entity_id, details, ip)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [req.user?.id ?? null, action, entityType, entityId ? String(entityId) : null, details ? JSON.stringify(details) : null, req.ip ?? null],
    );
  } catch (err) {
    console.error('[activity] failed to log', action, err.message);
  }
}
