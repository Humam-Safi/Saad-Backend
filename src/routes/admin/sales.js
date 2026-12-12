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
import { createReturn, getReturn } from '../../services/returns.js';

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
            COALESCE(SUM(profit) FILTER (WHERE status = 'completed'), 0) AS profit,
            COALESCE(SUM((SELECT SUM(r.refund_amount) FROM sale_returns r WHERE r.sale_id = s.id AND r.status = 'completed')) FILTER (WHERE status = 'completed'), 0) AS refunds,
            COALESCE(SUM((SELECT SUM(r.restocked_cost) FROM sale_returns r WHERE r.sale_id = s.id AND r.status = 'completed')) FILTER (WHERE status = 'completed'), 0) AS restocked
     FROM sales s WHERE ${w}`,
    values,
  );
  const rows = await db.many(
    `SELECT s.*, (SELECT COALESCE(SUM(quantity), 0) FROM sale_items si WHERE si.sale_id = s.id) AS items_count,
            (SELECT COALESCE(SUM(ri.quantity), 0) FROM sale_return_items ri JOIN sale_returns r ON r.id = ri.return_id
             WHERE r.sale_id = s.id AND r.status = 'completed') AS returned_count,
            (SELECT COALESCE(SUM(refund_amount), 0) FROM sale_returns r WHERE r.sale_id = s.id AND r.status = 'completed') AS refunded_amount,
            (SELECT COALESCE(SUM(restocked_cost), 0) FROM sale_returns r WHERE r.sale_id = s.id AND r.status = 'completed') AS restocked_cost
     FROM sales s WHERE ${w} ORDER BY s.sold_at DESC LIMIT ${push(q.limit)} OFFSET ${push((q.page - 1) * q.limit)}`,
    values,
  );
  res.json({
    data: rows.map((s) => serializeSale(s)),
    meta: pageMeta(q.page, q.limit, Number(totals.n)),
    totals: {
      revenue: Number(totals.revenue),
      cost: Number(totals.cost),
      profit: Number(totals.profit),
      // After returns: money given back, and the cost of goods that came back into stock
      refunds: Number(totals.refunds),
      net_revenue: Number(totals.revenue) - Number(totals.refunds),
      net_profit: Math.round((Number(totals.profit) - Number(totals.refunds) + Number(totals.restocked)) * 100) / 100,
    },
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

// POST /admin/sales/:id/returns — المرتجع: the customer brings pieces back.
// { items: [{ sale_item_id, quantity, condition: 'restock' | 'damaged' }], refund_amount?, reason?, notes?, returned_at? }
// restock = back into stock; damaged = set aside in the damaged list (المعطوب).
router.post('/:id/returns', async (req, res) => {
  const id = parse(uuid, req.params.id);
  const data = parse(
    z.object({
      items: z
        .array(
          z.object({
            sale_item_id: uuid,
            quantity: z.coerce.number().int().min(1).max(10000),
            condition: z.enum(['restock', 'damaged'], { errorMap: () => ({ message: 'اختار: للمخزن أو معطوب' }) }),
          }),
        )
        .min(1, 'اختار قطعة وحدة على الأقل')
        .max(100),
      refund_amount: money.optional(),
      reason: optionalText(500),
      notes: optionalText(1000),
      returned_at: z.string().datetime({ offset: true, message: 'تاريخ غير صالح (ISO 8601)' }).optional(),
    }),
    req.body,
  );
  const returnId = await createReturn(id, data, req.user.id);
  clearPublicCache();
  const ret = await getReturn(returnId);
  await logActivity(req, 'return.create', 'return', returnId, { number: ret.number, sale: ret.sale_number, refund: ret.refund_amount });
  res.status(201).json({ return: ret, sale: await getSale(id) });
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
