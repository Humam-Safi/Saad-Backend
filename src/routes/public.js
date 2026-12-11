import { Router } from 'express';
import { db } from '../db/index.js';
import { SIZES } from '../config.js';
import { parse, z, bool } from '../lib/validate.js';
import { pageQuery, pageMeta, sqlParams } from '../lib/pagination.js';
import { notFound } from '../lib/errors.js';
import { publicCache } from '../lib/cache.js';
import { getSettings } from '../services/settings.js';
import { PRODUCT_SELECT, attachColors, findProduct, loadSizes, pickLang, toPublicProduct } from '../services/products.js';

const router = Router();
// Cache only these public GET routes (never mount the cache with router.use: this router sits at '/').
const cached = publicCache();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// GET /settings — store info, exchange rate and the list of sizes
router.get('/settings', cached, async (req, res) => {
  const s = await getSettings();
  res.json({ ...s, sizes: SIZES, currency: 'SYP' });
});

// GET /categories — visible categories with the number of visible products
router.get('/categories', cached, async (req, res) => {
  const lang = pickLang(req);
  const rows = await db.many(
    `SELECT c.id, c.slug, c.name_ar, c.name_en, c.image_url, c.sort_order,
            COUNT(p.id) FILTER (WHERE p.status = 'active') AS products_count
     FROM categories c
     LEFT JOIN products p ON p.category_id = c.id
     WHERE c.is_active = true
     GROUP BY c.id
     ORDER BY c.sort_order, c.name_ar`,
  );
  res.json({
    data: rows.map((c) => ({
      id: c.id,
      slug: c.slug,
      name: lang === 'en' ? c.name_en || c.name_ar : c.name_ar,
      image: c.image_url,
      products_count: Number(c.products_count),
    })),
  });
});

const listSchema = z.object({
  ...pageQuery,
  limit: z.coerce.number().int().min(1).max(60).default(12),
  search: z.string().trim().max(100).optional(),
  category: z.string().trim().max(100).optional(),
  sizes: z
    .string()
    .optional()
    .transform((v) => (v ? v.split(',').map((s) => s.trim().toUpperCase()).filter((s) => SIZES.includes(s)) : [])),
  min_price: z.coerce.number().min(0).optional(),
  max_price: z.coerce.number().min(0).optional(),
  in_stock: bool.optional(),
  on_sale: bool.optional(),
  featured: bool.optional(),
  sort: z.enum(['newest', 'oldest', 'price_asc', 'price_desc', 'discount', 'best_selling', 'name']).default('newest'),
  lang: z.string().optional(),
});

/** Shared WHERE clause for the catalog (used by the list and by /filters). */
function catalogWhere(q, push) {
  const where = ["p.status = 'active'", 'c.is_active = true'];
  if (q.category) where.push(UUID_RE.test(q.category) ? `c.id = ${push(q.category)}` : `c.slug = ${push(q.category)}`);
  if (q.search) {
    const term = push(`%${q.search.replace(/[%_\\]/g, (m) => '\\' + m)}%`);
    where.push(`(p.name_ar ILIKE ${term} OR p.name_en ILIKE ${term} OR p.description_ar ILIKE ${term} OR p.description_en ILIKE ${term} OR c.name_ar ILIKE ${term} OR c.name_en ILIKE ${term})`);
  }
  if (q.sizes?.length) {
    where.push(`EXISTS (SELECT 1 FROM product_sizes s WHERE s.product_id = p.id AND s.stock > 0 AND s.size = ANY(${push(q.sizes)}::text[]))`);
  }
  if (q.min_price !== undefined) where.push(`p.price >= ${push(q.min_price)}`);
  if (q.max_price !== undefined) where.push(`p.price <= ${push(q.max_price)}`);
  if (q.in_stock === true) where.push('EXISTS (SELECT 1 FROM product_sizes s WHERE s.product_id = p.id AND s.stock > 0)');
  if (q.on_sale === true) where.push('p.discount_percent > 0');
  if (q.featured === true) where.push('p.is_featured = true');
  return where.join(' AND ');
}

