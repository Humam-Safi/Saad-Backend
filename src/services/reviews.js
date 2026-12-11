import { db } from '../db/index.js';

/** What customers see: no phone, no user id, no moderation details. */
export const toPublicReview = (r) => ({
  id: r.id,
  customer_name: r.customer_name,
  city: r.city,
  rating: Number(r.rating),
  comment: r.comment,
  is_featured: r.is_featured,
  admin_reply: r.admin_reply,
  verified_order: r.order_number != null,
  created_at: r.created_at,
});

export const toAdminReview = (r) => ({
  ...toPublicReview(r),
  user_id: r.user_id,
  user_email: r.user_email ?? null,
  order_number: r.order_number,
  status: r.status,
  approved_at: r.approved_at,
  updated_at: r.updated_at,
});

/** Average rating and how many reviews got each number of stars. */
export async function reviewSummary(where = "status = 'approved'") {
  const rows = await db.many(`SELECT rating, COUNT(*) AS n FROM reviews WHERE ${where} GROUP BY rating`);
  const distribution = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
  let count = 0;
  let sum = 0;
  for (const r of rows) {
    distribution[r.rating] = Number(r.n);
    count += Number(r.n);
    sum += Number(r.n) * Number(r.rating);
  }
  return { count, average: count ? Math.round((sum / count) * 10) / 10 : 0, distribution };
}
