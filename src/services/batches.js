// Purchase batches (شروات): one purchase line = one batch of a category, e.g. "50 hoodies at 120,000".
// Products can be linked to a batch with how many of their pieces came from it.
import { db } from '../db/index.js';
import { badRequest, conflict } from '../lib/errors.js';

const r2 = (n) => Math.round(n * 100) / 100;

export function serializeBatch(b) {
  const quantity = Number(b.quantity);
  const allocated = Number(b.allocated || 0);
  return {
    purchase_item_id: b.id,
    purchase_id: b.purchase_id,
    purchase_number: b.number,
    purchased_at: b.purchased_at,
    supplier: b.supplier,
    category_id: b.category_id,
    category_name: b.category_name,
    quantity,
    unit_cost: Number(b.unit_cost),
    line_total: r2(quantity * Number(b.unit_cost)),
    allocated,
    remaining: quantity - allocated,
    products_count: Number(b.products_count || 0),
  };
}

/** Batches of a category from completed purchases, newest first. excludeProductId: don't count that product's pieces. */
export async function listBatches({ categoryId, excludeProductId = null, onlyAvailable = false }) {
  const rows = await db.many(
    `SELECT pi.id, pi.purchase_id, pi.category_id, COALESCE(c.name_ar, pi.category_name) AS category_name, pi.quantity, pi.unit_cost,
            pu.number, pu.purchased_at, pu.supplier,
            COALESCE(SUM(p.batch_quantity) FILTER (WHERE $2::uuid IS NULL OR p.id <> $2::uuid), 0) AS allocated,
            COUNT(p.id) FILTER (WHERE $2::uuid IS NULL OR p.id <> $2::uuid) AS products_count
     FROM purchase_items pi
     JOIN purchases pu ON pu.id = pi.purchase_id
     LEFT JOIN categories c ON c.id = pi.category_id
     LEFT JOIN products p ON p.purchase_item_id = pi.id
     WHERE pu.status = 'completed' AND pi.category_id = $1
     GROUP BY pi.id, c.name_ar, pu.id
     ORDER BY pu.purchased_at DESC, pu.number DESC`,
    [categoryId, excludeProductId],
  );
  const list = rows.map(serializeBatch);
  return onlyAvailable ? list.filter((b) => b.remaining > 0) : list;
}

/**
 * Validates linking a product to a batch inside a transaction (locks the batch row).
 * Returns the batch line ({ unit_cost, ... }) or null when no batch is linked.
 */
export async function checkBatchLink(q, { purchaseItemId, categoryId, batchQuantity, productId = null, currentPurchaseItemId = null }) {
  if (!purchaseItemId) return null;
  const { rows } = await q(
    `SELECT pi.*, pu.status, pu.number FROM purchase_items pi JOIN purchases pu ON pu.id = pi.purchase_id
     WHERE pi.id = $1 FOR UPDATE OF pi`,
    [purchaseItemId],
  );
  const line = rows[0];
  if (!line) throw badRequest('الشروة غير موجودة', { purchase_item_id: 'غير موجودة' }, 'VALIDATION_ERROR');
  // A product may keep a batch whose purchase was voided later, but can't be newly linked to one.
  if (line.status !== 'completed' && purchaseItemId !== currentPurchaseItemId) {
    throw badRequest('هالشروة ملغاة', { purchase_item_id: 'عملية الشراء ملغاة' }, 'VALIDATION_ERROR');
  }
  if (line.category_id !== categoryId) {
    throw badRequest('الشروة من فئة تانية، اختار شروة من نفس فئة المنتج', { purchase_item_id: 'من فئة تانية' }, 'BATCH_CATEGORY_MISMATCH');
  }
  if (batchQuantity !== null && batchQuantity !== undefined) {
    const { rows: used } = await q(
      `SELECT COALESCE(SUM(batch_quantity), 0) AS n FROM products
       WHERE purchase_item_id = $1 AND ($2::uuid IS NULL OR id <> $2::uuid)`,
      [purchaseItemId, productId],
    );
    const remaining = Number(line.quantity) - Number(used[0].n);
    if (batchQuantity > remaining) {
      throw conflict(`الكمية أكبر من المتبقي بالشروة (المتبقي ${Math.max(0, remaining)} قطعة)`, 'BATCH_QUANTITY_EXCEEDED', {
        batch_quantity: `المتبقي ${Math.max(0, remaining)}`,
        remaining: Math.max(0, remaining),
      });
    }
  }
  return { ...line, unit_cost: Number(line.unit_cost), quantity: Number(line.quantity) };
}
