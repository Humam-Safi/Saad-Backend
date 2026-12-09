import { db } from '../db/index.js';
import { randomToken, sha256 } from '../lib/security.js';
import { imageVariants } from '../lib/images.js';
import { config } from '../config.js';
import { toUsd } from './settings.js';

export const CART_TOKEN_HEADER = 'x-cart-token';

/**
 * Finds the cart for this request:
 *  - signed-in customer → their own cart
 *  - visitor → cart identified by the X-Cart-Token header
 * With create=true a cart is created when missing; a new guest token is returned in `newToken`.
 */
export async function resolveCart(req, { create = false } = {}) {
  if (req.user) {
    let cart = await db.one('SELECT * FROM carts WHERE user_id = $1', [req.user.id]);
    if (!cart && create) {
      cart = await db.one(
        `INSERT INTO carts (user_id) VALUES ($1)
         ON CONFLICT (user_id) DO UPDATE SET updated_at = now() RETURNING *`,
        [req.user.id],
      );
    }
    return { cart, newToken: null };
  }

  const token = req.headers[CART_TOKEN_HEADER];
  if (token) {
    const cart = await db.one('SELECT * FROM carts WHERE guest_token_hash = $1', [sha256(String(token))]);
    if (cart) return { cart, newToken: null };
  }
  if (!create) return { cart: null, newToken: null };

  const newToken = randomToken(24);
  const cart = await db.one('INSERT INTO carts (guest_token_hash) VALUES ($1) RETURNING *', [sha256(newToken)]);
  return { cart, newToken };
}

/** Moves a visitor's cart into the customer's cart after login/registration. */
export async function mergeGuestCart(guestToken, userId) {
  if (!guestToken) return;
  const guest = await db.one('SELECT id FROM carts WHERE guest_token_hash = $1', [sha256(String(guestToken))]);
  if (!guest) return;
  await db.tx(async (q) => {
    const { rows } = await q(
      `INSERT INTO carts (user_id) VALUES ($1)
       ON CONFLICT (user_id) DO UPDATE SET updated_at = now() RETURNING id`,
      [userId],
    );
    const userCartId = rows[0].id;
    await q(
      `INSERT INTO cart_items (cart_id, product_id, size, quantity)
       SELECT $1::uuid, product_id, size, quantity FROM cart_items WHERE cart_id = $2::uuid
       ON CONFLICT (cart_id, product_id, size)
       DO UPDATE SET quantity = LEAST(cart_items.quantity + EXCLUDED.quantity, $3::int)`,
      [userCartId, guest.id, config.maxCartQuantity],
    );
    await q('DELETE FROM carts WHERE id = $1', [guest.id]);
  });
}

/** Full cart with product details, current prices and availability. */
export async function serializeCart(cartId, { lang, usdRate }) {
  const empty = { items: [], items_count: 0, subtotal: 0, subtotal_usd: usdRate ? 0 : null, savings: 0, currency: 'SYP', has_unavailable_items: false };
  if (!cartId) return empty;

  const rows = await db.many(
    `SELECT ci.id, ci.product_id, ci.size, ci.quantity, ci.created_at,
            p.slug, p.name_ar, p.name_en, p.price, p.old_price, p.discount_percent, p.status,
            p.real_image_url, p.ai_image_url,
            COALESCE(ps.stock, 0) AS stock, (ps.size IS NOT NULL) AS size_exists
     FROM cart_items ci
     JOIN products p ON p.id = ci.product_id
     LEFT JOIN product_sizes ps ON ps.product_id = ci.product_id AND ps.size = ci.size
     WHERE ci.cart_id = $1
     ORDER BY ci.created_at`,
    [cartId],
  );

  let subtotal = 0;
  let savings = 0;
  let itemsCount = 0;
  let hasUnavailable = false;
  const items = rows.map((r) => {
    const stock = Number(r.stock);
    const price = Number(r.price);
    let availability = 'available';
    if (r.status !== 'active' || !r.size_exists || stock === 0) availability = 'unavailable';
    else if (stock < r.quantity) availability = 'insufficient_stock';
    const ok = availability === 'available';
    if (!ok) hasUnavailable = true;
    const lineTotal = price * r.quantity;
    if (ok) {
      subtotal += lineTotal;
      itemsCount += r.quantity;
      if (r.old_price) savings += (Number(r.old_price) - price) * r.quantity;
    }
    return {
      id: r.id,
      product_id: r.product_id,
      slug: r.slug,
      name: lang === 'en' ? r.name_en || r.name_ar : r.name_ar,
      image: imageVariants(r.real_image_url || r.ai_image_url),
      size: r.size,
      quantity: r.quantity,
      unit_price: price,
      old_price: r.old_price === null ? null : Number(r.old_price),
      discount_percent: Number(r.discount_percent),
      line_total: lineTotal,
      availability,
      max_quantity: Math.min(stock, config.maxCartQuantity),
    };
  });
  return {
    items,
    items_count: itemsCount,
    subtotal,
    subtotal_usd: toUsd(subtotal, usdRate),
    savings,
    currency: 'SYP',
    has_unavailable_items: hasUnavailable,
  };
}
