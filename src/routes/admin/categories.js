import { Router } from 'express';
import { db } from '../../db/index.js';
import { parse, z, uuid, requiredText, optionalText } from '../../lib/validate.js';
import { conflict, notFound } from '../../lib/errors.js';
import { uniqueSlug } from '../../lib/slug.js';
import { saveImage, deleteImage } from '../../lib/images.js';
import { clearPublicCache } from '../../lib/cache.js';
import { logActivity } from '../../lib/activity.js';
import { imageUpload, requireFile } from '../../middleware/upload.js';

const router = Router();

const serialize = (c) => ({
  id: c.id,
  name_ar: c.name_ar,
  name_en: c.name_en,
  slug: c.slug,
  image_url: c.image_url,
  sort_order: c.sort_order,
  is_active: c.is_active,
  products_count: c.products_count === undefined ? undefined : Number(c.products_count),
  stock_units: c.stock_units === undefined ? undefined : Number(c.stock_units),
  created_at: c.created_at,
  updated_at: c.updated_at,
});

const WITH_COUNTS = `
  SELECT c.*,
    (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id) AS products_count,
    (SELECT COALESCE(SUM(ps.stock), 0) FROM product_sizes ps JOIN products p ON p.id = ps.product_id WHERE p.category_id = c.id) AS stock_units
  FROM categories c`;

// GET /admin/categories
router.get('/', async (req, res) => {
  const rows = await db.many(`${WITH_COUNTS} ORDER BY c.sort_order, c.name_ar`);
  res.json({ data: rows.map(serialize) });
});

router.get('/:id', async (req, res) => {
  const id = parse(uuid, req.params.id);
  const row = await db.one(`${WITH_COUNTS} WHERE c.id = $1`, [id]);
  if (!row) throw notFound('الفئة غير موجودة');
  res.json({ category: serialize(row) });
});

const body = z.object({
  name_ar: requiredText(80),
  name_en: optionalText(80),
  sort_order: z.coerce.number().int().min(0).max(100000).optional(),
  is_active: z.boolean().optional(),
});

// POST /admin/categories
router.post('/', async (req, res) => {
  const data = parse(body, req.body);
  const slug = await uniqueSlug('categories', data.name_en || data.name_ar);
  const row = await db.one(
    `INSERT INTO categories (name_ar, name_en, slug, sort_order, is_active)
     VALUES ($1, $2, $3, COALESCE($4, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM categories)), COALESCE($5, true)) RETURNING *`,
    [data.name_ar, data.name_en ?? null, slug, data.sort_order ?? null, data.is_active ?? null],
  );
  clearPublicCache();
  await logActivity(req, 'category.create', 'category', row.id, { name_ar: row.name_ar });
  res.status(201).json({ category: serialize(row) });
});

// PATCH /admin/categories/:id
router.patch('/:id', async (req, res) => {
  const id = parse(uuid, req.params.id);
  const data = parse(body.partial(), req.body);
  const current = await db.one('SELECT * FROM categories WHERE id = $1', [id]);
  if (!current) throw notFound('الفئة غير موجودة');
  const nameChanged = (data.name_en !== undefined && data.name_en !== current.name_en) || (data.name_ar && data.name_ar !== current.name_ar);
  const slug = nameChanged ? await uniqueSlug('categories', data.name_en ?? current.name_en ?? data.name_ar ?? current.name_ar, id) : current.slug;
  const row = await db.one(
    `UPDATE categories SET name_ar = COALESCE($2, name_ar),
       name_en = CASE WHEN $3::boolean THEN $4 ELSE name_en END,
       slug = $5, sort_order = COALESCE($6, sort_order), is_active = COALESCE($7, is_active), updated_at = now()
     WHERE id = $1 RETURNING *`,
    [id, data.name_ar ?? null, data.name_en !== undefined, data.name_en ?? null, slug, data.sort_order ?? null, data.is_active ?? null],
  );
  clearPublicCache();
  await logActivity(req, 'category.update', 'category', id, data);
  res.json({ category: serialize(row) });
});

// PUT /admin/categories/reorder  body: { ids: [uuid, ...] } in the new order
router.put('/reorder', async (req, res) => {
  const { ids } = parse(z.object({ ids: z.array(uuid).min(1) }), req.body);
  await db.tx(async (q) => {
    for (let i = 0; i < ids.length; i++) await q('UPDATE categories SET sort_order = $2, updated_at = now() WHERE id = $1', [ids[i], i + 1]);
  });
  clearPublicCache();
  res.json({ ok: true });
});

// PUT /admin/categories/:id/image  (multipart, field "image")
router.put('/:id/image', imageUpload, async (req, res) => {
  const id = parse(uuid, req.params.id);
  const file = requireFile(req);
  const current = await db.one('SELECT * FROM categories WHERE id = $1', [id]);
  if (!current) throw notFound('الفئة غير موجودة');
  const saved = await saveImage(file.buffer, { folder: 'categories', mimetype: file.mimetype });
  const row = await db.one('UPDATE categories SET image_url = $2, image_public_id = $3, updated_at = now() WHERE id = $1 RETURNING *', [id, saved.url, saved.public_id]);
  await deleteImage(current.image_public_id);
  clearPublicCache();
  res.json({ category: serialize(row) });
});

router.delete('/:id/image', async (req, res) => {
  const id = parse(uuid, req.params.id);
  const current = await db.one('SELECT * FROM categories WHERE id = $1', [id]);
  if (!current) throw notFound('الفئة غير موجودة');
  const row = await db.one('UPDATE categories SET image_url = NULL, image_public_id = NULL, updated_at = now() WHERE id = $1 RETURNING *', [id]);
  await deleteImage(current.image_public_id);
  clearPublicCache();
  res.json({ category: serialize(row) });
});

// DELETE /admin/categories/:id — only when it has no products
router.delete('/:id', async (req, res) => {
  const id = parse(uuid, req.params.id);
  const current = await db.one(`${WITH_COUNTS} WHERE c.id = $1`, [id]);
  if (!current) throw notFound('الفئة غير موجودة');
  if (Number(current.products_count) > 0) {
    throw conflict(`لا يمكن حذف الفئة لأنها تحتوي ${current.products_count} منتج. انقل المنتجات لفئة ثانية أو أخفِ الفئة`, 'CATEGORY_NOT_EMPTY', {
      products_count: Number(current.products_count),
    });
  }
  await db.query('DELETE FROM categories WHERE id = $1', [id]);
  await deleteImage(current.image_public_id);
  clearPublicCache();
  await logActivity(req, 'category.delete', 'category', id, { name_ar: current.name_ar });
  res.json({ ok: true });
});

export default router;
