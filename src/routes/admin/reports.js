import { Router } from 'express';
import { db } from '../../db/index.js';
import { config } from '../../config.js';
import { parse, z } from '../../lib/validate.js';
import { dateStr, rangeToInstants, resolveRange, previousRange, localDateSql, storeToday } from '../../lib/dates.js';
import { getSettings, toUsd } from '../../services/settings.js';

const router = Router();
const r2 = (n) => Math.round(Number(n) * 100) / 100;
const pct = (part, whole) => (Number(whole) ? Math.round((Number(part) / Number(whole)) * 1000) / 10 : 0);
const change = (now, before) => (Number(before) ? Math.round(((Number(now) - Number(before)) / Math.abs(Number(before))) * 1000) / 10 : null);

async function totalsFor(range) {
  const { start, end } = rangeToInstants(range.from, range.to);
  const [s, p] = await Promise.all([
    db.one(
      `SELECT COUNT(*) AS count,
              COALESCE(SUM(total_revenue), 0) AS revenue, COALESCE(SUM(total_cost), 0) AS cost, COALESCE(SUM(profit), 0) AS profit,
              COALESCE(SUM(discount_amount), 0) AS discounts,
              COALESCE((SELECT SUM(si.quantity) FROM sale_items si JOIN sales s2 ON s2.id = si.sale_id
                        WHERE s2.status = 'completed' AND s2.sold_at >= $1 AND s2.sold_at < $2), 0) AS items
       FROM sales WHERE status = 'completed' AND sold_at >= $1 AND sold_at < $2`,
      [start, end],
    ),
    db.one(
      `SELECT COUNT(*) AS count, COALESCE(SUM(total_cost), 0) AS total,
              COALESCE((SELECT SUM(pi.quantity) FROM purchase_items pi JOIN purchases p2 ON p2.id = pi.purchase_id
                        WHERE p2.status = 'completed' AND p2.purchased_at >= $1 AND p2.purchased_at < $2), 0) AS items
       FROM purchases WHERE status = 'completed' AND purchased_at >= $1 AND purchased_at < $2`,
      [start, end],
    ),
  ]);
  return {
    sales: {
      count: Number(s.count),
      items_sold: Number(s.items),
      revenue: r2(s.revenue),
      cost_of_goods: r2(s.cost),
      profit: r2(s.profit),
      discounts: r2(s.discounts),
      margin_percent: pct(s.profit, s.revenue),
      average_sale: Number(s.count) ? r2(Number(s.revenue) / Number(s.count)) : 0,
    },
    purchases: { count: Number(p.count), items: Number(p.items), total: r2(p.total) },
    net_cash: r2(Number(s.revenue) - Number(p.total)),
  };
}

const rangeQuery = z.object({
  from: dateStr.optional(),
  to: dateStr.optional(),
  group_by: z.enum(['day', 'month']).optional(),
});

