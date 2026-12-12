import { db } from '../db/index.js';

const r2 = (n) => Math.round(Number(n) * 100) / 100;

/**
 * Batch report (تقرير الشروات): for every purchase batch (a category line of a purchase),
 * how much it cost, what sold from the products linked to it, how much of the capital came back,
 * how many more pieces must sell to recover it, and the profit.
 *
 * Money from sales counts what the customer actually paid (the sale discount shared over its lines)
 * minus refunds of returns (each return's refund shared over its pieces by price).
 * The link between a sale and a batch is the product's current batch.
 */
export async function batchReport({ categoryId = null, search = null } = {}) {
  const params = [categoryId, search ? `%${search}%` : null];
  const [batches, sold, returned, stock, damaged, products] = await Promise.all([
    db.many(
      `SELECT pi.id, pi.purchase_id, pi.category_id, COALESCE(c.name_ar, pi.category_name, 'بدون فئة') AS category_name,
              pi.quantity, pi.unit_cost, pu.number AS purchase_number, pu.purchased_at, pu.supplier
       FROM purchase_items pi JOIN purchases pu ON pu.id = pi.purchase_id LEFT JOIN categories c ON c.id = pi.category_id
       WHERE pu.status = 'completed' AND pi.category_id IS NOT NULL
         AND ($1::uuid IS NULL OR pi.category_id = $1::uuid)
         AND ($2::text IS NULL OR pu.supplier ILIKE $2 OR pu.number::text = trim(both '%' from $2) OR c.name_ar ILIKE $2
              OR EXISTS (SELECT 1 FROM products p WHERE p.purchase_item_id = pi.id AND p.name_ar ILIKE $2))
       ORDER BY pu.purchased_at DESC, pu.number DESC`,
      params,
    ),
    // Sold pieces and the money actually paid for them
    db.many(
      `SELECT p.purchase_item_id AS bid, SUM(si.quantity) AS units,
              SUM(si.unit_price * si.quantity *
                  CASE WHEN s.total_revenue + s.discount_amount > 0 THEN s.total_revenue / (s.total_revenue + s.discount_amount) ELSE 0 END) AS paid,
              SUM(si.unit_cost * si.quantity) AS cost
       FROM sale_items si JOIN sales s ON s.id = si.sale_id AND s.status = 'completed'
       JOIN products p ON p.id = si.product_id
       WHERE p.purchase_item_id IS NOT NULL GROUP BY 1`,
    ),
    // Returned pieces and their share of the refunds
    db.many(
      `SELECT p.purchase_item_id AS bid, SUM(x.quantity) AS units, SUM(x.quantity * x.unit_cost) AS cost,
              SUM(x.quantity) FILTER (WHERE x.condition = 'restock') AS restocked,
              SUM(x.quantity) FILTER (WHERE x.condition = 'damaged') AS damaged,
              SUM(x.refund_share) AS refunds
       FROM (
         SELECT ri.*, CASE WHEN SUM(ri.unit_price * ri.quantity) OVER (PARTITION BY ri.return_id) > 0
                           THEN r.refund_amount * ri.unit_price * ri.quantity / SUM(ri.unit_price * ri.quantity) OVER (PARTITION BY ri.return_id)
                           ELSE 0 END AS refund_share
         FROM sale_return_items ri JOIN sale_returns r ON r.id = ri.return_id AND r.status = 'completed'
       ) x JOIN products p ON p.id = x.product_id
       WHERE p.purchase_item_id IS NOT NULL GROUP BY 1`,
    ),
    // What is still in stock, and what it would bring at today's prices
    db.many(
      `SELECT p.purchase_item_id AS bid, COALESCE(SUM(ps.stock), 0) AS units, COALESCE(SUM(ps.stock * p.price), 0) AS value
       FROM products p LEFT JOIN product_sizes ps ON ps.product_id = p.id
       WHERE p.purchase_item_id IS NOT NULL GROUP BY 1`,
    ),
    // Damaged pieces not repaired (set aside or thrown away)
    db.many(
      `SELECT p.purchase_item_id AS bid, SUM(d.quantity) AS units, SUM(d.quantity * d.unit_cost) AS cost
       FROM damaged_items d JOIN products p ON p.id = d.product_id
       WHERE d.status <> 'repaired' AND p.purchase_item_id IS NOT NULL GROUP BY 1`,
    ),
    db.many(
      `SELECT p.id, p.purchase_item_id AS bid, p.name_ar, p.color_name, p.color_hex, p.price, p.status, p.batch_quantity,
              COALESCE((SELECT SUM(stock) FROM product_sizes ps WHERE ps.product_id = p.id), 0) AS stock,
              COALESCE((SELECT SUM(si.quantity) FROM sale_items si JOIN sales s ON s.id = si.sale_id AND s.status = 'completed' WHERE si.product_id = p.id), 0)
              - COALESCE((SELECT SUM(ri.quantity) FROM sale_return_items ri JOIN sale_returns r ON r.id = ri.return_id AND r.status = 'completed' WHERE ri.product_id = p.id), 0) AS sold
       FROM products p WHERE p.purchase_item_id IS NOT NULL ORDER BY p.created_at`,
    ),
  ]);
  const by = (rows) => new Map(rows.map((r) => [r.bid, r]));
  const soldBy = by(sold);
  const retBy = by(returned);
  const stockBy = by(stock);
  const dmgBy = by(damaged);

  const data = batches.map((b) => {
    const s = soldBy.get(b.id) || {};
    const r = retBy.get(b.id) || {};
    const st = stockBy.get(b.id) || {};
    const d = dmgBy.get(b.id) || {};
    const items = products.filter((p) => p.bid === b.id);

    const capital = Number(b.quantity) * Number(b.unit_cost);
    const soldUnits = Number(s.units || 0) - Number(r.units || 0); // net of returns
    const recovered = Number(s.paid || 0) - Number(r.refunds || 0); // money in hand from this batch
    const costOfSold = Number(s.cost || 0) - Number(r.cost || 0);
    const stockUnits = Number(st.units || 0);
    const stockValue = Number(st.value || 0);
    const avgRealized = soldUnits > 0 ? recovered / soldUnits : 0;
    // Price the next pieces should sell for: today's price of what's in stock, else what we got so far
    const expectedPrice = stockUnits > 0 ? stockValue / stockUnits : avgRealized || (items.length ? items.reduce((n, p) => n + Number(p.price), 0) / items.length : 0);
    const toRecover = Math.max(0, capital - recovered);
    const reached = recovered >= capital && capital > 0;
    const allocated = items.reduce((n, p) => n + Number(p.batch_quantity || 0), 0);

    return {
      purchase_item_id: b.id,
      purchase_id: b.purchase_id,
      purchase_number: b.purchase_number,
      purchased_at: b.purchased_at,
      supplier: b.supplier,
      category_id: b.category_id,
      category_name: b.category_name,
      quantity: Number(b.quantity),
      unit_cost: Number(b.unit_cost),
      capital: r2(capital), // رأس مال الشروة
      sold_units: soldUnits,
      returned_units: Number(r.units || 0),
      revenue: r2(recovered), // what came back from sales so far
      cost_of_sold: r2(costOfSold),
      gross_profit: r2(recovered - costOfSold), // profit on the pieces sold
      average_price: r2(avgRealized),
      recovered_percent: capital > 0 ? Math.round((recovered / capital) * 1000) / 10 : 0,
      break_even_reached: reached,
      to_recover: r2(toRecover),
      expected_price: r2(expectedPrice),
      // Pieces still to sell to get the capital back (at the expected price)
      pieces_to_break_even: reached ? 0 : expectedPrice > 0 ? Math.ceil(toRecover / expectedPrice) : null,
      // After the capital came back: money over the capital, and roughly how many pieces of pure profit that is
      profit_after_capital: r2(Math.max(0, recovered - capital)),
      profit_pieces: reached && avgRealized > 0 ? Math.floor((recovered - capital) / avgRealized) : 0,
      cash_position: r2(recovered - capital), // negative until the capital is back
      stock_units: stockUnits,
      stock_value: r2(stockValue),
      unlinked_units: Math.max(0, Number(b.quantity) - allocated), // bought but not linked to a product yet
      damaged_units: Number(d.units || 0),
      damaged_cost: r2(d.cost || 0),
      // If what's left sells: stock at today's prices, pieces not linked to a product yet at the expected price
      projected_profit: r2(recovered + stockValue + Math.max(0, Number(b.quantity) - allocated) * expectedPrice - capital),
      products: items.map((p) => ({
        id: p.id,
        name: p.name_ar,
        color_name: p.color_name,
        color_hex: p.color_hex,
        status: p.status,
        price: Number(p.price),
        stock: Number(p.stock),
        sold: Number(p.sold),
      })),
    };
  });

  const sum = (k) => r2(data.reduce((n, b) => n + Number(b[k] || 0), 0));
  return {
    data,
    totals: {
      batches: data.length,
      recovered_batches: data.filter((b) => b.break_even_reached).length,
      capital: sum('capital'),
      revenue: sum('revenue'),
      to_recover: sum('to_recover'),
      gross_profit: sum('gross_profit'),
      profit_after_capital: sum('profit_after_capital'),
      sold_units: sum('sold_units'),
      stock_units: sum('stock_units'),
      projected_profit: sum('projected_profit'),
    },
  };
}
