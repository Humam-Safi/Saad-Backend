import { Router } from 'express';
import { db } from '../../db/index.js';
import { SIZES } from '../../config.js';
import { parse, z, uuid, optionalText } from '../../lib/validate.js';
import { pageQuery, pageMeta, sqlParams } from '../../lib/pagination.js';
import { notFound } from '../../lib/errors.js';
import { dateStr, rangeToInstants } from '../../lib/dates.js';
import { clearPublicCache } from '../../lib/cache.js';
import { logActivity } from '../../lib/activity.js';
import { damageFromStock, getReturn, resolveDamaged, serializeDamaged, serializeReturn, voidReturn } from '../../services/returns.js';

// المرتجعات والمعطوب. A return is created from its sale: POST /admin/sales/:id/returns
export const returnsRouter = Router();
export const damagedRouter = Router();

// GET /admin/returns?from=&to=&status=&condition=&search=&page=&limit=
returnsRouter.get('/', async (req, res) => {
  const q = parse(
    z.object({
      ...pageQuery,
      from: dateStr.optional(),
      to: dateStr.optional(),
      status: z.enum(['completed', 'void']).optional(),
      condition: z.enum(['restock', 'damaged']).optional(),
      search: z.string().trim().max(100).optional(),
    }),
    req.query,
  );
  const { values, push } = sqlParams();
  const where = ['true'];
  if (q.from || q.to) {
    const { start, end } = rangeToInstants(q.from || '2000-01-01', q.to || '2999-12-31');
    where.push(`r.returned_at >= ${push(start)} AND r.returned_at < ${push(end)}`);
  }
  if (q.status) where.push(`r.status = ${push(q.status)}`);
  if (q.condition) where.push(`EXISTS (SELECT 1 FROM sale_return_items ri WHERE ri.return_id = r.id AND ri.condition = ${push(q.condition)})`);
  if (q.search) {
    const t = push(`%${q.search}%`);
    const n = push(q.search);
    where.push(`(s.customer_name ILIKE ${t} OR r.reason ILIKE ${t} OR r.number::text = ${n} OR s.number::text = ${n}
                 OR EXISTS (SELECT 1 FROM sale_return_items ri WHERE ri.return_id = r.id AND ri.product_name ILIKE ${t}))`);
  }
  const w = where.join(' AND ');
  const countValues = [...values];
  const [totals, rows] = await Promise.all([
    db.one(
      `SELECT COUNT(*) AS n,
              COALESCE(SUM(r.refund_amount) FILTER (WHERE r.status = 'completed'), 0) AS refunds,
              COALESCE(SUM(r.restocked_cost - r.refund_amount) FILTER (WHERE r.status = 'completed'), 0) AS impact,
              COALESCE(SUM((SELECT SUM(quantity) FROM sale_return_items ri WHERE ri.return_id = r.id AND ri.condition = 'restock')) FILTER (WHERE r.status = 'completed'), 0) AS restocked,
              COALESCE(SUM((SELECT SUM(quantity) FROM sale_return_items ri WHERE ri.return_id = r.id AND ri.condition = 'damaged')) FILTER (WHERE r.status = 'completed'), 0) AS damaged
       FROM sale_returns r JOIN sales s ON s.id = r.sale_id WHERE ${w}`,
      countValues,
    ),
    db.many(
      `SELECT r.*, s.number AS sale_number, s.customer_name, u.name AS created_by_name
       FROM sale_returns r JOIN sales s ON s.id = r.sale_id LEFT JOIN users u ON u.id = r.created_by
       WHERE ${w} ORDER BY r.returned_at DESC LIMIT ${push(q.limit)} OFFSET ${push((q.page - 1) * q.limit)}`,
      values,
    ),
  ]);
  const items = rows.length ? await db.many('SELECT * FROM sale_return_items WHERE return_id = ANY($1::uuid[]) ORDER BY product_name, size', [rows.map((r) => r.id)]) : [];
  res.json({
    data: rows.map((r) => serializeReturn(r, items.filter((i) => i.return_id === r.id))),
    meta: pageMeta(q.page, q.limit, Number(totals.n)),
    totals: { refunds: Number(totals.refunds), profit_impact: Number(totals.impact), restocked_items: Number(totals.restocked), damaged_items: Number(totals.damaged) },
  });
});

returnsRouter.get('/:id', async (req, res) => {
  const ret = await getReturn(parse(uuid, req.params.id));
  if (!ret) throw notFound('المرتجع غير موجود');
  res.json({ return: ret });
});

