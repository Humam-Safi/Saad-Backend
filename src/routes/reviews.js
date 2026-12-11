import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { db } from '../db/index.js';
import { config } from '../config.js';
import { parse, z, requiredText, optionalText } from '../lib/validate.js';
import { pageQuery, pageMeta, sqlParams } from '../lib/pagination.js';
import { publicCache, clearPublicCache } from '../lib/cache.js';
import { optionalAuth } from '../middleware/auth.js';
import { reviewSummary, toPublicReview } from '../services/reviews.js';

// آراء العملاء — anyone can write a review; it shows publicly after the admin approves it.
const router = Router();
const cached = publicCache();

const ratingField = z.coerce
  .number({ invalid_type_error: 'اختر عدد النجوم' })
  .int('اختر عدد النجوم')
  .min(1, 'التقييم من 1 إلى 5 نجوم')
  .max(5, 'التقييم من 1 إلى 5 نجوم');

// GET /reviews?page=&limit=&rating= — approved reviews (featured first, then newest) + summary
router.get('/', cached, async (req, res) => {
  const q = parse(
    z.object({ ...pageQuery, limit: z.coerce.number().int().min(1).max(50).default(12), rating: ratingField.optional() }),
    req.query,
  );
  const { values, push } = sqlParams();
  const where = ["status = 'approved'"];
  if (q.rating) where.push(`rating = ${push(q.rating)}`);
  const whereSql = where.join(' AND ');
  const countValues = [...values];
  const [total, rows, summary] = await Promise.all([
    db.one(`SELECT COUNT(*) AS n FROM reviews WHERE ${whereSql}`, countValues),
    db.many(
      `SELECT * FROM reviews WHERE ${whereSql} ORDER BY is_featured DESC, created_at DESC LIMIT ${push(q.limit)} OFFSET ${push((q.page - 1) * q.limit)}`,
      values,
    ),
    reviewSummary(),
  ]);
  res.json({ data: rows.map(toPublicReview), meta: pageMeta(q.page, q.limit, Number(total.n)), summary });
});

const submitLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip: () => config.isTest,
  message: { error: { code: 'TOO_MANY_REQUESTS', message: 'أرسلت آراء كثيرة، جرّب بعد شوي' } },
});

// POST /reviews — { customer_name, rating (1-5), comment, city?, order_number? }
// Logged-in customers may omit customer_name (their account name is used).
router.post('/', submitLimiter, optionalAuth, async (req, res) => {
  const body = parse(
    z.object({
      customer_name: req.user ? optionalText(60) : requiredText(60),
      rating: ratingField,
      comment: z.string({ required_error: 'اكتب رأيك' }).trim().min(3, 'اكتب رأيك (3 أحرف على الأقل)').max(1000, 'الحد الأقصى 1000 حرف'),
      city: optionalText(60),
      order_number: z.preprocess((v) => (v === '' || v === null ? undefined : v), z.coerce.number().int().positive('رقم طلب غير صالح').optional()),
    }),
    req.body,
  );

  // Only keep an order number that really exists (shown as "طلب مؤكد" on the review).
  let orderNumber = null;
  if (body.order_number) {
    const order = await db.one('SELECT number FROM order_requests WHERE number = $1', [body.order_number]);
    orderNumber = order ? order.number : null;
  }

  const row = await db.one(
    `INSERT INTO reviews (user_id, customer_name, city, rating, comment, order_number)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [req.user?.id ?? null, body.customer_name || req.user?.name, body.city ?? null, body.rating, body.comment, orderNumber],
  );
  clearPublicCache();
  res.status(201).json({
    review: { ...toPublicReview(row), status: row.status },
    message: 'شكراً لرأيك! رح ينعرض بعد ما نراجعه',
  });
});

export default router;
