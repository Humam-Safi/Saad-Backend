import { Router } from 'express';
import { db } from '../../db/index.js';
import { SIZES } from '../../config.js';
import { parse, z, uuid, optionalText, money } from '../../lib/validate.js';
import { pageQuery, pageMeta, sqlParams } from '../../lib/pagination.js';
import { notFound, conflict } from '../../lib/errors.js';
import { dateStr, rangeToInstants } from '../../lib/dates.js';
import { clearPublicCache } from '../../lib/cache.js';
import { logActivity } from '../../lib/activity.js';

// Purchases = buying stock from a supplier / workshop. Adds the quantities to stock and counts as spending.
const router = Router();
const r2 = (n) => Math.round(n * 100) / 100;

function serialize(p, items) {
  return {
    id: p.id,
    number: p.number,
    status: p.status,
    supplier: p.supplier,
    notes: p.notes,
    total_cost: Number(p.total_cost),
    items_count: items ? items.reduce((n, i) => n + i.quantity, 0) : Number(p.items_count ?? 0),
    items: items?.map((i) => ({
      id: i.id,
      product_id: i.product_id,
      product_name: i.product_name,
      size: i.size,
      quantity: i.quantity,
      unit_cost: Number(i.unit_cost),
      line_total: r2(Number(i.unit_cost) * i.quantity),
    })),
    purchased_at: p.purchased_at,
    voided_at: p.voided_at,
    created_by_name: p.created_by_name ?? undefined,
    created_at: p.created_at,
  };
}

async function load(id) {
  const p = await db.one('SELECT p.*, u.name AS created_by_name FROM purchases p LEFT JOIN users u ON u.id = p.created_by WHERE p.id = $1', [id]);
  if (!p) return null;
  const items = await db.many('SELECT * FROM purchase_items WHERE purchase_id = $1 ORDER BY product_name, size', [id]);
  return serialize(p, items);
}

router.get('/', async (req, res) => {
  const q = parse(
    z.object({ ...pageQuery, from: dateStr.optional(), to: dateStr.optional(), status: z.enum(['completed', 'void']).optional(), search: z.string().trim().max(100).optional() }),
    req.query,
  );
  const { values, push } = sqlParams();
  const where = ['true'];
  if (q.from || q.to) {
    const { start, end } = rangeToInstants(q.from || '2000-01-01', q.to || '2999-12-31');
    where.push(`p.purchased_at >= ${push(start)} AND p.purchased_at < ${push(end)}`);
  }
  if (q.status) where.push(`p.status = ${push(q.status)}`);
  if (q.search) {
    const t = push(`%${q.search}%`);
    where.push(`(p.supplier ILIKE ${t} OR p.notes ILIKE ${t} OR p.number::text = ${push(q.search)})`);
  }
  const w = where.join(' AND ');
  const totals = await db.one(`SELECT COUNT(*) AS n, COALESCE(SUM(total_cost) FILTER (WHERE status = 'completed'), 0) AS total FROM purchases p WHERE ${w}`, values);
  const rows = await db.many(
    `SELECT p.*, (SELECT COALESCE(SUM(quantity), 0) FROM purchase_items i WHERE i.purchase_id = p.id) AS items_count
     FROM purchases p WHERE ${w} ORDER BY p.purchased_at DESC LIMIT ${push(q.limit)} OFFSET ${push((q.page - 1) * q.limit)}`,
    values,
  );
  res.json({ data: rows.map((p) => serialize(p)), meta: pageMeta(q.page, q.limit, Number(totals.n)), totals: { total_cost: Number(totals.total) } });
});

router.get('/:id', async (req, res) => {
  const p = await load(parse(uuid, req.params.id));
  if (!p) throw notFound('عملية الشراء غير موجودة');
  res.json({ purchase: p });
});

