import { Router } from 'express';
import { db } from '../../db/index.js';
import { parse, z, uuid, optionalText, money } from '../../lib/validate.js';
import { pageQuery, pageMeta, sqlParams } from '../../lib/pagination.js';
import { conflict, notFound } from '../../lib/errors.js';
import { dateStr, rangeToInstants } from '../../lib/dates.js';
import { clearPublicCache } from '../../lib/cache.js';
import { logActivity } from '../../lib/activity.js';
import { createSale, getSale } from '../../services/sales.js';
import { CHANNELS } from './sales.js';

// Order requests sent from the customer app (cart checkout).
const router = Router();
const STATUSES = ['new', 'contacted', 'converted', 'cancelled'];
const LABELS = { new: 'جديد', contacted: 'تم التواصل', converted: 'تم البيع', cancelled: 'ملغي' };

function serialize(o, items) {
  return {
    id: o.id,
    number: o.number,
    status: o.status,
    status_label: LABELS[o.status],
    customer_name: o.customer_name,
    phone: o.phone,
    governorate: o.governorate,
    address: o.address,
    notes: o.notes,
    admin_notes: o.admin_notes,
    subtotal: Number(o.subtotal),
    user_id: o.user_id,
    sale_id: o.sale_id,
    items_count: items ? items.reduce((n, i) => n + i.quantity, 0) : Number(o.items_count ?? 0),
    items: items?.map((i) => ({
      id: i.id,
      product_id: i.product_id,
      product_name: i.product_name,
      size: i.size,
      quantity: i.quantity,
      unit_price: Number(i.unit_price),
      line_total: Number(i.unit_price) * i.quantity,
      current_stock: i.current_stock === undefined || i.current_stock === null ? null : Number(i.current_stock),
    })),
    created_at: o.created_at,
    updated_at: o.updated_at,
  };
}

async function load(id) {
  const o = await db.one('SELECT * FROM order_requests WHERE id = $1', [id]);
  if (!o) return null;
  const items = await db.many(
    `SELECT i.*, ps.stock AS current_stock FROM order_request_items i
     LEFT JOIN product_sizes ps ON ps.product_id = i.product_id AND ps.size = i.size
     WHERE i.request_id = $1 ORDER BY i.product_name`,
    [id],
  );
  return serialize(o, items);
}

// GET /admin/order-requests?status=new&search=&from=&to=
router.get('/', async (req, res) => {
  const q = parse(
    z.object({ ...pageQuery, status: z.enum(STATUSES).optional(), search: z.string().trim().max(100).optional(), from: dateStr.optional(), to: dateStr.optional() }),
    req.query,
  );
  const { values, push } = sqlParams();
  const where = ['true'];
  if (q.status) where.push(`o.status = ${push(q.status)}`);
  if (q.search) {
    const t = push(`%${q.search}%`);
    where.push(`(o.customer_name ILIKE ${t} OR o.phone ILIKE ${t} OR o.number::text = ${push(q.search)})`);
  }
  if (q.from || q.to) {
    const { start, end } = rangeToInstants(q.from || '2000-01-01', q.to || '2999-12-31');
    where.push(`o.created_at >= ${push(start)} AND o.created_at < ${push(end)}`);
  }
  const w = where.join(' AND ');
  const total = Number((await db.one(`SELECT COUNT(*) AS n FROM order_requests o WHERE ${w}`, values)).n);
  const rows = await db.many(
    `SELECT o.*, (SELECT COALESCE(SUM(quantity), 0) FROM order_request_items i WHERE i.request_id = o.id) AS items_count
     FROM order_requests o WHERE ${w} ORDER BY o.created_at DESC LIMIT ${push(q.limit)} OFFSET ${push((q.page - 1) * q.limit)}`,
    values,
  );
  const counts = await db.many('SELECT status, COUNT(*) AS n FROM order_requests GROUP BY status');
  res.json({
    data: rows.map((o) => serialize(o)),
    meta: pageMeta(q.page, q.limit, total),
    counts: Object.fromEntries(STATUSES.map((s) => [s, Number(counts.find((c) => c.status === s)?.n || 0)])),
  });
});

