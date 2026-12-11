import { Router } from 'express';
import { db } from '../../db/index.js';
import { config, SIZES } from '../../config.js';
import { parse, z, uuid, requiredText, optionalText, money, bool } from '../../lib/validate.js';
import { pageQuery, pageMeta, sqlParams } from '../../lib/pagination.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { uniqueSlug } from '../../lib/slug.js';
import { saveImage, deleteImage } from '../../lib/images.js';
import { clearPublicCache } from '../../lib/cache.js';
import { logActivity } from '../../lib/activity.js';
import { imageUpload, requireFile } from '../../middleware/upload.js';
import { getSettings } from '../../services/settings.js';
import { PRODUCT_SELECT, findProduct, loadSizes, toAdminProduct } from '../../services/products.js';
import { checkBatchLink } from '../../services/batches.js';

const router = Router();

const sizeName = z.string().trim().toUpperCase().refine((s) => SIZES.includes(s), `المقاسات المسموحة: ${SIZES.join(', ')}`);
const sizesField = z
  .array(z.object({ size: sizeName, stock: z.coerce.number().int().min(0, 'العدد لا يمكن أن يكون سالباً').max(100000) }))
  .max(SIZES.length)
  .refine((list) => new Set(list.map((s) => s.size)).size === list.length, 'مقاس مكرر');