// POST /admin/returns/:id/void — undo a return entered by mistake
returnsRouter.post('/:id/void', async (req, res) => {
  const id = parse(uuid, req.params.id);
  const row = await voidReturn(id);
  clearPublicCache();
  await logActivity(req, 'return.void', 'return', id, { number: row.number });
  res.json({ return: await getReturn(id) });
});

// ---------- Damaged (المعطوب) ----------

const DAMAGED_SELECT = `
  SELECT d.*, p.real_image_url AS image, r.id AS return_id, r.number AS return_number, s.id AS sale_id, s.number AS sale_number,
         u.name AS created_by_name
  FROM damaged_items d
  LEFT JOIN products p ON p.id = d.product_id
  LEFT JOIN sale_return_items ri ON ri.id = d.return_item_id
  LEFT JOIN sale_returns r ON r.id = ri.return_id
  LEFT JOIN sales s ON s.id = r.sale_id
  LEFT JOIN users u ON u.id = d.created_by`;

// GET /admin/damaged?status=&source=&search=&page=&limit=
damagedRouter.get('/', async (req, res) => {
  const q = parse(
    z.object({
      ...pageQuery,
      status: z.enum(['pending', 'repaired', 'disposed']).optional(),
      source: z.enum(['return', 'stock']).optional(),
      search: z.string().trim().max(100).optional(),
    }),
    req.query,
  );
  const { values, push } = sqlParams();
  const where = ['true'];
  if (q.status) where.push(`d.status = ${push(q.status)}`);
  if (q.source) where.push(`d.source = ${push(q.source)}`);
  if (q.search) {
    const t = push(`%${q.search}%`);
    where.push(`(d.product_name ILIKE ${t} OR d.reason ILIKE ${t} OR d.number::text = ${push(q.search)})`);
  }
  const w = where.join(' AND ');
  const countValues = [...values];
  const [total, rows, counts] = await Promise.all([
    db.one(`SELECT COUNT(*) AS n FROM damaged_items d WHERE ${w}`, countValues),
    db.many(`${DAMAGED_SELECT} WHERE ${w} ORDER BY d.created_at DESC LIMIT ${push(q.limit)} OFFSET ${push((q.page - 1) * q.limit)}`, values),
    db.many('SELECT status, COUNT(*) AS n, SUM(quantity) AS units, SUM(quantity * unit_cost) AS cost FROM damaged_items GROUP BY status'),
  ]);
  const summary = { pending: { count: 0, units: 0, cost: 0 }, repaired: { count: 0, units: 0, cost: 0 }, disposed: { count: 0, units: 0, cost: 0 } };
  for (const c of counts) summary[c.status] = { count: Number(c.n), units: Number(c.units), cost: Number(c.cost) };
  res.json({ data: rows.map(serializeDamaged), meta: pageMeta(q.page, q.limit, Number(total.n)), summary });
});

// POST /admin/damaged — { product_id, size, quantity, reason? } take damaged pieces out of stock
damagedRouter.post('/', async (req, res) => {
  const data = parse(
    z.object({
      product_id: uuid,
      size: z.string().trim().toUpperCase().refine((s) => SIZES.includes(s), 'مقاس غير صالح'),
      quantity: z.coerce.number().int().min(1).max(10000),
      reason: optionalText(500),
    }),
    req.body,
  );
  const id = await damageFromStock(data, req.user.id);
  clearPublicCache();
  const row = await db.one(`${DAMAGED_SELECT} WHERE d.id = $1`, [id]);
  await logActivity(req, 'damaged.create', 'damaged', id, { product: row.product_name, size: row.size, quantity: row.quantity });
  res.status(201).json({ damaged: serializeDamaged(row) });
});

// PATCH /admin/damaged/:id — { status: 'repaired' | 'disposed' | 'pending', notes? }
damagedRouter.patch('/:id', async (req, res) => {
  const id = parse(uuid, req.params.id);
  const data = parse(z.object({ status: z.enum(['pending', 'repaired', 'disposed']), notes: optionalText(500) }), req.body);
  await resolveDamaged(id, data, req.user.id);
  clearPublicCache();
  const row = await db.one(`${DAMAGED_SELECT} WHERE d.id = $1`, [id]);
  await logActivity(req, `damaged.${data.status}`, 'damaged', id, { product: row.product_name, quantity: row.quantity });
  res.json({ damaged: serializeDamaged(row) });
});
