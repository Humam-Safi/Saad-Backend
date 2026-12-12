import { db } from '../db/index.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';

const r2 = (n) => Math.round(Number(n) * 100) / 100;

/** Adds pieces back to a product size (creates the size row if needed). Fails if the product was deleted. */
async function addStock(q, productId, size, quantity, productName) {
  if (!productId) throw conflict(`المنتج "${productName}" محذوف، ما فينا نرجّعه للمخزن. سجّله كمعطوب`, 'PRODUCT_DELETED');
  const { rows } = await q(
    `INSERT INTO product_sizes (product_id, size, stock) SELECT $1::uuid, $2::text, $3::int WHERE EXISTS (SELECT 1 FROM products WHERE id = $1::uuid)
     ON CONFLICT (product_id, size) DO UPDATE SET stock = product_sizes.stock + EXCLUDED.stock RETURNING stock`,
    [productId, size, quantity],
  );
  if (!rows.length) throw conflict(`المنتج "${productName}" محذوف، ما فينا نرجّعه للمخزن. سجّله كمعطوب`, 'PRODUCT_DELETED');
}

/** Takes pieces out of a product size; false when there isn't enough. */
async function takeStock(q, productId, size, quantity) {
  if (!productId) return false;
  const { rows } = await q('UPDATE product_sizes SET stock = stock - $3 WHERE product_id = $1 AND size = $2 AND stock >= $3 RETURNING stock', [productId, size, quantity]);
  return rows.length > 0;
}

/**
 * Records a return on a sale.
 * items: [{ sale_item_id, quantity, condition: 'restock' | 'damaged' }]
 * refund_amount: optional; defaults to the price paid for those pieces (the sale discount is shared proportionally).
 */