const productBody = z.object({
  category_id: uuid,
  name_ar: requiredText(150),
  name_en: optionalText(150),
  description_ar: optionalText(5000),
  description_en: optionalText(5000),
  cost_price: money.optional(), // optional when a batch is chosen: its unit cost is used
  price: money,
  old_price: money.nullable().optional(),
  sizes: sizesField.default([]),
  status: z.enum(['active', 'draft']).default('active'),
  is_featured: z.boolean().default(false),
  // Color of this product (each color is its own product). Shown as a swatch on the product page.
  color_name: optionalText(40),
  color_hex: z.preprocess(
    (v) => (v === '' ? null : typeof v === 'string' ? v.trim().toLowerCase() : v),
    z.string().regex(/^#[0-9a-f]{6}$/, 'لون غير صالح (مثال: #384c40)').nullable().optional(),
  ),
  // Purchase batch (شروة) this product came from, and how many pieces of it.
  purchase_item_id: uuid.nullable().optional(),
  batch_quantity: z.preprocess(
    (v) => (v === undefined ? undefined : v === '' || v === null ? null : Number(v)),
    z.number({ invalid_type_error: 'يجب أن يكون رقماً' }).int('عدد صحيح').min(0, 'لا يمكن أن يكون سالباً').max(1000000).nullable().optional(),
  ),
});

function checkPrices({ price, old_price }) {
  if (old_price !== null && old_price !== undefined && old_price <= price) {
    throw badRequest('السعر القديم لازم يكون أكبر من سعر المبيع الحالي', { old_price: 'يجب أن يكون أكبر من السعر الحالي' }, 'VALIDATION_ERROR');
  }
}

async function checkCategory(categoryId) {
  if (!(await db.one('SELECT id FROM categories WHERE id = $1', [categoryId]))) {
    throw badRequest('الفئة غير موجودة', { category_id: 'فئة غير موجودة' }, 'VALIDATION_ERROR');
  }
}

async function replaceSizes(q, productId, sizes) {
  await q('DELETE FROM product_sizes WHERE product_id = $1', [productId]);
  for (const s of sizes) await q('INSERT INTO product_sizes (product_id, size, stock) VALUES ($1, $2, $3)', [productId, s.size, s.stock]);
}

async function respondProduct(res, id, status = 200) {
  const row = await findProduct(id);
  const sizes = await loadSizes([id]);
  const { usd_rate } = await getSettings();
  res.status(status).json({ product: toAdminProduct(row, sizes.get(id), { usdRate: usd_rate }) });
}

// GET /admin/products?search=&category=&status=&batch=&stock=in_stock|out_of_stock|low_stock&sort=&page=&limit=
router.get('/', async (req, res) => {
  const q = parse(
    z.object({
      ...pageQuery,
      search: z.string().trim().max(100).optional(),
      category: uuid.optional(),
      status: z.enum(['active', 'draft']).optional(),
      stock: z.enum(['in_stock', 'out_of_stock', 'low_stock']).optional(),
      featured: bool.optional(),
      on_sale: bool.optional(),
      batch: uuid.optional(), // purchase_item_id: the colors of one model
      sort: z.enum(['newest', 'oldest', 'name', 'price_asc', 'price_desc', 'stock_asc', 'stock_desc', 'margin_desc']).default('newest'),
    }),
    req.query,
  );
  const { values, push } = sqlParams();
  const where = ['true'];
  const totalStock = '(SELECT COALESCE(SUM(ps.stock), 0) FROM product_sizes ps WHERE ps.product_id = p.id)';
  if (q.search) {
    const t = push(`%${q.search}%`);
    where.push(`(p.name_ar ILIKE ${t} OR p.name_en ILIKE ${t} OR p.slug ILIKE ${t})`);
  }
  if (q.category) where.push(`p.category_id = ${push(q.category)}`);
  if (q.status) where.push(`p.status = ${push(q.status)}`);
  if (q.batch) where.push(`p.purchase_item_id = ${push(q.batch)}`);
  if (q.featured !== undefined) where.push(`p.is_featured = ${push(q.featured)}`);
  if (q.on_sale === true) where.push('p.discount_percent > 0');
  if (q.stock === 'in_stock') where.push(`${totalStock} > 0`);
  if (q.stock === 'out_of_stock') where.push(`${totalStock} = 0`);
  if (q.stock === 'low_stock') {
    where.push(`EXISTS (SELECT 1 FROM product_sizes ps WHERE ps.product_id = p.id AND ps.stock <= ${push(config.lowStockThreshold)})`);
  }
  const order = {
    newest: 'p.created_at DESC',
    oldest: 'p.created_at ASC',
    name: 'p.name_ar ASC',
    price_asc: 'p.price ASC',
    price_desc: 'p.price DESC',
    stock_asc: `${totalStock} ASC`,
    stock_desc: `${totalStock} DESC`,
    margin_desc: '(p.price - p.cost_price) DESC',
  }[q.sort];

  const whereSql = where.join(' AND ');
  const total = Number((await db.one(`SELECT COUNT(*) AS n FROM products p WHERE ${whereSql}`, values)).n);
  const rows = await db.many(`${PRODUCT_SELECT} WHERE ${whereSql} ORDER BY ${order} LIMIT ${push(q.limit)} OFFSET ${push((q.page - 1) * q.limit)}`, values);
  const sizes = await loadSizes(rows.map((r) => r.id));
  const { usd_rate } = await getSettings();
  res.json({ data: rows.map((r) => toAdminProduct(r, sizes.get(r.id), { usdRate: usd_rate })), meta: pageMeta(q.page, q.limit, total) });
});

// GET /admin/products/:id
router.get('/:id', async (req, res) => {
  const id = parse(uuid, req.params.id);
  if (!(await findProduct(id))) throw notFound('المنتج غير موجود');
  await respondProduct(res, id);
});

// POST /admin/products — JSON body. Upload the two images afterwards with PUT /:id/images/real and /:id/images/ai
router.post('/', async (req, res) => {
  const data = parse(productBody, req.body);
  checkPrices(data);
  await checkCategory(data.category_id);
  const slug = await uniqueSlug('products', data.name_en || data.name_ar);

  const id = await db.tx(async (q) => {
    const batch = await checkBatchLink(q, { purchaseItemId: data.purchase_item_id, categoryId: data.category_id, batchQuantity: data.batch_quantity });
    const cost = data.cost_price ?? batch?.unit_cost;
    if (cost === undefined) throw badRequest('سعر التكلفة مطلوب (أو اختار شروة)', { cost_price: 'حقل مطلوب' }, 'VALIDATION_ERROR');
    const { rows } = await q(
      `INSERT INTO products (category_id, slug, name_ar, name_en, description_ar, description_en, cost_price, price, old_price,
                             status, is_featured, created_by, updated_by, purchase_item_id, batch_quantity, color_name, color_hex)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12, $13, $14, $15, $16) RETURNING id`,
      [data.category_id, slug, data.name_ar, data.name_en ?? null, data.description_ar ?? null, data.description_en ?? null,
        cost, data.price, data.old_price ?? null, data.status, data.is_featured, req.user.id,
        batch ? batch.id : null, batch ? data.batch_quantity ?? null : null, data.color_name ?? null, data.color_hex ?? null],
    );
    await replaceSizes(q, rows[0].id, data.sizes);
    return rows[0].id;
  });
  clearPublicCache();
  await logActivity(req, 'product.create', 'product', id, { name_ar: data.name_ar, price: data.price });
  await respondProduct(res, id, 201);
});

// PATCH /admin/products/:id — any subset of fields. If "sizes" is sent it replaces the whole list.
router.patch('/:id', async (req, res) => {
  const id = parse(uuid, req.params.id);
  const data = parse(productBody.partial().extend({ sizes: sizesField.optional(), status: z.enum(['active', 'draft']).optional(), is_featured: z.boolean().optional() }), req.body);
  const current = await db.one('SELECT * FROM products WHERE id = $1', [id]);
  if (!current) throw notFound('المنتج غير موجود');
  if (data.category_id) await checkCategory(data.category_id);
  checkPrices({
    price: data.price ?? Number(current.price),
    old_price: data.old_price !== undefined ? data.old_price : current.old_price === null ? null : Number(current.old_price),
  });

  const nameChanged = (data.name_en !== undefined && data.name_en !== current.name_en) || (data.name_ar && data.name_ar !== current.name_ar);
  const slug = nameChanged ? await uniqueSlug('products', data.name_en ?? current.name_en ?? data.name_ar ?? current.name_ar, id) : current.slug;

  await db.tx(async (q) => {
    // Batch link: validate whenever the category, the batch or its quantity changes.
    const categoryId = data.category_id ?? current.category_id;
    const purchaseItemId = data.purchase_item_id !== undefined ? data.purchase_item_id : current.purchase_item_id;
    let batchQuantity = data.batch_quantity !== undefined ? data.batch_quantity : current.batch_quantity;
    if (!purchaseItemId) batchQuantity = null;
    const batchTouched = data.category_id !== undefined || data.purchase_item_id !== undefined || data.batch_quantity !== undefined;
    const patch = { ...data };
    if (batchTouched) {
      const batch = await checkBatchLink(q, {
        purchaseItemId,
        categoryId,
        batchQuantity,
        productId: id,
        currentPurchaseItemId: current.purchase_item_id,
      });
      patch.purchase_item_id = purchaseItemId ?? null;
      patch.batch_quantity = batchQuantity ?? null;
      // Newly chosen batch without an explicit cost: take the batch's unit cost.
      if (batch && purchaseItemId !== current.purchase_item_id && data.cost_price === undefined) patch.cost_price = batch.unit_cost;
    }

    const fields = ['category_id', 'name_ar', 'name_en', 'description_ar', 'description_en', 'cost_price', 'price', 'old_price', 'status', 'is_featured', 'purchase_item_id', 'batch_quantity', 'color_name', 'color_hex'];
    const sets = ['slug = $2', 'updated_by = $3', 'updated_at = now()'];
    const values = [id, slug, req.user.id];
    for (const f of fields) {
      if (patch[f] !== undefined) {
        values.push(patch[f]);
        sets.push(`${f} = $${values.length}`);
      }
    }
    await q(`UPDATE products SET ${sets.join(', ')} WHERE id = $1`, values);
    if (data.sizes) await replaceSizes(q, id, data.sizes);
  });
  clearPublicCache();
  await logActivity(req, 'product.update', 'product', id, data);
  await respondProduct(res, id);
});

// PATCH /admin/products/:id/sizes/:size — quick stock edit. Body: { stock } to set, or { adjust: +3 / -2 }
router.patch('/:id/sizes/:size', async (req, res) => {
  const id = parse(uuid, req.params.id);
  const size = parse(sizeName, req.params.size);
  const body = parse(
    z.object({ stock: z.coerce.number().int().min(0).optional(), adjust: z.coerce.number().int().optional() }).refine((b) => b.stock !== undefined || b.adjust !== undefined, 'أرسل stock أو adjust'),
    req.body,
  );
  if (!(await db.one('SELECT id FROM products WHERE id = $1', [id]))) throw notFound('المنتج غير موجود');
  const row =
    body.stock !== undefined
      ? await db.one(
          `INSERT INTO product_sizes (product_id, size, stock) VALUES ($1, $2, $3)
           ON CONFLICT (product_id, size) DO UPDATE SET stock = EXCLUDED.stock RETURNING stock`,
          [id, size, body.stock],
        )
      : await db.one('UPDATE product_sizes SET stock = stock + $3 WHERE product_id = $1 AND size = $2 AND stock + $3 >= 0 RETURNING stock', [id, size, body.adjust]);
  if (!row) throw badRequest('المقاس غير موجود أو الكمية الناتجة أقل من صفر', null, 'INVALID_STOCK');
  clearPublicCache();
  await logActivity(req, 'product.stock', 'product', id, { size, ...body, result: row.stock });
  await respondProduct(res, id);
});

// DELETE /admin/products/:id/sizes/:size — the size is no longer offered
router.delete('/:id/sizes/:size', async (req, res) => {
  const id = parse(uuid, req.params.id);
  const size = parse(sizeName, req.params.size);
  if (!(await db.one('SELECT id FROM products WHERE id = $1', [id]))) throw notFound('المنتج غير موجود');
  await db.query('DELETE FROM product_sizes WHERE product_id = $1 AND size = $2', [id, size]);
  clearPublicCache();
  await respondProduct(res, id);
});

const KIND = z.enum(['real', 'ai'], { errorMap: () => ({ message: 'نوع الصورة يجب أن يكون real أو ai' }) });

// PUT /admin/products/:id/images/:kind — kind = real (الصورة الحقيقية) | ai (صورة الـ AI). multipart field "image"
router.put('/:id/images/:kind', imageUpload, async (req, res) => {
  const id = parse(uuid, req.params.id);
  const kind = parse(KIND, req.params.kind);
  const file = requireFile(req);
  const current = await db.one('SELECT * FROM products WHERE id = $1', [id]);
  if (!current) throw notFound('المنتج غير موجود');
  const saved = await saveImage(file.buffer, { folder: 'products', mimetype: file.mimetype });
  await db.query(`UPDATE products SET ${kind}_image_url = $2, ${kind}_image_public_id = $3, updated_at = now(), updated_by = $4 WHERE id = $1`, [
    id, saved.url, saved.public_id, req.user.id,
  ]);
  await deleteImage(current[`${kind}_image_public_id`]);
  clearPublicCache();
  await logActivity(req, 'product.image', 'product', id, { kind });
  await respondProduct(res, id);
});

router.delete('/:id/images/:kind', async (req, res) => {
  const id = parse(uuid, req.params.id);
  const kind = parse(KIND, req.params.kind);
  const current = await db.one('SELECT * FROM products WHERE id = $1', [id]);
  if (!current) throw notFound('المنتج غير موجود');
  await db.query(`UPDATE products SET ${kind}_image_url = NULL, ${kind}_image_public_id = NULL, updated_at = now() WHERE id = $1`, [id]);
  await deleteImage(current[`${kind}_image_public_id`]);
  clearPublicCache();
  await respondProduct(res, id);
});

// POST /admin/products/:id/duplicate — quick way to add the same model in another color.
// Copies text, prices, category, batch and the size list (stock reset to 0). Images and color are not copied
// (send color_name / color_hex for the new color). Saved as draft.
router.post('/:id/duplicate', async (req, res) => {
  const id = parse(uuid, req.params.id);
  const body = parse(z.object({ name_ar: requiredText(150).optional(), name_en: optionalText(150), color_name: productBody.shape.color_name, color_hex: productBody.shape.color_hex }), req.body);
  const src = await db.one('SELECT * FROM products WHERE id = $1', [id]);
  if (!src) throw notFound('المنتج غير موجود');
  const nameAr = body.name_ar || `${src.name_ar} (نسخة)`;
  const nameEn = body.name_en !== undefined ? body.name_en : src.name_en ? `${src.name_en} copy` : null;
  const slug = await uniqueSlug('products', nameEn || nameAr);

  const newId = await db.tx(async (q) => {
    const { rows } = await q(
      `INSERT INTO products (category_id, slug, name_ar, name_en, description_ar, description_en, cost_price, price, old_price,
                             status, is_featured, created_by, updated_by, purchase_item_id, color_name, color_hex)
       SELECT category_id, $2::text, $3::text, $4::text, description_ar, description_en, cost_price, price, old_price, 'draft', false, $5::uuid, $5::uuid, purchase_item_id, $6::text, $7::text
       FROM products WHERE id = $1 RETURNING id`,
      [id, slug, nameAr, nameEn, req.user.id, body.color_name ?? null, body.color_hex ?? null],
    );
    await q('INSERT INTO product_sizes (product_id, size, stock) SELECT $2::uuid, size, 0 FROM product_sizes WHERE product_id = $1::uuid', [id, rows[0].id]);
    return rows[0].id;
  });
  await logActivity(req, 'product.duplicate', 'product', newId, { from: id });
  await respondProduct(res, newId, 201);
});

// DELETE /admin/products/:id — past sales keep their own copy of name and prices
router.delete('/:id', async (req, res) => {
  const id = parse(uuid, req.params.id);
  const current = await db.one('SELECT * FROM products WHERE id = $1', [id]);
  if (!current) throw notFound('المنتج غير موجود');
  await db.query('DELETE FROM products WHERE id = $1', [id]);
  await Promise.all([deleteImage(current.real_image_public_id), deleteImage(current.ai_image_public_id)]);
  clearPublicCache();
  await logActivity(req, 'product.delete', 'product', id, { name_ar: current.name_ar });
  res.json({ ok: true });
});

export default router;
