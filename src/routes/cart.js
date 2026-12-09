import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { db } from '../db/index.js';
import { config, SIZES } from '../config.js';
import { parse, z, uuid, requiredText, optionalText, phone } from '../lib/validate.js';
import { badRequest, conflict, notFound, forbidden } from '../lib/errors.js';
import { logActivity } from '../lib/activity.js';
import { optionalAuth } from '../middleware/auth.js';
import { resolveCart, serializeCart } from '../services/cart.js';
import { getSettings } from '../services/settings.js';
import { pickLang } from '../services/products.js';

// Cart for visitors and customers.
// Visitors: send the X-Cart-Token header returned by the first cart call (save it on the device).
// Customers: send the Authorization header; their cart is kept on the server.
const router = Router();
router.use(optionalAuth);
router.use((req, res, next) => {
  if (req.user && req.user.role !== 'customer') throw forbidden('السلة مخصصة لحسابات الزبائن', 'CART_CUSTOMERS_ONLY');
  next();
});

async function respond(req, res, cartId, newToken, status = 200) {
  const { usd_rate } = await getSettings();
  const cart = await serializeCart(cartId, { lang: pickLang(req), usdRate: usd_rate });
  if (newToken) res.set('X-Cart-Token', newToken);
  res.status(status).json({ ...cart, ...(newToken ? { cart_token: newToken } : {}) });
}

async function productSize(productId, size) {
  const row = await db.one(
    `SELECT p.id, p.status, ps.stock FROM products p
     LEFT JOIN product_sizes ps ON ps.product_id = p.id AND ps.size = $2
     WHERE p.id = $1`,
    [productId, size],
  );
  if (!row || row.status !== 'active') throw notFound('المنتج غير متوفر');
  if (row.stock === null) throw badRequest('هذا المقاس غير متوفر لهذا المنتج', null, 'SIZE_NOT_AVAILABLE');
  return Number(row.stock);
}

const sizeField = z.string().trim().toUpperCase().refine((s) => SIZES.includes(s), 'مقاس غير صالح');
const qtyField = z.coerce.number().int().min(1, 'الكمية 1 على الأقل').max(config.maxCartQuantity, `الحد الأقصى ${config.maxCartQuantity}`);

// GET /cart
router.get('/', async (req, res) => {
  const { cart } = await resolveCart(req);
  await respond(req, res, cart?.id, null);
});

// POST /cart/items — add a product/size (adds to the quantity if already in the cart)
router.post('/items', async (req, res) => {
  const body = parse(z.object({ product_id: uuid, size: sizeField, quantity: qtyField.default(1) }), req.body);
  const stock = await productSize(body.product_id, body.size);
  const { cart, newToken } = await resolveCart(req, { create: true });

  const existing = await db.one('SELECT quantity FROM cart_items WHERE cart_id = $1 AND product_id = $2 AND size = $3', [
    cart.id,
    body.product_id,
    body.size,
  ]);
  const wanted = (existing?.quantity || 0) + body.quantity;
  if (stock < wanted) {
    throw conflict(stock === 0 ? 'نفدت الكمية' : `المتوفر من هذا المقاس ${stock} فقط`, 'INSUFFICIENT_STOCK', { available: stock });
  }
  if (wanted > config.maxCartQuantity) throw badRequest(`الحد الأقصى ${config.maxCartQuantity} قطعة من نفس المنتج`, null, 'MAX_QUANTITY');

  await db.query(
    `INSERT INTO cart_items (cart_id, product_id, size, quantity) VALUES ($1, $2, $3, $4)
     ON CONFLICT (cart_id, product_id, size) DO UPDATE SET quantity = $4`,
    [cart.id, body.product_id, body.size, wanted],
  );
  await db.query('UPDATE carts SET updated_at = now() WHERE id = $1', [cart.id]);
  await respond(req, res, cart.id, newToken, 201);
});

async function ownedItem(req, itemId) {
  const { cart } = await resolveCart(req);
  if (!cart) throw notFound('السلة فارغة');
  const item = await db.one('SELECT * FROM cart_items WHERE id = $1 AND cart_id = $2', [itemId, cart.id]);
  if (!item) throw notFound('العنصر غير موجود في السلة');
  return { cart, item };
}