export async function createReturn(saleId, data, userId) {
  return db.tx(async (q) => {
    const { rows: saleRows } = await q('SELECT * FROM sales WHERE id = $1 FOR UPDATE', [saleId]);
    const sale = saleRows[0];
    if (!sale) throw notFound('البيعة غير موجودة');
    if (sale.status !== 'completed') throw conflict('البيعة ملغاة، ما فيك تسجّل عليها مرتجع', 'SALE_VOID');

    const { rows: saleItems } = await q(
      `SELECT si.*, COALESCE((SELECT SUM(ri.quantity) FROM sale_return_items ri JOIN sale_returns r ON r.id = ri.return_id
                              WHERE ri.sale_item_id = si.id AND r.status = 'completed'), 0) AS returned
       FROM sale_items si WHERE si.sale_id = $1`,
      [saleId],
    );
    const byId = new Map(saleItems.map((i) => [i.id, i]));

    // Merge repeated lines (same sale item + condition) and check what's still returnable.
    const wanted = new Map();
    for (const it of data.items) {
      const k = `${it.sale_item_id}|${it.condition}`;
      wanted.set(k, { ...it, quantity: (wanted.get(k)?.quantity || 0) + it.quantity });
    }
    const perItem = new Map();
    for (const it of wanted.values()) perItem.set(it.sale_item_id, (perItem.get(it.sale_item_id) || 0) + it.quantity);
    const errors = {};
    for (const [saleItemId, qty] of perItem) {
      const si = byId.get(saleItemId);
      if (!si) {
        errors[saleItemId] = 'القطعة مو من هالبيعة';
        continue;
      }
      const left = si.quantity - Number(si.returned);
      if (qty > left) errors[saleItemId] = left > 0 ? `بقي ${left} بس قابلين للإرجاع من ${si.product_name} (${si.size})` : `${si.product_name} (${si.size}) مرتجع بالكامل`;
    }
    if (Object.keys(errors).length) throw badRequest(Object.values(errors)[0], { items: errors }, 'RETURN_QUANTITY_EXCEEDED');

    // Price actually paid per piece after the sale's discount.
    const subtotal = Number(sale.total_revenue) + Number(sale.discount_amount || 0);
    const paidFactor = subtotal > 0 ? Number(sale.total_revenue) / subtotal : 0;
    const lines = [...wanted.values()].map((it) => {
      const si = byId.get(it.sale_item_id);
      return { ...it, si, unit_price: Number(si.unit_price), unit_cost: Number(si.unit_cost) };
    });
    const defaultRefund = r2(lines.reduce((s, l) => s + l.unit_price * l.quantity * paidFactor, 0));

    const { rows: refundedRows } = await q("SELECT COALESCE(SUM(refund_amount), 0) AS n FROM sale_returns WHERE sale_id = $1 AND status = 'completed'", [saleId]);
    const refundable = r2(Number(sale.total_revenue) - Number(refundedRows[0].n));
    const refund = data.refund_amount ?? Math.min(defaultRefund, refundable);
    if (refund > refundable) {
      throw badRequest(`المبلغ المرجّع أكبر من الباقي من هالبيعة (${refundable})`, { refund_amount: `الحد الأقصى ${refundable}` }, 'VALIDATION_ERROR');
    }

    const costAmount = r2(lines.reduce((s, l) => s + l.unit_cost * l.quantity, 0));
    const restockedCost = r2(lines.filter((l) => l.condition === 'restock').reduce((s, l) => s + l.unit_cost * l.quantity, 0));

    const { rows } = await q(
      `INSERT INTO sale_returns (sale_id, reason, notes, refund_amount, cost_amount, restocked_cost, returned_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz, now()), $8) RETURNING id`,
      [saleId, data.reason ?? null, data.notes ?? null, refund, costAmount, restockedCost, data.returned_at ?? null, userId],
    );
    const returnId = rows[0].id;

    for (const l of lines) {
      const { rows: itemRows } = await q(
        `INSERT INTO sale_return_items (return_id, sale_item_id, product_id, product_name, size, quantity, unit_price, unit_cost, condition)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [returnId, l.si.id, l.si.product_id, l.si.product_name, l.si.size, l.quantity, l.unit_price, l.unit_cost, l.condition],
      );
      if (l.condition === 'restock') {
        await addStock(q, l.si.product_id, l.si.size, l.quantity, l.si.product_name);
      } else {
        await q(
          `INSERT INTO damaged_items (source, return_item_id, product_id, product_name, size, quantity, unit_cost, reason, created_by)
           VALUES ('return', $1, $2, $3, $4, $5, $6, $7, $8)`,
          [itemRows[0].id, l.si.product_id, l.si.product_name, l.si.size, l.quantity, l.unit_cost, data.reason ?? null, userId],
        );
      }
    }
    return returnId;
  });
}

/** Cancels a return: restocked pieces leave the stock again, damaged pieces are removed from the damaged list. */
export async function voidReturn(returnId) {
  return db.tx(async (q) => {
    const { rows } = await q("UPDATE sale_returns SET status = 'void', voided_at = now() WHERE id = $1 AND status = 'completed' RETURNING *", [returnId]);
    if (!rows.length) throw conflict('المرتجع غير موجود أو ملغى مسبقاً', 'ALREADY_VOID');
    const { rows: items } = await q('SELECT * FROM sale_return_items WHERE return_id = $1', [returnId]);
    const ids = items.map((i) => i.id);
    const { rows: resolved } = await q("SELECT COUNT(*) AS n FROM damaged_items WHERE return_item_id = ANY($1::uuid[]) AND status <> 'pending'", [ids]);
    if (Number(resolved[0].n)) throw conflict('في قطع معطوبة من هالمرتجع تصلّحت أو انتلفت، رجّعها "على جنب" أول', 'DAMAGED_RESOLVED');
    for (const it of items.filter((i) => i.condition === 'restock')) {
      if (!(await takeStock(q, it.product_id, it.size, it.quantity))) {
        throw conflict(`ما بقى بالمخزن ${it.quantity} من ${it.product_name} (${it.size}) لنلغي المرتجع، يمكن انباعوا من جديد`, 'INSUFFICIENT_STOCK');
      }
    }
    await q('DELETE FROM damaged_items WHERE return_item_id = ANY($1::uuid[])', [ids]);
    return rows[0];
  });
}

export function serializeReturn(r, items) {
  return {
    id: r.id,
    number: r.number,
    sale_id: r.sale_id,
    sale_number: r.sale_number ?? undefined,
    customer_name: r.customer_name ?? undefined,
    status: r.status,
    reason: r.reason,
    notes: r.notes,
    refund_amount: Number(r.refund_amount),
    cost_amount: Number(r.cost_amount),
    restocked_cost: Number(r.restocked_cost),
    // Effect on profit: money given back, minus the value of goods that came back into stock.
    profit_impact: r2(Number(r.restocked_cost) - Number(r.refund_amount)),
    items_count: items ? items.reduce((n, i) => n + i.quantity, 0) : r.items_count !== undefined ? Number(r.items_count) : undefined,
    items: items?.map((i) => ({
      id: i.id,
      sale_item_id: i.sale_item_id,
      product_id: i.product_id,
      product_name: i.product_name,
      size: i.size,
      quantity: i.quantity,
      unit_price: Number(i.unit_price),
      unit_cost: Number(i.unit_cost),
      condition: i.condition,
    })),
    returned_at: r.returned_at,
    voided_at: r.voided_at,
    created_by_name: r.created_by_name ?? undefined,
    created_at: r.created_at,
  };
}

export async function getReturn(id) {
  const r = await db.one(
    `SELECT r.*, s.number AS sale_number, s.customer_name, u.name AS created_by_name
     FROM sale_returns r JOIN sales s ON s.id = r.sale_id LEFT JOIN users u ON u.id = r.created_by WHERE r.id = $1`,
    [id],
  );
  if (!r) return null;
  const items = await db.many('SELECT * FROM sale_return_items WHERE return_id = $1 ORDER BY product_name, size', [id]);
  return serializeReturn(r, items);
}

export async function returnsForSale(saleId) {
  const rows = await db.many(
    `SELECT r.*, u.name AS created_by_name FROM sale_returns r LEFT JOIN users u ON u.id = r.created_by
     WHERE r.sale_id = $1 ORDER BY r.returned_at DESC`,
    [saleId],
  );
  if (!rows.length) return [];
  const items = await db.many('SELECT * FROM sale_return_items WHERE return_id = ANY($1::uuid[]) ORDER BY product_name, size', [rows.map((r) => r.id)]);
  return rows.map((r) => serializeReturn(r, items.filter((i) => i.return_id === r.id)));
}

// ---------- Damaged ----------

/** Takes damaged pieces straight out of stock (found damaged in the store, not returned by a customer). */
export async function damageFromStock(data, userId) {
  return db.tx(async (q) => {
    const { rows: p } = await q('SELECT id, name_ar, cost_price FROM products WHERE id = $1', [data.product_id]);
    if (!p[0]) throw notFound('المنتج غير موجود');
    if (!(await takeStock(q, data.product_id, data.size, data.quantity))) {
      const { rows: s } = await q('SELECT stock FROM product_sizes WHERE product_id = $1 AND size = $2', [data.product_id, data.size]);
      throw conflict(`الموجود بالمخزن من مقاس ${data.size}: ${s[0] ? s[0].stock : 0} بس`, 'INSUFFICIENT_STOCK', { available: s[0] ? Number(s[0].stock) : 0 });
    }
    const { rows } = await q(
      `INSERT INTO damaged_items (source, product_id, product_name, size, quantity, unit_cost, reason, created_by)
       VALUES ('stock', $1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [p[0].id, p[0].name_ar, data.size, data.quantity, Number(p[0].cost_price), data.reason ?? null, userId],
    );
    return rows[0].id;
  });
}

/**
 * Changes what happened to damaged pieces:
 * pending → repaired (back into stock) | disposed (thrown away); disposed → pending (undo).
 */
export async function resolveDamaged(id, { status, notes }, userId) {
  return db.tx(async (q) => {
    const { rows } = await q('SELECT * FROM damaged_items WHERE id = $1 FOR UPDATE', [id]);
    const d = rows[0];
    if (!d) throw notFound('القطعة غير موجودة');
    const allowed = { pending: ['repaired', 'disposed'], disposed: ['pending'], repaired: [] };
    if (d.status === status) return d;
    if (!allowed[d.status].includes(status)) {
      throw conflict(d.status === 'repaired' ? 'هالقطع رجعت للمخزن، ما فيك تغيّر حالتها' : 'تغيير غير مسموح', 'INVALID_STATUS');
    }
    if (status === 'repaired') await addStock(q, d.product_id, d.size, d.quantity, d.product_name);
    const { rows: out } = await q(
      `UPDATE damaged_items SET status = $2, resolution_notes = COALESCE($3, resolution_notes),
         resolved_at = CASE WHEN $2 = 'pending' THEN NULL ELSE now() END,
         resolved_by = CASE WHEN $2 = 'pending' THEN NULL ELSE $4::uuid END
       WHERE id = $1 RETURNING *`,
      [id, status, notes ?? null, userId],
    );
    return out[0];
  });
}

export const serializeDamaged = (d) => ({
  id: d.id,
  number: d.number,
  source: d.source,
  product_id: d.product_id,
  product_name: d.product_name,
  image: d.image ?? undefined,
  size: d.size,
  quantity: d.quantity,
  unit_cost: Number(d.unit_cost),
  total_cost: r2(Number(d.unit_cost) * d.quantity),
  reason: d.reason,
  status: d.status,
  resolution_notes: d.resolution_notes,
  resolved_at: d.resolved_at,
  return_id: d.return_id ?? null,
  return_number: d.return_number ?? null,
  sale_id: d.sale_id ?? null,
  sale_number: d.sale_number ?? null,
  created_by_name: d.created_by_name ?? undefined,
  created_at: d.created_at,
});