// GET /admin/reports/summary?from=YYYY-MM-DD&to=YYYY-MM-DD (default: this month)
// Sales (المبيعات), purchases (الشراء), profit (الربح) + comparison with the previous period of the same length.
router.get('/summary', async (req, res) => {
  const q = parse(rangeQuery, req.query);
  const range = resolveRange(q);
  const prev = previousRange(range);
  const { start, end } = rangeToInstants(range.from, range.to);
  const days = Math.round((new Date(range.to) - new Date(range.from)) / 86400_000) + 1;
  const groupBy = q.group_by || (days > 62 ? 'month' : 'day');
  const bucket = (col) => (groupBy === 'month' ? `to_char(${localDateSql(col)}, 'YYYY-MM')` : `to_char(${localDateSql(col)}, 'YYYY-MM-DD')`);

  const [current, previous, salesSeries, purchaseSeries, byChannel, topProducts, byCategory, purchasesByCategory] = await Promise.all([
    totalsFor(range),
    totalsFor(prev),
    db.many(
      `SELECT ${bucket('sold_at')} AS period, COUNT(*) AS sales, SUM(total_revenue) AS revenue, SUM(total_cost) AS cost, SUM(profit) AS profit
       FROM sales WHERE status = 'completed' AND sold_at >= $1 AND sold_at < $2 GROUP BY 1 ORDER BY 1`,
      [start, end],
    ),
    db.many(
      `SELECT ${bucket('purchased_at')} AS period, SUM(total_cost) AS purchases
       FROM purchases WHERE status = 'completed' AND purchased_at >= $1 AND purchased_at < $2 GROUP BY 1 ORDER BY 1`,
      [start, end],
    ),
    db.many(
      `SELECT channel, COUNT(*) AS sales, SUM(total_revenue) AS revenue, SUM(profit) AS profit
       FROM sales WHERE status = 'completed' AND sold_at >= $1 AND sold_at < $2 GROUP BY channel ORDER BY revenue DESC`,
      [start, end],
    ),
    db.many(
      `SELECT si.product_id, MAX(si.product_name) AS name, MAX(p.real_image_url) AS image,
              SUM(si.quantity) AS quantity, SUM(si.unit_price * si.quantity) AS revenue,
              SUM((si.unit_price - si.unit_cost) * si.quantity) AS profit
       FROM sale_items si JOIN sales s ON s.id = si.sale_id LEFT JOIN products p ON p.id = si.product_id
       WHERE s.status = 'completed' AND s.sold_at >= $1 AND s.sold_at < $2
       GROUP BY si.product_id ORDER BY quantity DESC, revenue DESC LIMIT 10`,
      [start, end],
    ),
    db.many(
      `SELECT c.id, c.name_ar AS name, SUM(si.quantity) AS quantity, SUM(si.unit_price * si.quantity) AS revenue,
              SUM((si.unit_price - si.unit_cost) * si.quantity) AS profit
       FROM sale_items si JOIN sales s ON s.id = si.sale_id
       JOIN products p ON p.id = si.product_id JOIN categories c ON c.id = p.category_id
       WHERE s.status = 'completed' AND s.sold_at >= $1 AND s.sold_at < $2
       GROUP BY c.id, c.name_ar ORDER BY revenue DESC`,
      [start, end],
    ),
    db.many(
      `SELECT pi.category_id, COALESCE(c.name_ar, pi.category_name, 'بدون فئة') AS name,
              SUM(pi.quantity) AS units, SUM(pi.quantity * pi.unit_cost) AS total
       FROM purchase_items pi JOIN purchases pu ON pu.id = pi.purchase_id
       LEFT JOIN categories c ON c.id = pi.category_id
       WHERE pu.status = 'completed' AND pu.purchased_at >= $1 AND pu.purchased_at < $2
       GROUP BY pi.category_id, 2 ORDER BY total DESC`,
      [start, end],
    ),
  ]);

  // Merge sales + purchases into one continuous series (empty periods filled with zeros, handy for charts).
  const periods = [];
  if (groupBy === 'day') {
    for (let d = new Date(range.from); d <= new Date(range.to); d = new Date(d.getTime() + 86400_000)) periods.push(d.toISOString().slice(0, 10));
  } else {
    const [fy, fm] = range.from.split('-').map(Number);
    const [ty, tm] = range.to.split('-').map(Number);
    for (let y = fy, m = fm; y < ty || (y === ty && m <= tm); m === 12 ? ((m = 1), y++) : m++) periods.push(`${y}-${String(m).padStart(2, '0')}`);
  }
  const sMap = new Map(salesSeries.map((r) => [r.period, r]));
  const pMap = new Map(purchaseSeries.map((r) => [r.period, r]));
  const series = periods.map((period) => {
    const s = sMap.get(period);
    return {
      period,
      sales: Number(s?.sales || 0),
      revenue: r2(s?.revenue || 0),
      cost_of_goods: r2(s?.cost || 0),
      profit: r2(s?.profit || 0),
      purchases: r2(pMap.get(period)?.purchases || 0),
    };
  });

  const { usd_rate } = await getSettings();
  res.json({
    period: { ...range, days, group_by: groupBy },
    currency: 'SYP',
    usd_rate,
    ...current,
    usd: usd_rate
      ? { revenue: toUsd(current.sales.revenue, usd_rate), profit: toUsd(current.sales.profit, usd_rate), purchases: toUsd(current.purchases.total, usd_rate) }
      : null,
    previous_period: {
      ...prev,
      revenue: previous.sales.revenue,
      profit: previous.sales.profit,
      purchases: previous.purchases.total,
      change_percent: {
        revenue: change(current.sales.revenue, previous.sales.revenue),
        profit: change(current.sales.profit, previous.sales.profit),
        purchases: change(current.purchases.total, previous.purchases.total),
        sales_count: change(current.sales.count, previous.sales.count),
      },
    },
    series,
    by_channel: byChannel.map((c) => ({ channel: c.channel, sales: Number(c.sales), revenue: r2(c.revenue), profit: r2(c.profit) })),
    top_products: topProducts.map((t) => ({ product_id: t.product_id, name: t.name, image: t.image, quantity: Number(t.quantity), revenue: r2(t.revenue), profit: r2(t.profit) })),
    by_category: byCategory.map((c) => ({ category_id: c.id, name: c.name, quantity: Number(c.quantity), revenue: r2(c.revenue), profit: r2(c.profit) })),
    purchases_by_category: purchasesByCategory.map((c) => ({
      category_id: c.category_id,
      name: c.name,
      units: Number(c.units),
      total: r2(c.total),
      average_unit_cost: Number(c.units) ? r2(Number(c.total) / Number(c.units)) : 0,
    })),
  });
});