// POST /admin/purchases
router.post('/', async (req, res) => {
  const data = parse(
    z.object({
      supplier: optionalText(150),
      notes: optionalText(1000),
      purchased_at: z.string().datetime({ offset: true, message: 'تاريخ غير صالح (ISO 8601)' }).optional(),
      // true = also set each product's cost price to this purchase's unit cost
      update_cost_price: z.boolean().default(false),
      items: z
        .array(
          z.object({
            product_id: uuid,
            size: z.string().trim().toUpperCase().refine((s) => SIZES.includes(s), 'مقاس غير صالح'),
            quantity: z.coerce.number().int().min(1).max(100000),
            unit_cost: money.optional(), // empty = product's current cost price
          }),
        )
        .min(1, 'أضف منتجاً واحداً على الأقل')
        .max(200),
    }),
    req.body,
  );

  const id = await db.tx(async (q) => {
    const lines = [];
    for (const it of data.items) {
      const { rows } = await q('SELECT id, name_ar, cost_price FROM products WHERE id = $1', [it.product_id]);
      if (!rows[0]) throw notFound(`منتج غير موجود: ${it.product_id}`);
      const unitCost = it.unit_cost ?? Number(rows[0].cost_price);
      lines.push({ ...it, unit_cost: unitCost, product_name: rows[0].name_ar });
      await q(
        `INSERT INTO product_sizes (product_id, size, stock) VALUES ($1, $2, $3)
         ON CONFLICT (product_id, size) DO UPDATE SET stock = product_sizes.stock + EXCLUDED.stock`,
        [it.product_id, it.size, it.quantity],
      );
      if (data.update_cost_price) await q('UPDATE products SET cost_price = $2, updated_at = now() WHERE id = $1', [it.product_id, unitCost]);
    }
    const total = r2(lines.reduce((s, l) => s + l.unit_cost * l.quantity, 0));
    const { rows } = await q(
      `INSERT INTO purchases (supplier, notes, total_cost, purchased_at, created_by)
       VALUES ($1, $2, $3, COALESCE($4::timestamptz, now()), $5) RETURNING id`,
      [data.supplier ?? null, data.notes ?? null, total, data.purchased_at ?? null, req.user.id],
    );
    for (const l of lines) {
      await q(
        'INSERT INTO purchase_items (purchase_id, product_id, product_name, size, quantity, unit_cost) VALUES ($1, $2, $3, $4, $5, $6)',
        [rows[0].id, l.product_id, l.product_name, l.size, l.quantity, l.unit_cost],
      );
    }
    return rows[0].id;
  });
  clearPublicCache();
  const purchase = await load(id);
  await logActivity(req, 'purchase.create', 'purchase', id, { number: purchase.number, total: purchase.total_cost });
  res.status(201).json({ purchase });
});

// POST /admin/purchases/:id/void — removes the quantities from stock again
router.post('/:id/void', async (req, res) => {
  const id = parse(uuid, req.params.id);
  await db.tx(async (q) => {
    const { rows } = await q("UPDATE purchases SET status = 'void', voided_at = now() WHERE id = $1 AND status = 'completed' RETURNING id", [id]);
    if (!rows.length) throw conflict('عملية الشراء غير موجودة أو ملغاة مسبقاً', 'ALREADY_VOID');
    const { rows: items } = await q('SELECT product_id, product_name, size, quantity FROM purchase_items WHERE purchase_id = $1 AND product_id IS NOT NULL', [id]);
    const shortages = [];
    for (const it of items) {
      const r = await q('UPDATE product_sizes SET stock = stock - $3 WHERE product_id = $1 AND size = $2 AND stock >= $3 RETURNING stock', [it.product_id, it.size, it.quantity]);
      if (!r.rows.length) shortages.push({ product_name: it.product_name, size: it.size, quantity: it.quantity });
    }
    if (shortages.length) throw conflict('لا يمكن الإلغاء: جزء من هذه البضاعة انباع', 'STOCK_ALREADY_SOLD', { items: shortages });
  });
  clearPublicCache();
  const purchase = await load(id);
  await logActivity(req, 'purchase.void', 'purchase', id, { number: purchase.number });
  res.json({ purchase });
});

export default router;