const STOCK_FIRST = '(EXISTS (SELECT 1 FROM product_sizes s WHERE s.product_id = p.id AND s.stock > 0)) DESC';
const SORTS = {
  newest: `${STOCK_FIRST}, p.created_at DESC`,
  oldest: `${STOCK_FIRST}, p.created_at ASC`,
  price_asc: `${STOCK_FIRST}, p.price ASC, p.created_at DESC`,
  price_desc: `${STOCK_FIRST}, p.price DESC, p.created_at DESC`,
  discount: `${STOCK_FIRST}, p.discount_percent DESC, p.created_at DESC`,
  name: `${STOCK_FIRST}, p.name_ar ASC`,
  best_selling: `${STOCK_FIRST}, (SELECT COALESCE(SUM(si.quantity), 0) FROM sale_items si JOIN sales sa ON sa.id = si.sale_id
                 WHERE si.product_id = p.id AND sa.status = 'completed') DESC, p.created_at DESC`,
};

// GET /products — catalog with filters, search, sorting and pagination
router.get('/products', cached, async (req, res) => {
  const q = parse(listSchema, req.query);
  const lang = pickLang(req);
  const { values, push } = sqlParams();
  const where = catalogWhere(q, push);

  const countRow = await db.one(
    `SELECT COUNT(*) AS total FROM products p JOIN categories c ON c.id = p.category_id WHERE ${where}`,
    values,
  );
  const total = Number(countRow.total);
  const limitP = push(q.limit);
  const offsetP = push((q.page - 1) * q.limit);
  const rows = await db.many(`${PRODUCT_SELECT} WHERE ${where} ORDER BY ${SORTS[q.sort]} LIMIT ${limitP} OFFSET ${offsetP}`, values);

  const sizes = await loadSizes(rows.map((r) => r.id));
  const { usd_rate } = await getSettings();
  const data = await attachColors(rows.map((r) => toPublicProduct(r, sizes.get(r.id), { lang, usdRate: usd_rate })), rows, { lang });
  res.json({
    data,
    meta: pageMeta(q.page, q.limit, total),
  });
});

// GET /products/filters — what the filter panel can offer for the current category/search
router.get('/products/filters', cached, async (req, res) => {
  const q = parse(listSchema.pick({ category: true, search: true }), req.query);
  const { values, push } = sqlParams();
  const where = catalogWhere(q, push);
  const [price, sizes] = await Promise.all([
    db.one(
      `SELECT MIN(p.price) AS min, MAX(p.price) AS max, COUNT(*) FILTER (WHERE p.discount_percent > 0) AS on_sale
       FROM products p JOIN categories c ON c.id = p.category_id WHERE ${where}`,
      values,
    ),
    db.many(
      `SELECT s.size, COUNT(DISTINCT p.id) AS products
       FROM products p JOIN categories c ON c.id = p.category_id
       JOIN product_sizes s ON s.product_id = p.id AND s.stock > 0
       WHERE ${where} GROUP BY s.size`,
      values,
    ),
  ]);
  const counts = Object.fromEntries(sizes.map((s) => [s.size, Number(s.products)]));
  res.json({
    price: { min: price.min === null ? 0 : Number(price.min), max: price.max === null ? 0 : Number(price.max) },
    sizes: SIZES.map((size) => ({ size, products: counts[size] || 0 })),
    on_sale_count: Number(price.on_sale),
    sort_options: Object.keys(SORTS),
  });
});

// GET /products/:idOrSlug — product page, with related products from the same category
router.get('/products/:idOrSlug', cached, async (req, res) => {
  const lang = pickLang(req);
  const row = await findProduct(req.params.idOrSlug, { publicOnly: true });
  if (!row) throw notFound('المنتج غير موجود');

  // Related: same category, minus the other colors of this model (they are shown as color choices).
  const related = await db.many(
    `${PRODUCT_SELECT}
     WHERE p.status = 'active' AND c.is_active = true AND p.category_id = $1 AND p.id <> $2
       AND ($3::uuid IS NULL OR p.purchase_item_id IS DISTINCT FROM $3::uuid)
     ORDER BY ${STOCK_FIRST}, p.created_at DESC LIMIT 8`,
    [row.category_id, row.id, row.purchase_item_id ?? null],
  );
  const sizes = await loadSizes([row.id, ...related.map((r) => r.id)]);
  const { usd_rate } = await getSettings();
  const opts = { lang, usdRate: usd_rate };
  const [data] = await attachColors([toPublicProduct(row, sizes.get(row.id), opts)], [row], { lang });
  const relatedData = await attachColors(related.map((r) => toPublicProduct(r, sizes.get(r.id), opts)), related, { lang });
  res.json({ data, related: relatedData });
});

export default router;
