import { Router } from 'express';
import { db } from '../../db/index.js';
import { parse, z, uuid, optionalText, money } from '../../lib/validate.js';
import { pageQuery, pageMeta, sqlParams } from '../../lib/pagination.js';
import { badRequest, notFound, conflict } from '../../lib/errors.js';
import { dateStr, rangeToInstants } from '../../lib/dates.js';
import { clearPublicCache } from '../../lib/cache.js';
import { logActivity } from '../../lib/activity.js';
import { listBatches } from '../../services/batches.js';

// Purchases = buying goods from a supplier / workshop, recorded per category
// (e.g. "50 hoodies at 120,000 each"). They count as spending in the reports.
// They do not change product stock: stock is set per product and size from the product page.
const router = Router();
const r2 = (n) => Math.round(n * 100) / 100;

function serializeItem(i) {
  return {
    id: i.id,
    category_id: i.category_id,
    category_name: i.category_name ?? i.current_category_name ?? null,
    quantity: i.quantity,
    unit_cost: Number(i.unit_cost),
    line_total: r2(Number(i.unit_cost) * i.quantity),
    ...(i.products
      ? {
          allocated: i.products.reduce((n, p) => n + (p.batch_quantity || 0), 0),
          remaining: i.quantity - i.products.reduce((n, p) => n + (p.batch_quantity || 0), 0),
          products: i.products,
        }
      : {}),
    // Only on purchases recorded before the switch to categories:
    ...(i.product_name ? { product_id: i.product_id, product_name: i.product_name, size: i.size } : {}),
  };
}

function serialize(p, items) {
  return {
    id: p.id,
    number: p.number,
    status: p.status,
    supplier: p.supplier,
    notes: p.notes,
    total_cost: Number(p.total_cost),
    items_count: items ? items.reduce((n, i) => n + i.quantity, 0) : Number(p.items_count ?? 0),
    categories: items ? [...new Set(items.map((i) => i.category_name).filter(Boolean))] : p.categories ?? [],
    items: items?.map(serializeItem),
    purchased_at: p.purchased_at,
    voided_at: p.voided_at,
    created_by_name: p.created_by_name ?? undefined,
    created_at: p.created_at,
  };
}

async function load(id) {
  const p = await db.one('SELECT p.*, u.name AS created_by_name FROM purchases p LEFT JOIN users u ON u.id = p.created_by WHERE p.id = $1', [id]);
  if (!p) return null;
  const items = await db.many(
    `SELECT i.*, c.name_ar AS current_category_name FROM purchase_items i
     LEFT JOIN categories c ON c.id = i.category_id
     WHERE i.purchase_id = $1 ORDER BY i.category_name, i.product_name, i.size`,
    [id],
  );
  // Products that came from each batch line
  const linked = items.length
    ? await db.many(
        `SELECT id, name_ar, slug, batch_quantity, purchase_item_id, status FROM products
         WHERE purchase_item_id = ANY($1::uuid[]) ORDER BY created_at`,
        [items.map((i) => i.id)],
      )
    : [];
  for (const i of items) {
    if (i.category_id) {
      i.products = linked
        .filter((p) => p.purchase_item_id === i.id)
        .map((p) => ({ id: p.id, name_ar: p.name_ar, status: p.status, batch_quantity: p.batch_quantity === null ? null : Number(p.batch_quantity) }));
    }
  }
  return serialize(p, items);
}

// GET /admin/purchases?from=&to=&status=&category_id=&search=
router.get('/', async (req, res) => {
  const q = parse(
    z.object({
      ...pageQuery,
      from: dateStr.optional(),
      to: dateStr.optional(),
      status: z.enum(['completed', 'void']).optional(),
      category_id: uuid.optional(),
      search: z.string().trim().max(100).optional(),
    }),
    req.query,
  );
  const { values, push } = sqlParams();
  const where = ['true'];
  if (q.from || q.to) {
    const { start, end } = rangeToInstants(q.from || '2000-01-01', q.to || '2999-12-31');
    where.push(`p.purchased_at >= ${push(start)} AND p.purchased_at < ${push(end)}`);
  }
  if (q.status) where.push(`p.status = ${push(q.status)}`);
  if (q.category_id) where.push(`EXISTS (SELECT 1 FROM purchase_items i WHERE i.purchase_id = p.id AND i.category_id = ${push(q.category_id)})`);
  if (q.search) {
    const t = push(`%${q.search}%`);
    where.push(`(p.supplier ILIKE ${t} OR p.notes ILIKE ${t} OR p.number::text = ${push(q.search)})`);
  }
  const w = where.join(' AND ');
  const totals = await db.one(
    `SELECT COUNT(*) AS n,
            COALESCE(SUM(total_cost) FILTER (WHERE status = 'completed'), 0) AS total,
            COALESCE((SELECT SUM(i.quantity) FROM purchase_items i JOIN purchases p2 ON p2.id = i.purchase_id
                      WHERE p2.status = 'completed' AND p2.id IN (SELECT p.id FROM purchases p WHERE ${w})), 0) AS units
     FROM purchases p WHERE ${w}`,
    values,
  );
  const rows = await db.many(
    `SELECT p.*,
            (SELECT COALESCE(SUM(quantity), 0) FROM purchase_items i WHERE i.purchase_id = p.id) AS items_count,
            (SELECT array_agg(DISTINCT i.category_name) FROM purchase_items i WHERE i.purchase_id = p.id AND i.category_name IS NOT NULL) AS categories
     FROM purchases p WHERE ${w} ORDER BY p.purchased_at DESC LIMIT ${push(q.limit)} OFFSET ${push((q.page - 1) * q.limit)}`,
    values,
  );
  res.json({
    data: rows.map((p) => serialize(p)),
    meta: pageMeta(q.page, q.limit, Number(totals.n)),
    totals: { total_cost: Number(totals.total), units: Number(totals.units) },
  });
});

