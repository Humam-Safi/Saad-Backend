import { db } from '../db/index.js';
import { config, SIZES } from '../config.js';
import { imageVariants } from '../lib/images.js';
import { toUsd } from './settings.js';

export const sizeOrder = (size) => SIZES.indexOf(size);

export const pickLang = (req) => {
  const q = String(req.query.lang || '').toLowerCase();
  if (q === 'en' || q === 'ar') return q;
  return String(req.headers['accept-language'] || '').toLowerCase().startsWith('en') ? 'en' : 'ar';
};

const localized = (row, field, lang) => (lang === 'en' ? row[`${field}_en`] || row[`${field}_ar`] : row[`${field}_ar`]);

/** Loads sizes for a list of product ids: Map<productId, [{size, stock}]> sorted S → XXXL. */
export async function loadSizes(productIds) {
  const map = new Map(productIds.map((id) => [id, []]));
  if (!productIds.length) return map;
  const rows = await db.many('SELECT product_id, size, stock FROM product_sizes WHERE product_id = ANY($1::uuid[])', [productIds]);
  for (const r of rows) map.get(r.product_id)?.push({ size: r.size, stock: Number(r.stock) });
  for (const list of map.values()) list.sort((a, b) => sizeOrder(a.size) - sizeOrder(b.size));
  return map;
}

/** Customer-facing product. Never contains cost price or exact stock. */
export function toPublicProduct(row, sizes, { lang, usdRate }) {
  const totalStock = sizes.reduce((s, x) => s + x.stock, 0);
  return {
    id: row.id,
    slug: row.slug,
    name: localized(row, 'name', lang),
    description: localized(row, 'description', lang),
    category: row.category_id
      ? { id: row.category_id, slug: row.category_slug, name: lang === 'en' ? row.category_name_en || row.category_name_ar : row.category_name_ar }
      : null,
    price: Number(row.price),
    old_price: row.old_price === null ? null : Number(row.old_price),
    discount_percent: Number(row.discount_percent),
    price_usd: toUsd(row.price, usdRate),
    old_price_usd: toUsd(row.old_price, usdRate),
    currency: 'SYP',
    images: {
      real: imageVariants(row.real_image_url),
      ai: imageVariants(row.ai_image_url),
    },
    sizes: sizes.map((s) => ({
      size: s.size,
      in_stock: s.stock > 0,
      low_stock: s.stock > 0 && s.stock <= config.lowStockThreshold,
    })),
    in_stock: totalStock > 0,
    is_featured: row.is_featured,
    color: row.color_name || row.color_hex ? { name: row.color_name, hex: row.color_hex } : null,
    // Other colors of the same model (products from the same purchase batch). Filled by attachColors().
    colors: [],
    created_at: row.created_at,
  };
}

/**
 * Adds `colors` to public products: every visible product from the same purchase batch (شروة),
 * the product itself included, oldest first. Empty when the model has a single color.
 */
export async function attachColors(products, rows, { lang, currentId } = {}) {
  const batchOf = new Map(rows.map((r) => [r.id, r.purchase_item_id]));
  const batchIds = [...new Set(rows.map((r) => r.purchase_item_id).filter(Boolean))];
  if (!batchIds.length) return products;
  const siblings = await db.many(
    `SELECT p.id, p.slug, p.purchase_item_id, p.name_ar, p.name_en, p.color_name, p.color_hex, p.real_image_url, p.ai_image_url,
            EXISTS (SELECT 1 FROM product_sizes s WHERE s.product_id = p.id AND s.stock > 0) AS in_stock
     FROM products p JOIN categories c ON c.id = p.category_id
     WHERE p.purchase_item_id = ANY($1::uuid[]) AND p.status = 'active' AND c.is_active = true
     ORDER BY p.created_at, p.id`,
    [batchIds],
  );
  const groups = new Map();
  for (const sib of siblings) {
    if (!groups.has(sib.purchase_item_id)) groups.set(sib.purchase_item_id, []);
    groups.get(sib.purchase_item_id).push(sib);
  }
  for (const product of products) {
    const group = groups.get(batchOf.get(product.id)) || [];
    if (group.length < 2) continue;
    product.colors = group.map((sib) => ({
      id: sib.id,
      slug: sib.slug,
      name: localized(sib, 'name', lang),
      color_name: sib.color_name,
      color_hex: sib.color_hex,
      image: imageVariants(sib.real_image_url || sib.ai_image_url)?.thumb ?? null,
      in_stock: sib.in_stock,
      is_current: sib.id === (currentId ?? product.id),
    }));
  }
  return products;
}

/** Admin product: everything, including cost, stock and margin. */
export function toAdminProduct(row, sizes, { usdRate } = {}) {
  const price = Number(row.price);
  const cost = Number(row.cost_price);
  const totalStock = sizes.reduce((s, x) => s + x.stock, 0);
  return {
    id: row.id,
    slug: row.slug,
    category: row.category_id ? { id: row.category_id, name_ar: row.category_name_ar, name_en: row.category_name_en, slug: row.category_slug } : null,
    category_id: row.category_id,
    name_ar: row.name_ar,
    name_en: row.name_en,
    description_ar: row.description_ar,
    description_en: row.description_en,
    cost_price: cost,
    price,
    old_price: row.old_price === null ? null : Number(row.old_price),
    discount_percent: Number(row.discount_percent),
    price_usd: toUsd(price, usdRate),
    profit_per_unit: Math.round((price - cost) * 100) / 100,
    margin_percent: price > 0 ? Math.round(((price - cost) / price) * 1000) / 10 : 0,
    images: {
      real: imageVariants(row.real_image_url),
      ai: imageVariants(row.ai_image_url),
    },
    sizes,
    total_stock: totalStock,
    color_name: row.color_name ?? null,
    color_hex: row.color_hex ?? null,
    purchase_item_id: row.purchase_item_id ?? null,
    batch_quantity: row.batch_quantity ?? null,
    batch: row.purchase_item_id
      ? {
          purchase_item_id: row.purchase_item_id,
          purchase_id: row.batch_purchase_id,
          purchase_number: row.batch_purchase_number,
          purchased_at: row.batch_purchased_at,
          supplier: row.batch_supplier,
          status: row.batch_status,
          quantity: Number(row.batch_total),
          unit_cost: Number(row.batch_unit_cost),
        }
      : null,
    stock_value_cost: Math.round(totalStock * cost * 100) / 100,
    status: row.status,
    is_featured: row.is_featured,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export const PRODUCT_SELECT = `
  SELECT p.*, c.slug AS category_slug, c.name_ar AS category_name_ar, c.name_en AS category_name_en,
         bi.quantity AS batch_total, bi.unit_cost AS batch_unit_cost,
         bp.id AS batch_purchase_id, bp.number AS batch_purchase_number, bp.purchased_at AS batch_purchased_at,
         bp.supplier AS batch_supplier, bp.status AS batch_status
  FROM products p
  LEFT JOIN categories c ON c.id = p.category_id
  LEFT JOIN purchase_items bi ON bi.id = p.purchase_item_id
  LEFT JOIN purchases bp ON bp.id = bi.purchase_id`;

export async function findProduct(idOrSlug, { publicOnly = false } = {}) {
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSlug);
  const where = isUuid ? 'p.id = $1' : 'p.slug = $1';
  const extra = publicOnly ? " AND p.status = 'active' AND c.is_active = true" : '';
  return db.one(`${PRODUCT_SELECT} WHERE ${where}${extra}`, [idOrSlug]);
}
