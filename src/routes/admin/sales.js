import { Router } from 'express';
import { db } from '../../db/index.js';
import { SIZES } from '../../config.js';
import { parse, z, uuid, optionalText, money, phone } from '../../lib/validate.js';
import { pageQuery, pageMeta, sqlParams } from '../../lib/pagination.js';
import { badRequest, notFound, conflict } from '../../lib/errors.js';
import { dateStr, rangeToInstants } from '../../lib/dates.js';
import { clearPublicCache } from '../../lib/cache.js';
import { logActivity } from '../../lib/activity.js';
import { createSale, voidSale, getSale, serializeSale } from '../../services/sales.js';

const router = Router();

export const CHANNELS = ['app', 'instagram', 'tiktok', 'whatsapp', 'store', 'other'];

export const saleItem = z.object({
  product_id: uuid,
  size: z.string().trim().toUpperCase().refine((s) => SIZES.includes(s), 'مقاس غير صالح'),
  quantity: z.coerce.number().int().min(1).max(10000),
  // Actual selling price per piece. Leave empty to use the product's current price.
  unit_price: money.optional(),
});

export const saleBody = z.object({
  customer_name: optionalText(100),
  phone: phone.nullable().optional().or(z.literal('').transform(() => null)),
  channel: z.enum(CHANNELS).default('other'),
  notes: optionalText(1000),
  sold_at: z.string().datetime({ offset: true, message: 'تاريخ غير صالح (ISO 8601)' }).optional(),
  discount_amount: money.optional(), // discount on the whole sale, in SYP
  order_request_id: uuid.optional(),
  items: z.array(saleItem).min(1, 'أضف منتجاً واحداً على الأقل').max(100),
});

// GET /admin/sales?from=YYYY-MM-DD&to=&channel=&status=&search=&page=&limit=
router.get('/', async (req, res) => {
  const q = parse(
    z.object({
      ...pageQuery,
      from: dateStr.optional(),
      to: dateStr.optional(),
      channel: z.enum(CHANNELS).optional(),
      status: z.enum(['completed', 'void']).optional(),
      search: z.string().trim().max(100).optional(),
      product_id: uuid.optional(),
    }),
    req.query,
  );
  const { values, push } = sqlParams();
  const where = ['true'];
  if (q.from || q.to) {
    const { start, end } = rangeToInstants(q.from || '2000-01-01', q.to || '2999-12-31');
    where.push(`s.sold_at >= ${push(start)} AND s.sold_at < ${push(end)}`);
  }
  if (q.channel) where.push(`s.channel = ${push(q.channel)}`);
  if (q.status) where.push(`s.status = ${push(q.status)}`);
  if (q.product_id) where.push(`EXISTS (SELECT 1 FROM sale_items si WHERE si.sale_id = s.id AND si.product_id = ${push(q.product_id)})`);
  if (q.search) {
    const t = push(`%${q.search}%`);
    where.push(`(s.customer_name ILIKE ${t} OR s.phone ILIKE ${t} OR s.number::text = ${push(q.search)})`);
  }
  const w = where.join(' AND ');

  const totals = await db.one(
    `SELECT COUNT(*) AS n,
            COALESCE(SUM(total_revenue) FILTER (WHERE status = 'completed'), 0) AS revenue,
            COALESCE(SUM(total_cost) FILTER (WHERE status = 'completed'), 0) AS cost,
            COALESCE(SUM(profit) FILTER (WHERE status = 'completed'), 0) AS profit
     FROM sales s WHERE ${w}`,
    values,
  );
  const rows = await db.many(
    `SELECT s.*, (SELECT COALESCE(SUM(quantity), 0) FROM sale_items si WHERE si.sale_id = s.id) AS items_count
     FROM sales s WHERE ${w} ORDER BY s.sold_at DESC LIMIT ${push(q.limit)} OFFSET ${push((q.page - 1) * q.limit)}`,
    values,
  );
  res.json({
    data: rows.map((s) => serializeSale(s)),
    meta: pageMeta(q.page, q.limit, Number(totals.n)),
    totals: { revenue: Number(totals.revenue), cost: Number(totals.cost), profit: Number(totals.profit) },
  });
});

router.get('/:id', async (req, res) => {
  const sale = await getSale(parse(uuid, req.params.id));
  if (!sale) throw notFound('البيعة غير موجودة');
  res.json({ sale });
});

// POST /admin/sales — record a sale made outside the app (Instagram, WhatsApp, in person, ...)
router.post('/', async (req, res) => {
  const data = parse(saleBody, req.body);
  if (data.order_request_id) {
    const reqRow = await db.one('SELECT status FROM order_requests WHERE id = $1', [data.order_request_id]);
    if (!reqRow) throw badRequest('طلب الزبون غير موجود', { order_request_id: 'غير موجود' }, 'VALIDATION_ERROR');
    if (reqRow.status === 'converted') throw conflict('هذا الطلب مسجّل كبيعة مسبقاً', 'ALREADY_CONVERTED');
  }
  const id = await createSale(data, req.user.id);
  clearPublicCache();
  const sale = await getSale(id);
  await logActivity(req, 'sale.create', 'sale', id, { number: sale.number, revenue: sale.total_revenue });
  res.status(201).json({ sale });
});

// POST /admin/sales/:id/void — cancel a sale (returns items to stock, removed from reports)
router.post('/:id/void', async (req, res) => {
  const id = parse(uuid, req.params.id);
  await voidSale(id);
  clearPublicCache();
  const sale = await getSale(id);
  await logActivity(req, 'sale.void', 'sale', id, { number: sale.number });
  res.json({ sale });
});

export default router;