// GET /admin/reports/inventory — stock value and what needs restocking
router.get('/inventory', async (req, res) => {
  const [totals, byCategory, lowStock, outOfStock] = await Promise.all([
    db.one(
      `SELECT COALESCE(SUM(ps.stock), 0) AS units,
              COALESCE(SUM(ps.stock * p.cost_price), 0) AS value_cost,
              COALESCE(SUM(ps.stock * p.price), 0) AS value_price,
              (SELECT COUNT(*) FROM products) AS products
       FROM product_sizes ps JOIN products p ON p.id = ps.product_id`,
    ),
    db.many(
      `SELECT c.id, c.name_ar AS name, COALESCE(SUM(ps.stock), 0) AS units, COALESCE(SUM(ps.stock * p.cost_price), 0) AS value_cost
       FROM categories c LEFT JOIN products p ON p.category_id = c.id LEFT JOIN product_sizes ps ON ps.product_id = p.id
       GROUP BY c.id, c.name_ar ORDER BY units DESC`,
    ),
    db.many(
      `SELECT p.id AS product_id, p.name_ar AS name, p.real_image_url AS image, ps.size, ps.stock
       FROM product_sizes ps JOIN products p ON p.id = ps.product_id
       WHERE ps.stock <= $1 AND p.status = 'active' ORDER BY ps.stock ASC, p.name_ar LIMIT 100`,
      [config.lowStockThreshold],
    ),
    db.one(
      `SELECT COUNT(*) AS n FROM products p
       WHERE NOT EXISTS (SELECT 1 FROM product_sizes ps WHERE ps.product_id = p.id AND ps.stock > 0)`,
    ),
  ]);
  res.json({
    total_units: Number(totals.units),
    products: Number(totals.products),
    out_of_stock_products: Number(outOfStock.n),
    stock_value_at_cost: r2(totals.value_cost),
    stock_value_at_price: r2(totals.value_price),
    potential_profit: r2(Number(totals.value_price) - Number(totals.value_cost)),
    low_stock_threshold: config.lowStockThreshold,
    low_stock: lowStock.map((l) => ({ ...l, stock: Number(l.stock) })),
    by_category: byCategory.map((c) => ({ category_id: c.id, name: c.name, units: Number(c.units), value_cost: r2(c.value_cost) })),
  });
});

// GET /admin/dashboard — numbers for the home page of the dashboard
router.get('/dashboard', async (req, res) => {
  const today = storeToday();
  const monthStart = `${today.slice(0, 8)}01`;
  const [todayTotals, monthTotals, counts, recentOrders, recentSales, lowStock] = await Promise.all([
    totalsFor({ from: today, to: today }),
    totalsFor({ from: monthStart, to: today }),
    db.one(
      `SELECT (SELECT COUNT(*) FROM order_requests WHERE status = 'new') AS new_orders,
              (SELECT COUNT(*) FROM products WHERE status = 'active') AS active_products,
              (SELECT COUNT(*) FROM products WHERE status = 'draft') AS draft_products,
              (SELECT COUNT(*) FROM users WHERE role = 'customer') AS customers,
              (SELECT COUNT(*) FROM reviews WHERE status = 'pending') AS pending_reviews,
              (SELECT COUNT(*) FROM product_sizes ps JOIN products p ON p.id = ps.product_id WHERE p.status = 'active' AND ps.stock <= $1) AS low_stock_sizes`,
      [config.lowStockThreshold],
    ),
    db.many("SELECT id, number, customer_name, phone, subtotal, status, created_at FROM order_requests ORDER BY created_at DESC LIMIT 5"),
    db.many("SELECT id, number, customer_name, channel, total_revenue, profit, sold_at FROM sales WHERE status = 'completed' ORDER BY sold_at DESC LIMIT 5"),
    db.many(
      `SELECT p.id AS product_id, p.name_ar AS name, ps.size, ps.stock FROM product_sizes ps JOIN products p ON p.id = ps.product_id
       WHERE p.status = 'active' AND ps.stock <= $1 ORDER BY ps.stock LIMIT 5`,
      [config.lowStockThreshold],
    ),
  ]);
  res.json({
    today: { date: today, ...todayTotals },
    this_month: { from: monthStart, to: today, ...monthTotals },
    counts: Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, Number(v)])),
    recent_order_requests: recentOrders.map((o) => ({ ...o, subtotal: Number(o.subtotal) })),
    recent_sales: recentSales.map((s) => ({ ...s, total_revenue: Number(s.total_revenue), profit: Number(s.profit) })),
    low_stock: lowStock.map((l) => ({ ...l, stock: Number(l.stock) })),
  });
});

export default router;
