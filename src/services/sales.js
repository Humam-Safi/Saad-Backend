import { db } from '../db/index.js';
import { conflict, badRequest, notFound } from '../lib/errors.js';
import { returnsForSale } from './returns.js';

const r2 = (n) => Math.round(n * 100) / 100;

/**
 * Records a sale inside a transaction: copies current cost, uses the given selling price
 * (or the product's current price) and takes the quantities out of stock.
 */
export async function createSale(data, userId) {
  return db.tx(async (q) => {
    const lines = [];
    const shortages = [];
    for (const item of data.items) {
      const { rows } = await q('SELECT id, name_ar, price, cost_price FROM products WHERE id = $1', [item.product_id]);
      const product = rows[0];
      if (!product) throw notFound(`منتج غير موجود: ${item.product_id}`);

      const taken = await q(
        'UPDATE product_sizes SET stock = stock - $3 WHERE product_id = $1 AND size = $2 AND stock >= $3 RETURNING stock',
        [item.product_id, item.size, item.quantity],
      );
      if (!taken.rows.length) {
        const { rows: s } = await q('SELECT stock FROM product_sizes WHERE product_id = $1 AND size = $2', [item.product_id, item.size]);
        shortages.push({ product_id: item.product_id, name: product.name_ar, size: item.size, requested: item.quantity, available: s[0] ? Number(s[0].stock) : 0 });
        continue;
      }
      lines.push({
        product_id: product.id,
        product_name: product.name_ar,
        size: item.size,
        quantity: item.quantity,
        unit_price: item.unit_price ?? Number(product.price),
        unit_cost: Number(product.cost_price),
      });
    }
    if (shortages.length) {
      // Throwing rolls back every stock change made above.
      throw conflict('الكمية غير كافية في المخزون لبعض المنتجات', 'INSUFFICIENT_STOCK', { items: shortages });
    }

    const revenue = r2(lines.reduce((s, l) => s + l.unit_price * l.quantity, 0) - (data.discount_amount || 0));
    if (revenue < 0) throw badRequest('الخصم أكبر من قيمة البيعة', null, 'VALIDATION_ERROR');
    const cost = r2(lines.reduce((s, l) => s + l.unit_cost * l.quantity, 0));

    const { rows } = await q(
      `INSERT INTO sales (order_request_id, customer_name, phone, channel, notes, discount_amount, total_revenue, total_cost, sold_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9::timestamptz, now()), $10) RETURNING id`,
      [data.order_request_id ?? null, data.customer_name ?? null, data.phone ?? null, data.channel, data.notes ?? null, data.discount_amount || 0,
        revenue, cost, data.sold_at ?? null, userId],
    );
    const saleId = rows[0].id;
    for (const l of lines) {
      await q(
        `INSERT INTO sale_items (sale_id, product_id, product_name, size, quantity, unit_price, unit_cost)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [saleId, l.product_id, l.product_name, l.size, l.quantity, l.unit_price, l.unit_cost],
      );
    }
    if (data.order_request_id) {
      await q("UPDATE order_requests SET status = 'converted', sale_id = $2, updated_at = now() WHERE id = $1", [data.order_request_id, saleId]);
    }
    return saleId;
  });
}

/** Cancels a sale: puts the items back in stock and removes it from reports. */
export async function voidSale(saleId) {
  return db.tx(async (q) => {
    const { rows: active } = await q("SELECT COUNT(*) AS n FROM sale_returns WHERE sale_id = $1 AND status = 'completed'", [saleId]);
    if (Number(active[0].n)) throw conflict('على هالبيعة مرتجعات، ألغِ المرتجعات أول بعدين ألغِ البيعة', 'HAS_RETURNS');
    const { rows } = await q("UPDATE sales SET status = 'void', voided_at = now() WHERE id = $1 AND status = 'completed' RETURNING *", [saleId]);
    if (!rows.length) throw conflict('البيعة غير موجودة أو ملغاة مسبقاً', 'ALREADY_VOID');
    const { rows: items } = await q('SELECT product_id, size, quantity FROM sale_items WHERE sale_id = $1 AND product_id IS NOT NULL', [saleId]);
    for (const it of items) {
      await q(
        `INSERT INTO product_sizes (product_id, size, stock) SELECT $1::uuid, $2::text, $3::int WHERE EXISTS (SELECT 1 FROM products WHERE id = $1::uuid)
         ON CONFLICT (product_id, size) DO UPDATE SET stock = product_sizes.stock + EXCLUDED.stock`,
        [it.product_id, it.size, it.quantity],
      );
    }
    if (rows[0].order_request_id) {
      await q("UPDATE order_requests SET status = 'contacted', sale_id = NULL, updated_at = now() WHERE id = $1", [rows[0].order_request_id]);
    }
    return rows[0];
  });
}

export async function getSale(id) {
  const sale = await db.one(
    `SELECT s.*, u.name AS created_by_name, o.number AS order_request_number
     FROM sales s LEFT JOIN users u ON u.id = s.created_by LEFT JOIN order_requests o ON o.id = s.order_request_id
     WHERE s.id = $1`,
    [id],
  );
  if (!sale) return null;
  const items = await db.many(
    `SELECT si.*, COALESCE((SELECT SUM(ri.quantity) FROM sale_return_items ri JOIN sale_returns r ON r.id = ri.return_id
                            WHERE ri.sale_item_id = si.id AND r.status = 'completed'), 0) AS returned_quantity
     FROM sale_items si WHERE si.sale_id = $1 ORDER BY product_name, size`,
    [id],
  );
  const returns = await returnsForSale(id);
  const active = returns.filter((r) => r.status === 'completed');
  sale.refunded_amount = active.reduce((n, r) => n + r.refund_amount, 0);
  sale.restocked_cost = active.reduce((n, r) => n + r.restocked_cost, 0);
  sale.returned_count = active.reduce((n, r) => n + r.items_count, 0);
  return { ...serializeSale(sale, items), returns };
}

export function serializeSale(s, items) {
  return {
    id: s.id,
    number: s.number,
    status: s.status,
    channel: s.channel,
    customer_name: s.customer_name,
    phone: s.phone,
    notes: s.notes,
    order_request_id: s.order_request_id,
    order_request_number: s.order_request_number ?? undefined,
    subtotal: r2(Number(s.total_revenue) + Number(s.discount_amount || 0)),
    discount_amount: Number(s.discount_amount || 0),
    total_revenue: Number(s.total_revenue),
    total_cost: Number(s.total_cost),
    profit: Number(s.profit),
    items_count: items ? items.reduce((n, i) => n + i.quantity, 0) : s.items_count !== undefined ? Number(s.items_count) : undefined,
    // Returns (المرتجعات) on this sale
    returned_count: Number(s.returned_count || 0),
    refunded_amount: r2(Number(s.refunded_amount || 0)),
    net_revenue: r2(Number(s.total_revenue) - Number(s.refunded_amount || 0)),
    net_profit: r2(Number(s.profit) - Number(s.refunded_amount || 0) + Number(s.restocked_cost || 0)),
    return_status: !Number(s.returned_count) ? 'none' : (items ? items.reduce((n, i) => n + i.quantity, 0) : Number(s.items_count)) <= Number(s.returned_count) ? 'full' : 'partial',
    items: items?.map((i) => ({
      id: i.id,
      product_id: i.product_id,
      product_name: i.product_name,
      size: i.size,
      quantity: i.quantity,
      unit_price: Number(i.unit_price),
      unit_cost: Number(i.unit_cost),
      line_revenue: r2(Number(i.unit_price) * i.quantity),
      line_profit: r2((Number(i.unit_price) - Number(i.unit_cost)) * i.quantity),
      returned_quantity: Number(i.returned_quantity || 0),
      returnable_quantity: i.quantity - Number(i.returned_quantity || 0),
    })),
    sold_at: s.sold_at,
    voided_at: s.voided_at,
    created_by_name: s.created_by_name ?? undefined,
    created_at: s.created_at,
  };
}