router.get('/:id', async (req, res) => {
  const order = await load(parse(uuid, req.params.id));
  if (!order) throw notFound('الطلب غير موجود');
  res.json({ order });
});

// PATCH /admin/order-requests/:id — status (new / contacted / cancelled) and internal notes
router.patch('/:id', async (req, res) => {
  const id = parse(uuid, req.params.id);
  const body = parse(z.object({ status: z.enum(['new', 'contacted', 'cancelled']).optional(), admin_notes: optionalText(2000) }), req.body);
  const current = await db.one('SELECT status FROM order_requests WHERE id = $1', [id]);
  if (!current) throw notFound('الطلب غير موجود');
  if (current.status === 'converted' && body.status) throw conflict('الطلب مسجّل كبيعة. ألغِ البيعة أولاً لتغيير حالته', 'ALREADY_CONVERTED');
  await db.query(
    `UPDATE order_requests SET status = COALESCE($2, status),
       admin_notes = CASE WHEN $3::boolean THEN $4 ELSE admin_notes END, updated_at = now() WHERE id = $1`,
    [id, body.status ?? null, body.admin_notes !== undefined, body.admin_notes ?? null],
  );
  await logActivity(req, 'order_request.update', 'order_request', id, body);
  res.json({ order: await load(id) });
});

// POST /admin/order-requests/:id/convert — turn the request into a recorded sale (takes items out of stock).
// Optional body: { channel, discount_amount, notes, items: [...] } to adjust what was actually sold.
router.post('/:id/convert', async (req, res) => {
  const id = parse(uuid, req.params.id);
  const body = parse(
    z.object({
      channel: z.enum(CHANNELS).default('app'),
      discount_amount: money.optional(),
      notes: optionalText(1000),
      sold_at: z.string().datetime({ offset: true }).optional(),
      items: z
        .array(z.object({ product_id: uuid, size: z.string().trim().toUpperCase(), quantity: z.coerce.number().int().min(1), unit_price: money.optional() }))
        .min(1)
        .optional(),
    }),
    req.body,
  );
  const order = await load(id);
  if (!order) throw notFound('الطلب غير موجود');
  if (order.status === 'converted') throw conflict('هذا الطلب مسجّل كبيعة مسبقاً', 'ALREADY_CONVERTED');

  const items =
    body.items ??
    order.items
      .filter((i) => i.product_id)
      .map((i) => ({ product_id: i.product_id, size: i.size, quantity: i.quantity, unit_price: i.unit_price }));
  if (!items.length) throw conflict('منتجات هذا الطلب محذوفة، أدخل المنتجات يدوياً', 'NO_ITEMS');

  const saleId = await createSale(
    {
      order_request_id: id,
      customer_name: order.customer_name,
      phone: order.phone,
      channel: body.channel,
      notes: body.notes ?? ([order.governorate, order.address].filter(Boolean).join(' - ') || null),
      discount_amount: body.discount_amount,
      sold_at: body.sold_at,
      items,
    },
    req.user.id,
  );
  clearPublicCache();
  const sale = await getSale(saleId);
  await logActivity(req, 'order_request.convert', 'order_request', id, { sale_id: saleId, sale_number: sale.number });
  res.status(201).json({ order: await load(id), sale });
});

router.delete('/:id', async (req, res) => {
  const id = parse(uuid, req.params.id);
  const current = await db.one('SELECT status, number FROM order_requests WHERE id = $1', [id]);
  if (!current) throw notFound('الطلب غير موجود');
  if (current.status === 'converted') throw conflict('لا يمكن حذف طلب مسجّل كبيعة', 'ALREADY_CONVERTED');
  await db.query('DELETE FROM order_requests WHERE id = $1', [id]);
  await logActivity(req, 'order_request.delete', 'order_request', id, { number: current.number });
  res.json({ ok: true });
});

export default router;