// GET /admin/purchases/batches?category_id=&exclude_product_id=&available=true
// Batches (purchase lines) of a category with how many pieces are still not assigned to products.
router.get('/batches', async (req, res) => {
  const q = parse(z.object({ category_id: uuid, exclude_product_id: uuid.optional(), available: z.enum(['true', 'false']).optional() }), req.query);
  const data = await listBatches({ categoryId: q.category_id, excludeProductId: q.exclude_product_id ?? null, onlyAvailable: q.available === 'true' });
  res.json({ data });
});

router.get('/:id', async (req, res) => {
  const p = await load(parse(uuid, req.params.id));
  if (!p) throw notFound('عملية الشراء غير موجودة');
  res.json({ purchase: p });
});

// POST /admin/purchases
// { supplier?, notes?, purchased_at?, items: [{ category_id, quantity, unit_cost }] }
router.post('/', async (req, res) => {
  const data = parse(
    z.object({
      supplier: optionalText(150),
      notes: optionalText(1000),
      purchased_at: z.string().datetime({ offset: true, message: 'تاريخ غير صالح (ISO 8601)' }).optional(),
      items: z
        .array(
          z.object({
            category_id: uuid,
            quantity: z.coerce.number({ invalid_type_error: 'يجب أن يكون رقماً' }).int('عدد صحيح').min(1, 'الكمية 1 على الأقل').max(1000000),
            unit_cost: money,
          }),
        )
        .min(1, 'أضف فئة واحدة على الأقل')
        .max(100),
    }),
    req.body,
  );

  const ids = [...new Set(data.items.map((i) => i.category_id))];
  const cats = await db.many('SELECT id, name_ar FROM categories WHERE id = ANY($1::uuid[])', [ids]);
  const names = new Map(cats.map((c) => [c.id, c.name_ar]));
  const missing = ids.filter((id) => !names.has(id));
  if (missing.length) throw badRequest('فئة غير موجودة', { items: 'فئة غير موجودة' }, 'VALIDATION_ERROR');

  const total = r2(data.items.reduce((s, l) => s + l.unit_cost * l.quantity, 0));
  const id = await db.tx(async (q) => {
    const { rows } = await q(
      `INSERT INTO purchases (supplier, notes, total_cost, purchased_at, created_by)
       VALUES ($1, $2, $3, COALESCE($4::timestamptz, now()), $5) RETURNING id`,
      [data.supplier ?? null, data.notes ?? null, total, data.purchased_at ?? null, req.user.id],
    );
    for (const l of data.items) {
      await q('INSERT INTO purchase_items (purchase_id, category_id, category_name, quantity, unit_cost) VALUES ($1, $2, $3, $4, $5)', [
        rows[0].id,
        l.category_id,
        names.get(l.category_id),
        l.quantity,
        l.unit_cost,
      ]);
    }
    return rows[0].id;
  });
  const purchase = await load(id);
  await logActivity(req, 'purchase.create', 'purchase', id, { number: purchase.number, total: purchase.total_cost, categories: purchase.categories });
  res.status(201).json({ purchase });
});

// POST /admin/purchases/:id/void — removes the purchase from the reports.
// (Old product-based purchases also take their quantities back out of stock.)
router.post('/:id/void', async (req, res) => {
  const id = parse(uuid, req.params.id);
  let touchedStock = false;
  await db.tx(async (q) => {
    const { rows } = await q("UPDATE purchases SET status = 'void', voided_at = now() WHERE id = $1 AND status = 'completed' RETURNING id", [id]);
    if (!rows.length) throw conflict('عملية الشراء غير موجودة أو ملغاة مسبقاً', 'ALREADY_VOID');
    const { rows: legacy } = await q(
      'SELECT product_id, product_name, size, quantity FROM purchase_items WHERE purchase_id = $1 AND product_id IS NOT NULL AND size IS NOT NULL',
      [id],
    );
    const shortages = [];
    for (const it of legacy) {
      const r = await q('UPDATE product_sizes SET stock = stock - $3 WHERE product_id = $1 AND size = $2 AND stock >= $3 RETURNING stock', [it.product_id, it.size, it.quantity]);
      if (!r.rows.length) shortages.push({ product_name: it.product_name, size: it.size, quantity: it.quantity });
      else touchedStock = true;
    }
    if (shortages.length) throw conflict('لا يمكن الإلغاء: جزء من هذه البضاعة انباع', 'STOCK_ALREADY_SOLD', { items: shortages });
  });
  if (touchedStock) clearPublicCache();
  const purchase = await load(id);
  await logActivity(req, 'purchase.void', 'purchase', id, { number: purchase.number });
  res.json({ purchase });
});

export default router;