// PATCH /cart/items/:itemId — change quantity and/or size
router.patch('/items/:itemId', async (req, res) => {
  const itemId = parse(uuid, req.params.itemId);
  const body = parse(z.object({ quantity: qtyField.optional(), size: sizeField.optional() }), req.body);
  const { cart, item } = await ownedItem(req, itemId);
  const size = body.size ?? item.size;
  const quantity = body.quantity ?? item.quantity;
  const stock = await productSize(item.product_id, size);
  if (stock < quantity) throw conflict(stock === 0 ? 'نفدت الكمية' : `المتوفر من هذا المقاس ${stock} فقط`, 'INSUFFICIENT_STOCK', { available: stock });

  await db.tx(async (q) => {
    if (size !== item.size) {
      // Changing size onto a line that already exists merges both lines.
      const { rows } = await q('SELECT id, quantity FROM cart_items WHERE cart_id = $1 AND product_id = $2 AND size = $3', [cart.id, item.product_id, size]);
      if (rows[0]) {
        const merged = Math.min(rows[0].quantity + quantity, stock, config.maxCartQuantity);
        await q('UPDATE cart_items SET quantity = $1 WHERE id = $2', [merged, rows[0].id]);
        await q('DELETE FROM cart_items WHERE id = $1', [item.id]);
        return;
      }
    }
    await q('UPDATE cart_items SET quantity = $1, size = $2 WHERE id = $3', [quantity, size, item.id]);
  });
  await respond(req, res, cart.id, null);
});

// DELETE /cart/items/:itemId
router.delete('/items/:itemId', async (req, res) => {
  const itemId = parse(uuid, req.params.itemId);
  const { cart, item } = await ownedItem(req, itemId);
  await db.query('DELETE FROM cart_items WHERE id = $1', [item.id]);
  await respond(req, res, cart.id, null);
});

// DELETE /cart — empty the cart
router.delete('/', async (req, res) => {
  const { cart } = await resolveCart(req);
  if (cart) await db.query('DELETE FROM cart_items WHERE cart_id = $1', [cart.id]);
  await respond(req, res, cart?.id, null);
});

const checkoutLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip: () => config.isTest,
  message: { error: { code: 'TOO_MANY_REQUESTS', message: 'طلبات كثيرة، جرّب بعد قليل' } },
});

// POST /cart/checkout — sends the cart to the store as an order request (no payment in the app).
// The store contacts the customer and records the sale from the dashboard. Stock is not reserved here.
router.post('/checkout', checkoutLimiter, async (req, res) => {
  const body = parse(
    z.object({
      customer_name: requiredText(100).optional(),
      phone: phone.optional(),
      governorate: optionalText(60),
      address: optionalText(300),
      notes: optionalText(1000),
    }),
    req.body,
  );
  const customerName = body.customer_name || req.user?.name;
  const customerPhone = body.phone || req.user?.phone;
  if (!customerName || !customerPhone) {
    throw badRequest('الاسم ورقم الموبايل مطلوبين', { customer_name: customerName ? undefined : 'حقل مطلوب', phone: customerPhone ? undefined : 'حقل مطلوب' }, 'VALIDATION_ERROR');
  }

  const { cart } = await resolveCart(req);
  const { usd_rate } = await getSettings();
  const snapshot = await serializeCart(cart?.id, { lang: 'ar', usdRate: usd_rate });
  if (!snapshot.items.length) throw badRequest('السلة فارغة', null, 'CART_EMPTY');
  if (snapshot.has_unavailable_items) {
    throw conflict('بعض المنتجات في السلة لم تعد متوفرة بالكمية المطلوبة، راجع السلة', 'CART_HAS_UNAVAILABLE_ITEMS', {
      items: snapshot.items.filter((i) => i.availability !== 'available').map((i) => ({ id: i.id, availability: i.availability, max_quantity: i.max_quantity })),
    });
  }

  const order = await db.tx(async (q) => {
    const { rows } = await q(
      `INSERT INTO order_requests (user_id, customer_name, phone, governorate, address, notes, subtotal)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [req.user?.id ?? null, customerName, customerPhone, body.governorate ?? null, body.address ?? null, body.notes ?? null, snapshot.subtotal],
    );
    for (const it of snapshot.items) {
      await q(
        `INSERT INTO order_request_items (request_id, product_id, product_name, size, quantity, unit_price)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [rows[0].id, it.product_id, it.name, it.size, it.quantity, it.unit_price],
      );
    }
    await q('DELETE FROM cart_items WHERE cart_id = $1', [cart.id]);
    return rows[0];
  });

  await logActivity(req, 'order_request.create', 'order_request', order.id, { number: order.number, subtotal: snapshot.subtotal });
  res.status(201).json({
    order: {
      id: order.id,
      number: order.number,
      status: order.status,
      subtotal: Number(order.subtotal),
      items: snapshot.items.map(({ product_id, name, size, quantity, unit_price, line_total }) => ({ product_id, name, size, quantity, unit_price, line_total })),
      created_at: order.created_at,
    },
    message: 'تم استلام طلبك، رح نتواصل معك قريباً لتأكيده',
  });
});

export default router;
