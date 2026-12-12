// End-to-end tests against an in-memory embedded Postgres (PGlite). Run: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.PGLITE_DIR = '';
process.env.DATABASE_URL = '';
process.env.CLOUDINARY_URL = '';
process.env.ADMIN_EMAIL = 'admin@saad.test';
process.env.ADMIN_PASSWORD = 'admin-pass-123';

const { initDb, closeDb } = await import('../src/db/index.js');
const { migrate } = await import('../src/db/migrate.js');
const { ensureAdmin } = await import('../src/db/seed.js');
const { createApp } = await import('../src/http.js');
const { default: serverlessApp } = await import('../src/app.js');

let server;
let base;
let adminToken;
const ctx = {};

async function call(method, path, { body, token, headers = {}, form } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: form ?? (body ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: res.headers };
}

before(async () => {
  await initDb();
  await migrate({ log: false });
  await ensureAdmin();
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server?.close();
  await closeDb();
});

test('serverless entry (Vercel) works with lazy database init', async () => {
  const s = serverlessApp.listen(0);
  await new Promise((r) => s.once('listening', r));
  try {
    const url = `http://127.0.0.1:${s.address().port}`;
    const res = await fetch(`${url}/api/v1/settings`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).store_name, 'صاد');
    const docs = await fetch(`${url}/docs`);
    assert.ok((await docs.text()).includes('swagger-ui'));
  } finally {
    s.close();
  }
});

test('health and docs', async () => {
  assert.equal((await call('GET', '/health')).status, 200);
  const docs = await call('GET', '/docs.json');
  assert.equal(docs.status, 200);
  assert.ok(docs.data.paths['/admin/products']);
});

test('admin login', async () => {
  const bad = await call('POST', '/api/v1/auth/login', { body: { email: 'admin@saad.test', password: 'wrong-pass' } });
  assert.equal(bad.status, 401);
  assert.equal(bad.data.error.code, 'INVALID_CREDENTIALS');

  const res = await call('POST', '/api/v1/auth/login', { body: { email: 'ADMIN@saad.test', password: 'admin-pass-123' } });
  assert.equal(res.status, 200);
  assert.equal(res.data.user.role, 'admin');
  adminToken = res.data.access_token;
  ctx.adminRefresh = res.data.refresh_token;
});

test('refresh token rotation', async () => {
  const r1 = await call('POST', '/api/v1/auth/refresh', { body: { refresh_token: ctx.adminRefresh } });
  assert.equal(r1.status, 200);
  const reuse = await call('POST', '/api/v1/auth/refresh', { body: { refresh_token: ctx.adminRefresh } });
  assert.equal(reuse.status, 401, 'old refresh token must stop working');
});

test('visitors and customers cannot use admin routes', async () => {
  assert.equal((await call('GET', '/api/v1/admin/products')).status, 401);
  const reg = await call('POST', '/api/v1/auth/register', { body: { name: 'زبون', email: 'c1@saad.test', password: 'customer-123', phone: '0944000001' } });
  assert.equal(reg.status, 201);
  ctx.customerToken = reg.data.access_token;
  assert.equal((await call('GET', '/api/v1/admin/products', { token: ctx.customerToken })).status, 403);
  const dup = await call('POST', '/api/v1/auth/register', { body: { name: 'x', email: 'c1@saad.test', password: 'customer-123' } });
  assert.equal(dup.status, 409);
});

test('categories', async () => {
  const c = await call('POST', '/api/v1/admin/categories', { token: adminToken, body: { name_ar: 'هوديز', name_en: 'Hoodies' } });
  assert.equal(c.status, 201);
  assert.equal(c.data.category.slug, 'hoodies');
  ctx.catId = c.data.category.id;
  const c2 = await call('POST', '/api/v1/admin/categories', { token: adminToken, body: { name_ar: 'بناطلين' } });
  assert.equal(c2.status, 201);
  ctx.cat2Id = c2.data.category.id;
  const bad = await call('POST', '/api/v1/admin/categories', { token: adminToken, body: { name_en: 'x' } });
  assert.equal(bad.status, 400);
  assert.ok(bad.data.error.details.name_ar);
});

test('products: create, discount rounding, validation', async () => {
  const res = await call('POST', '/api/v1/admin/products', {
    token: adminToken,
    body: {
      category_id: ctx.catId,
      name_ar: 'هودي سادة بيج',
      name_en: 'Plain Hoodie Beige',
      description_ar: 'قطن ثقيل',
      cost_price: 150000,
      price: 220000,
      old_price: 275000,
      sizes: [{ size: 'l', stock: 2 }, { size: 'M', stock: 5 }],
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  const p = res.data.product;
  ctx.productId = p.id;
  assert.equal(p.discount_percent, 20);
  assert.equal(p.cost_price, 150000);
  assert.equal(p.profit_per_unit, 70000);
  assert.deepEqual(p.sizes.map((s) => s.size), ['M', 'L'], 'sizes sorted S→XXXL');
  assert.equal(p.total_stock, 7);

  // 100 → 130 = 23.08% → 23
  const p2 = await call('POST', '/api/v1/admin/products', {
    token: adminToken,
    body: { category_id: ctx.cat2Id, name_ar: 'بنطلون', cost_price: 50, price: 100, old_price: 130, sizes: [{ size: 'XXXL', stock: 1 }] },
  });
  assert.equal(p2.status, 201);
  assert.equal(p2.data.product.discount_percent, 23);
  ctx.product2Id = p2.data.product.id;

  const badOld = await call('POST', '/api/v1/admin/products', { token: adminToken, body: { category_id: ctx.catId, name_ar: 'x', cost_price: 1, price: 100, old_price: 90 } });
  assert.equal(badOld.status, 400);
  const badSize = await call('POST', '/api/v1/admin/products', { token: adminToken, body: { category_id: ctx.catId, name_ar: 'x', cost_price: 1, price: 1, sizes: [{ size: 'XS', stock: 1 }] } });
  assert.equal(badSize.status, 400);

  // remove discount
  const upd = await call('PATCH', `/api/v1/admin/products/${ctx.product2Id}`, { token: adminToken, body: { old_price: null } });
  assert.equal(upd.status, 200);
  assert.equal(upd.data.product.discount_percent, 0);
});

test('product image upload (local storage in tests)', async () => {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
  const form = new FormData();
  form.append('image', new Blob([png], { type: 'image/png' }), 'x.png');
  const res = await call('PUT', `/api/v1/admin/products/${ctx.productId}/images/real`, { token: adminToken, form });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.ok(res.data.product.images.real.original.includes('/uploads/products/'));
  assert.equal(res.data.product.images.ai, null);

  const txt = new FormData();
  txt.append('image', new Blob(['hello'], { type: 'text/plain' }), 'x.txt');
  assert.equal((await call('PUT', `/api/v1/admin/products/${ctx.productId}/images/ai`, { token: adminToken, form: txt })).status, 400);
});

test('public catalog never exposes cost price', async () => {
  const list = await call('GET', '/api/v1/products?sort=price_desc');
  assert.equal(list.status, 200);
  assert.equal(list.data.meta.total, 2);
  const raw = JSON.stringify(list.data);
  assert.ok(!raw.includes('cost'), 'no cost fields in public payload');
  assert.ok(!raw.includes('"stock"'), 'no exact stock in public payload');
  assert.equal(list.data.data[0].name, 'هودي سادة بيج');

  const en = await call('GET', `/api/v1/products/plain-hoodie-beige?lang=en`);
  assert.equal(en.status, 200);
  assert.equal(en.data.data.name, 'Plain Hoodie Beige');
  assert.ok(!JSON.stringify(en.data).includes('cost'));

  const bySize = await call('GET', '/api/v1/products?sizes=XXXL');
  assert.equal(bySize.data.meta.total, 1);
  const byCat = await call('GET', '/api/v1/products?category=hoodies');
  assert.equal(byCat.data.meta.total, 1);
  const search = await call('GET', '/api/v1/products?search=بيج');
  assert.equal(search.data.meta.total, 1);
  const onSale = await call('GET', '/api/v1/products?on_sale=true');
  assert.equal(onSale.data.meta.total, 1);
  const filters = await call('GET', '/api/v1/products/filters');
  assert.equal(filters.status, 200);
  assert.equal(filters.data.sizes.find((s) => s.size === 'M').products, 1);
  const cats = await call('GET', '/api/v1/categories');
  assert.equal(cats.data.data.length, 2);
});

test('draft products are hidden from customers', async () => {
  await call('PATCH', `/api/v1/admin/products/${ctx.product2Id}`, { token: adminToken, body: { status: 'draft' } });
  const list = await call('GET', '/api/v1/products');
  assert.equal(list.data.meta.total, 1);
  assert.equal((await call('GET', `/api/v1/products/${ctx.product2Id}`)).status, 404);
  await call('PATCH', `/api/v1/admin/products/${ctx.product2Id}`, { token: adminToken, body: { status: 'active' } });
});

test('guest cart → checkout → order request', async () => {
  const add = await call('POST', '/api/v1/cart/items', { body: { product_id: ctx.productId, size: 'M', quantity: 2 } });
  assert.equal(add.status, 201, JSON.stringify(add.data));
  const token = add.data.cart_token;
  assert.ok(token);
  assert.equal(add.headers.get('x-cart-token'), token);
  assert.equal(add.data.subtotal, 440000);
  assert.equal(add.data.savings, 110000);
  assert.ok(!JSON.stringify(add.data).includes('cost'));

  const h = { 'x-cart-token': token };
  const tooMany = await call('POST', '/api/v1/cart/items', { headers: h, body: { product_id: ctx.productId, size: 'L', quantity: 3 } });
  assert.equal(tooMany.status, 409);
  assert.equal(tooMany.data.error.code, 'INSUFFICIENT_STOCK');
  const noSize = await call('POST', '/api/v1/cart/items', { headers: h, body: { product_id: ctx.productId, size: 'XL' } });
  assert.equal(noSize.status, 400);

  const again = await call('POST', '/api/v1/cart/items', { headers: h, body: { product_id: ctx.productId, size: 'L', quantity: 1 } });
  assert.equal(again.data.items.length, 2);
  const lItem = again.data.items.find((i) => i.size === 'L');
  const changed = await call('PATCH', `/api/v1/cart/items/${lItem.id}`, { headers: h, body: { size: 'M' } });
  assert.equal(changed.status, 200);
  assert.equal(changed.data.items.length, 1, 'same product+size lines merge');
  assert.equal(changed.data.items[0].quantity, 3);

  const otherGuest = await call('GET', '/api/v1/cart');
  assert.equal(otherGuest.data.items.length, 0, 'no token = empty cart');

  const noName = await call('POST', '/api/v1/cart/checkout', { headers: h, body: {} });
  assert.equal(noName.status, 400);
  const out = await call('POST', '/api/v1/cart/checkout', { headers: h, body: { customer_name: 'أحمد', phone: '0944123456', governorate: 'حمص', address: 'الحمرا' } });
  assert.equal(out.status, 201, JSON.stringify(out.data));
  assert.equal(out.data.order.number, 1001);
  assert.equal(out.data.order.subtotal, 660000);
  ctx.orderId = out.data.order.id;
  assert.equal((await call('GET', '/api/v1/cart', { headers: h })).data.items.length, 0);
  assert.equal((await call('POST', '/api/v1/cart/checkout', { headers: h, body: { customer_name: 'a', phone: '0944123456' } })).data.error.code, 'CART_EMPTY');
});

test('guest cart merges into account on login', async () => {
  const add = await call('POST', '/api/v1/cart/items', { body: { product_id: ctx.productId, size: 'L', quantity: 1 } });
  const login = await call('POST', '/api/v1/auth/login', { headers: { 'x-cart-token': add.data.cart_token }, body: { email: 'c1@saad.test', password: 'customer-123' } });
  assert.equal(login.status, 200);
  const cart = await call('GET', '/api/v1/cart', { token: login.data.access_token });
  assert.equal(cart.data.items.length, 1);
  const out = await call('POST', '/api/v1/cart/checkout', { token: login.data.access_token, body: {} });
  assert.equal(out.status, 201, 'uses account name and phone');
  const mine = await call('GET', '/api/v1/me/orders', { token: login.data.access_token });
  assert.equal(mine.data.data.length, 1);
  assert.equal(mine.data.data[0].items[0].size, 'L');
  ctx.order2Id = out.data.order.id;
});

test('admin converts an order request into a sale (stock goes down)', async () => {
  const list = await call('GET', '/api/v1/admin/order-requests?status=new', { token: adminToken });
  assert.equal(list.data.counts.new, 2);
  const conv = await call('POST', `/api/v1/admin/order-requests/${ctx.orderId}/convert`, { token: adminToken, body: {} });
  assert.equal(conv.status, 201, JSON.stringify(conv.data));
  assert.equal(conv.data.order.status, 'converted');
  assert.equal(conv.data.sale.total_revenue, 660000);
  assert.equal(conv.data.sale.total_cost, 450000);
  assert.equal(conv.data.sale.profit, 210000);
  ctx.saleId = conv.data.sale.id;
  const p = await call('GET', `/api/v1/admin/products/${ctx.productId}`, { token: adminToken });
  assert.equal(p.data.product.sizes.find((s) => s.size === 'M').stock, 2);
  assert.equal((await call('POST', `/api/v1/admin/order-requests/${ctx.orderId}/convert`, { token: adminToken, body: {} })).status, 409);
});

test('manual sale: insufficient stock rolls back everything', async () => {
  const res = await call('POST', '/api/v1/admin/sales', {
    token: adminToken,
    body: { channel: 'instagram', items: [{ product_id: ctx.productId, size: 'M', quantity: 1 }, { product_id: ctx.productId, size: 'L', quantity: 99 }] },
  });
  assert.equal(res.status, 409);
  assert.equal(res.data.error.details.items[0].available, 2);
  const p = await call('GET', `/api/v1/admin/products/${ctx.productId}`, { token: adminToken });
  assert.equal(p.data.product.sizes.find((s) => s.size === 'M').stock, 2, 'first line was rolled back');
});

test('manual sale with custom price and discount', async () => {
  const res = await call('POST', '/api/v1/admin/sales', {
    token: adminToken,
    body: { channel: 'whatsapp', customer_name: 'سامر', discount_amount: 10000, items: [{ product_id: ctx.productId, size: 'L', quantity: 1, unit_price: 200000 }] },
  });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  assert.equal(res.data.sale.subtotal, 200000);
  assert.equal(res.data.sale.total_revenue, 190000);
  assert.equal(res.data.sale.profit, 40000);
  ctx.sale2Id = res.data.sale.id;
});

test('purchases are recorded per category and count as spending', async () => {
  const before = await call('GET', `/api/v1/admin/products/${ctx.productId}`, { token: adminToken });
  const res = await call('POST', '/api/v1/admin/purchases', {
    token: adminToken,
    body: {
      supplier: 'ورشة حلب',
      items: [
        { category_id: ctx.catId, quantity: 8, unit_cost: 140000 },
        { category_id: ctx.cat2Id, quantity: 2, unit_cost: 140000 },
      ],
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  assert.equal(res.data.purchase.total_cost, 1400000);
  assert.equal(res.data.purchase.items_count, 10);
  assert.deepEqual(res.data.purchase.categories.sort(), ['بناطلين', 'هوديز'].sort());
  assert.equal(res.data.purchase.items[0].line_total + res.data.purchase.items[1].line_total, 1400000);

  // Stock and cost price of products are not touched
  const after = await call('GET', `/api/v1/admin/products/${ctx.productId}`, { token: adminToken });
  assert.deepEqual(after.data.product.sizes, before.data.product.sizes);
  assert.equal(after.data.product.cost_price, before.data.product.cost_price);

  // Validation: category required, product-based lines rejected
  const bad = await call('POST', '/api/v1/admin/purchases', { token: adminToken, body: { items: [{ product_id: ctx.productId, size: 'M', quantity: 1, unit_cost: 1 }] } });
  assert.equal(bad.status, 400);
  const noCost = await call('POST', '/api/v1/admin/purchases', { token: adminToken, body: { items: [{ category_id: ctx.catId, quantity: 3 }] } });
  assert.equal(noCost.status, 400);
  const unknown = await call('POST', '/api/v1/admin/purchases', { token: adminToken, body: { items: [{ category_id: '00000000-0000-4000-8000-000000000000', quantity: 1, unit_cost: 1 }] } });
  assert.equal(unknown.status, 400);

  // List filtered by category
  const list = await call('GET', `/api/v1/admin/purchases?category_id=${ctx.cat2Id}`, { token: adminToken });
  assert.equal(list.data.meta.total, 1);
  assert.equal(list.data.totals.units, 10);
  assert.ok(list.data.data[0].categories.includes('بناطلين'));

  // A voided purchase leaves the totals
  const extra = await call('POST', '/api/v1/admin/purchases', { token: adminToken, body: { items: [{ category_id: ctx.catId, quantity: 1, unit_cost: 5000 }] } });
  const v = await call('POST', `/api/v1/admin/purchases/${extra.data.purchase.id}/void`, { token: adminToken });
  assert.equal(v.status, 200);
  assert.equal(v.data.purchase.status, 'void');
});

test('reports: summary, inventory, dashboard', async () => {
  const s = await call('GET', '/api/v1/admin/reports/summary', { token: adminToken });
  assert.equal(s.status, 200, JSON.stringify(s.data));
  assert.equal(s.data.sales.count, 2);
  assert.equal(s.data.sales.revenue, 850000);
  assert.equal(s.data.sales.cost_of_goods, 600000);
  assert.equal(s.data.sales.profit, 250000);
  assert.equal(s.data.purchases.total, 1400000);
  assert.equal(s.data.net_cash, -550000);
  assert.ok(s.data.series.length >= 1);
  assert.equal(s.data.top_products[0].quantity, 4);
  assert.equal(s.data.by_channel.length, 2);
  const hoodies = s.data.purchases_by_category.find((c) => c.name === 'هوديز');
  assert.equal(hoodies.units, 8);
  assert.equal(hoodies.total, 1120000);
  assert.equal(hoodies.average_unit_cost, 140000);

  const yearly = await call('GET', '/api/v1/admin/reports/summary?from=2026-01-01&to=2026-12-31', { token: adminToken });
  assert.equal(yearly.data.period.group_by, 'month');
  assert.equal(yearly.data.series.length, 12);

  const inv = await call('GET', '/api/v1/admin/reports/inventory', { token: adminToken });
  assert.equal(inv.status, 200);
  assert.ok(inv.data.total_units > 0);
  const dash = await call('GET', '/api/v1/admin/reports/dashboard', { token: adminToken });
  assert.equal(dash.status, 200);
  assert.equal(dash.data.today.sales.count, 2);
  assert.equal(dash.data.counts.new_orders, 1);
});

test('void sale returns stock and reopens the order request', async () => {
  const v = await call('POST', `/api/v1/admin/sales/${ctx.saleId}/void`, { token: adminToken });
  assert.equal(v.status, 200);
  assert.equal(v.data.sale.status, 'void');
  const p = await call('GET', `/api/v1/admin/products/${ctx.productId}`, { token: adminToken });
  assert.equal(p.data.product.sizes.find((s) => s.size === 'M').stock, 5);
  const o = await call('GET', `/api/v1/admin/order-requests/${ctx.orderId}`, { token: adminToken });
  assert.equal(o.data.order.status, 'contacted');
  const s = await call('GET', '/api/v1/admin/reports/summary', { token: adminToken });
  assert.equal(s.data.sales.count, 1);
  assert.equal((await call('POST', `/api/v1/admin/sales/${ctx.saleId}/void`, { token: adminToken })).status, 409);
});

test('stock quick edit and duplicate for another color', async () => {
  const adj = await call('PATCH', `/api/v1/admin/products/${ctx.productId}/sizes/M`, { token: adminToken, body: { adjust: -1 } });
  assert.equal(adj.data.product.sizes.find((s) => s.size === 'M').stock, 4);
  const neg = await call('PATCH', `/api/v1/admin/products/${ctx.productId}/sizes/M`, { token: adminToken, body: { adjust: -100 } });
  assert.equal(neg.status, 400);
  const dup = await call('POST', `/api/v1/admin/products/${ctx.productId}/duplicate`, { token: adminToken, body: { name_ar: 'هودي سادة أسود', name_en: 'Plain Hoodie Black' } });
  assert.equal(dup.status, 201);
  assert.equal(dup.data.product.status, 'draft');
  assert.equal(dup.data.product.total_stock, 0);
  assert.equal(dup.data.product.sizes.length, 2);
  assert.equal(dup.data.product.images.real, null);
});

test('category with products cannot be deleted', async () => {
  const del = await call('DELETE', `/api/v1/admin/categories/${ctx.catId}`, { token: adminToken });
  assert.equal(del.status, 409);
  assert.equal(del.data.error.code, 'CATEGORY_NOT_EMPTY');
});

test('users: list, disable, last admin protection', async () => {
  const list = await call('GET', '/api/v1/admin/users?role=customer', { token: adminToken });
  assert.equal(list.data.meta.total, 1);
  const customer = list.data.data[0];
  const dis = await call('PATCH', `/api/v1/admin/users/${customer.id}`, { token: adminToken, body: { is_active: false } });
  assert.equal(dis.data.user.is_active, false);
  assert.equal((await call('GET', '/api/v1/me', { token: ctx.customerToken })).status, 401, 'disabled user is locked out immediately');

  const admins = await call('GET', '/api/v1/admin/users?role=admin', { token: adminToken });
  const demote = await call('PATCH', `/api/v1/admin/users/${admins.data.data[0].id}`, { token: adminToken, body: { role: 'customer' } });
  assert.equal(demote.status, 400);
  assert.equal(demote.data.error.code, 'LAST_ADMIN');
});

test('settings exchange rate shows USD prices', async () => {
  await call('PATCH', '/api/v1/admin/settings', { token: adminToken, body: { usd_rate: 11000 } });
  const p = await call('GET', `/api/v1/products/${ctx.productId}`);
  assert.equal(p.data.data.price_usd, 20);
  const act = await call('GET', '/api/v1/admin/activity?action=sale', { token: adminToken });
  assert.ok(act.data.data.length >= 2);
});

test('products can come from a purchase batch (شروة)', async () => {
  const buy = await call('POST', '/api/v1/admin/purchases', {
    token: adminToken,
    body: { supplier: 'ورشة', items: [{ category_id: ctx.catId, quantity: 20, unit_cost: 130000 }, { category_id: ctx.cat2Id, quantity: 5, unit_cost: 60000 }] },
  });
  assert.equal(buy.status, 201);
  const hoodieLine = buy.data.purchase.items.find((i) => i.category_id === ctx.catId);
  const pantsLine = buy.data.purchase.items.find((i) => i.category_id === ctx.cat2Id);

  // Batches of the hoodies category
  const b1 = await call('GET', `/api/v1/admin/purchases/batches?category_id=${ctx.catId}`, { token: adminToken });
  assert.equal(b1.status, 200);
  const batch = b1.data.data.find((b) => b.purchase_item_id === hoodieLine.id);
  assert.equal(batch.remaining, 20);
  assert.equal(batch.unit_cost, 130000);

  // Create a product from the batch without a cost price: cost comes from the batch
  const p1 = await call('POST', '/api/v1/admin/products', {
    token: adminToken,
    body: { category_id: ctx.catId, name_ar: 'هودي من الشروة', price: 200000, purchase_item_id: hoodieLine.id, batch_quantity: 12, sizes: [{ size: 'M', stock: 6 }, { size: 'L', stock: 6 }] },
  });
  assert.equal(p1.status, 201, JSON.stringify(p1.data));
  assert.equal(p1.data.product.cost_price, 130000);
  assert.equal(p1.data.product.batch_quantity, 12);
  assert.equal(p1.data.product.batch.purchase_number, buy.data.purchase.number);
  assert.ok(!JSON.stringify((await call('GET', `/api/v1/products/${p1.data.product.id}`)).data).includes('batch'), 'no batch info for customers');

  const b2 = await call('GET', `/api/v1/admin/purchases/batches?category_id=${ctx.catId}`, { token: adminToken });
  assert.equal(b2.data.data.find((b) => b.purchase_item_id === hoodieLine.id).remaining, 8);

  // More than what's left → refused
  const tooMany = await call('POST', '/api/v1/admin/products', {
    token: adminToken,
    body: { category_id: ctx.catId, name_ar: 'هودي تاني', price: 200000, purchase_item_id: hoodieLine.id, batch_quantity: 9 },
  });
  assert.equal(tooMany.status, 409);
  assert.equal(tooMany.data.error.code, 'BATCH_QUANTITY_EXCEEDED');
  assert.equal(tooMany.data.error.details.remaining, 8);

  // Batch from another category → refused
  const wrongCat = await call('POST', '/api/v1/admin/products', {
    token: adminToken,
    body: { category_id: ctx.catId, name_ar: 'هودي غلط', cost_price: 1, price: 2, purchase_item_id: pantsLine.id },
  });
  assert.equal(wrongCat.status, 400);
  assert.equal(wrongCat.data.error.code, 'BATCH_CATEGORY_MISMATCH');

  // No batch and no cost → cost required
  const noCost = await call('POST', '/api/v1/admin/products', { token: adminToken, body: { category_id: ctx.catId, name_ar: 'x', price: 2 } });
  assert.equal(noCost.status, 400);

  // Editing the same product can keep its own 12 (not counted against itself)
  const edit = await call('PATCH', `/api/v1/admin/products/${p1.data.product.id}`, { token: adminToken, body: { batch_quantity: 20 } });
  assert.equal(edit.status, 200, JSON.stringify(edit.data));
  assert.equal(edit.data.product.batch_quantity, 20);
  const over = await call('PATCH', `/api/v1/admin/products/${p1.data.product.id}`, { token: adminToken, body: { batch_quantity: 21 } });
  assert.equal(over.status, 409);

  // Purchase details list the products of each batch
  const detail = await call('GET', `/api/v1/admin/purchases/${buy.data.purchase.id}`, { token: adminToken });
  const line = detail.data.purchase.items.find((i) => i.id === hoodieLine.id);
  assert.equal(line.allocated, 20);
  assert.equal(line.remaining, 0);
  assert.equal(line.products[0].name_ar, 'هودي من الشروة');

  // Unlinking frees the pieces
  const unlink = await call('PATCH', `/api/v1/admin/products/${p1.data.product.id}`, { token: adminToken, body: { purchase_item_id: null } });
  assert.equal(unlink.data.product.batch, null);
  assert.equal(unlink.data.product.batch_quantity, null);
  assert.equal(unlink.data.product.cost_price, 130000, 'cost stays as it was');
  const b3 = await call('GET', `/api/v1/admin/purchases/batches?category_id=${ctx.catId}&available=true`, { token: adminToken });
  assert.equal(b3.data.data.find((b) => b.purchase_item_id === hoodieLine.id).remaining, 20);

  // Duplicating keeps the batch link (pieces not set yet)
  await call('PATCH', `/api/v1/admin/products/${p1.data.product.id}`, { token: adminToken, body: { purchase_item_id: hoodieLine.id, batch_quantity: 5 } });
  const dup = await call('POST', `/api/v1/admin/products/${p1.data.product.id}/duplicate`, { token: adminToken, body: { name_ar: 'هودي من الشروة 2' } });
  assert.equal(dup.data.product.purchase_item_id, hoodieLine.id);
  assert.equal(dup.data.product.batch_quantity, null);
});

test('customer reviews: submit, moderate, show publicly', async () => {
  // Validation
  const bad = await call('POST', '/api/v1/reviews', { body: { customer_name: 'x', rating: 7, comment: '' } });
  assert.equal(bad.status, 400);
  assert.ok(bad.data.error.details.rating);
  assert.ok(bad.data.error.details.comment);

  // A visitor writes a review (with a real order number) → pending, not public yet
  const order = await call('GET', '/api/v1/admin/order-requests', { token: adminToken });
  const orderNumber = order.data.data[0].number;
  const r1 = await call('POST', '/api/v1/reviews', { body: { customer_name: 'سامي', rating: 5, comment: 'القماش ممتاز والتوصيل سريع', city: 'حمص', order_number: orderNumber } });
  assert.equal(r1.status, 201);
  assert.equal(r1.data.review.status, 'pending');
  assert.equal(r1.data.review.verified_order, true);
  const r2 = await call('POST', '/api/v1/reviews', { body: { customer_name: 'لين', rating: 3, comment: 'حلو بس المقاس كبير شوي', order_number: 999999 } });
  assert.equal(r2.data.review.verified_order, false);

  // A logged-in customer can skip the name
  const login = await call('POST', '/api/v1/auth/register', { body: { name: 'زبون', email: 'reviewer@saad.test', password: 'customer-123' } });
  const r3 = await call('POST', '/api/v1/reviews', { token: login.data.access_token, body: { rating: 4, comment: 'بنصح فيه' } });
  assert.equal(r3.status, 201);
  assert.equal(r3.data.review.customer_name, 'زبون');

  let pub = await call('GET', '/api/v1/reviews');
  assert.equal(pub.data.data.length, 0);
  assert.equal(pub.data.summary.count, 0);

  // Admin sees all three as pending, and the dashboard counts them
  const list = await call('GET', '/api/v1/admin/reviews?status=pending', { token: adminToken });
  assert.equal(list.data.counts.pending, 3);
  assert.equal(list.data.data.length, 3);
  const dash = await call('GET', '/api/v1/admin/reports/dashboard', { token: adminToken });
  assert.equal(dash.data.counts.pending_reviews, 3);

  // Approve two, feature one with a reply, hide the third
  const a1 = await call('PATCH', `/api/v1/admin/reviews/${r1.data.review.id}`, { token: adminToken, body: { status: 'approved' } });
  assert.ok(a1.data.review.approved_at);
  await call('PATCH', `/api/v1/admin/reviews/${r3.data.review.id}`, { token: adminToken, body: { status: 'approved', is_featured: true, admin_reply: 'تسلم! 🤍' } });
  await call('PATCH', `/api/v1/admin/reviews/${r2.data.review.id}`, { token: adminToken, body: { status: 'hidden' } });

  pub = await call('GET', '/api/v1/reviews');
  assert.equal(pub.data.data.length, 2);
  assert.equal(pub.data.data[0].id, r3.data.review.id, 'featured first');
  assert.equal(pub.data.data[0].admin_reply, 'تسلم! 🤍');
  assert.equal(pub.data.summary.count, 2);
  assert.equal(pub.data.summary.average, 4.5);
  assert.equal(pub.data.summary.distribution[5], 1);
  assert.equal(pub.data.data[0].user_id, undefined, 'no private fields in public data');
  assert.equal(pub.data.data[0].status, undefined);

  const five = await call('GET', '/api/v1/reviews?rating=5');
  assert.equal(five.data.data.length, 1);

  // Delete
  const del = await call('DELETE', `/api/v1/admin/reviews/${r2.data.review.id}`, { token: adminToken });
  assert.equal(del.status, 200);
  const after = await call('GET', '/api/v1/admin/reviews', { token: adminToken });
  assert.equal(after.data.meta.total, 2);

  // Customers cannot moderate
  const forbidden = await call('PATCH', `/api/v1/admin/reviews/${r1.data.review.id}`, { token: login.data.access_token, body: { status: 'hidden' } });
  assert.equal(forbidden.status, 403);
});

test('colors: products from the same batch are offered as colors of each other', async () => {
  const buy = await call('POST', '/api/v1/admin/purchases', { token: adminToken, body: { items: [{ category_id: ctx.catId, quantity: 30, unit_cost: 100000 }] } });
  const line = buy.data.purchase.items[0];
  const mk = (name_ar, extra = {}) =>
    call('POST', '/api/v1/admin/products', {
      token: adminToken,
      body: { category_id: ctx.catId, name_ar, price: 180000, purchase_item_id: line.id, batch_quantity: 5, sizes: [{ size: 'M', stock: 2 }], ...extra },
    });

  const bad = await mk('لون غلط', { color_hex: 'green' });
  assert.equal(bad.status, 400);
  assert.ok(bad.data.error.details.color_hex);

  const black = await mk('هودي سادة أسود', { color_name: 'أسود', color_hex: '#111111' });
  assert.equal(black.status, 201);
  assert.equal(black.data.product.color_hex, '#111111');
  const olive = await mk('هودي سادة زيتي', { color_name: 'زيتي', color_hex: '#4A5D3A', sizes: [{ size: 'M', stock: 0 }] });
  assert.equal(olive.data.product.color_hex, '#4a5d3a', 'hex is normalized');
  // A draft color is not offered
  await mk('هودي سادة بيج', { color_name: 'بيج', color_hex: '#d8c7a5', status: 'draft' });
  // Duplicate for another color keeps the batch and takes the new color
  const dup = await call('POST', `/api/v1/admin/products/${black.data.product.id}/duplicate`, { token: adminToken, body: { name_ar: 'هودي سادة كحلي', color_name: 'كحلي', color_hex: '#1f2a44' } });
  assert.equal(dup.data.product.purchase_item_id, line.id);
  assert.equal(dup.data.product.color_name, 'كحلي');
  assert.equal(dup.data.product.status, 'draft');
  await call('PATCH', `/api/v1/admin/products/${dup.data.product.id}`, { token: adminToken, body: { status: 'active' } });

  const page = await call('GET', `/api/v1/products/${black.data.product.slug}`);
  assert.equal(page.status, 200);
  const colors = page.data.data.colors;
  assert.deepEqual(colors.map((c) => c.color_name), ['أسود', 'زيتي', 'كحلي']);
  assert.equal(colors.find((c) => c.is_current).id, black.data.product.id);
  assert.equal(colors.find((c) => c.color_name === 'زيتي').in_stock, false);
  assert.deepEqual(page.data.data.color, { name: 'أسود', hex: '#111111' });
  assert.ok(!page.data.related.some((r) => colors.some((c) => c.id === r.id)), 'other colors are not repeated in related');
  assert.ok(!JSON.stringify(page.data).includes('cost'), 'no cost data');

  // The catalog list carries the colors too (for swatches on cards)
  const list = await call('GET', '/api/v1/products?limit=60');
  const card = list.data.data.find((p) => p.id === olive.data.product.id);
  assert.equal(card.colors.length, 3);
  assert.equal(card.colors.find((c) => c.is_current).id, olive.data.product.id);

  // A product without a batch has no color choices
  const solo = list.data.data.find((p) => p.id === ctx.productId);
  assert.deepEqual(solo?.colors ?? [], []);

  // Admin can list the colors of one batch
  const sameBatch = await call('GET', `/api/v1/admin/products?batch=${line.id}`, { token: adminToken });
  assert.equal(sameBatch.data.data.length, 4);

  // Clearing the color
  const cleared = await call('PATCH', `/api/v1/admin/products/${black.data.product.id}`, { token: adminToken, body: { color_name: '', color_hex: '' } });
  assert.equal(cleared.data.product.color_hex, null);
  assert.equal(cleared.data.product.color_name, null);
});

test('returns: back to stock or set aside as damaged, with refunds and net profit', async () => {
  const summary = async () => (await call('GET', '/api/v1/admin/reports/summary', { token: adminToken })).data;
  const stockOf = async (id) => {
    const p = await call('GET', `/api/v1/admin/products/${id}`, { token: adminToken });
    return Object.fromEntries(p.data.product.sizes.map((s) => [s.size, s.stock]));
  };
  const prod = await call('POST', '/api/v1/admin/products', {
    token: adminToken,
    body: { category_id: ctx.catId, name_ar: 'هودي للمرتجع', price: 300, cost_price: 100, sizes: [{ size: 'M', stock: 10 }, { size: 'L', stock: 5 }] },
  });
  const pid = prod.data.product.id;
  const sale = await call('POST', '/api/v1/admin/sales', {
    token: adminToken,
    body: { customer_name: 'زبون المرتجع', discount_amount: 100, items: [{ product_id: pid, size: 'M', quantity: 3 }, { product_id: pid, size: 'L', quantity: 2 }] },
  });
  assert.equal(sale.status, 201);
  const saleId = sale.data.sale.id;
  assert.equal(sale.data.sale.total_revenue, 1400);
  const lineM = sale.data.sale.items.find((i) => i.size === 'M');
  const lineL = sale.data.sale.items.find((i) => i.size === 'L');
  const before = await summary();

  // Too many pieces
  const tooMany = await call('POST', `/api/v1/admin/sales/${saleId}/returns`, { token: adminToken, body: { items: [{ sale_item_id: lineM.id, quantity: 4, condition: 'restock' }] } });
  assert.equal(tooMany.status, 400);
  assert.equal(tooMany.data.error.code, 'RETURN_QUANTITY_EXCEEDED');

  // 1 M back to stock + 1 L damaged. Refund defaults to the price paid after the sale discount: 600 × 1400/1500 = 560
  const ret = await call('POST', `/api/v1/admin/sales/${saleId}/returns`, {
    token: adminToken,
    body: { reason: 'المقاس ما ناسب', items: [{ sale_item_id: lineM.id, quantity: 1, condition: 'restock' }, { sale_item_id: lineL.id, quantity: 1, condition: 'damaged' }] },
  });
  assert.equal(ret.status, 201);
  assert.equal(ret.data.return.refund_amount, 560);
  assert.equal(ret.data.return.restocked_cost, 100);
  assert.equal(ret.data.return.profit_impact, -460);
  assert.deepEqual(await stockOf(pid), { M: 8, L: 3 }, 'restocked M, damaged L stays out');

  const s1 = ret.data.sale;
  assert.equal(s1.returned_count, 2);
  assert.equal(s1.refunded_amount, 560);
  assert.equal(s1.net_revenue, 840);
  assert.equal(s1.return_status, 'partial');
  assert.equal(s1.items.find((i) => i.size === 'M').returnable_quantity, 2);
  assert.equal(s1.returns.length, 1);

  // A sale with returns can't be voided directly
  const voidSale = await call('POST', `/api/v1/admin/sales/${saleId}/void`, { token: adminToken });
  assert.equal(voidSale.status, 409);
  assert.equal(voidSale.data.error.code, 'HAS_RETURNS');

  // Reports: refunds come off revenue; profit loses the refund but gets back the restocked piece's cost
  let after = await summary();
  assert.equal(after.returns.refunds - before.returns.refunds, 560);
  assert.equal(Math.round(before.net.revenue - after.net.revenue), 560);
  assert.equal(Math.round(before.net.profit - after.net.profit), 460);
  assert.equal(after.returns.damaged_items - before.returns.damaged_items, 1);

  // The damaged L is in the damaged list, set aside
  let dmg = await call('GET', '/api/v1/admin/damaged?status=pending', { token: adminToken });
  const fromReturn = dmg.data.data.find((d) => d.product_id === pid && d.source === 'return');
  assert.ok(fromReturn);
  assert.equal(fromReturn.size, 'L');
  assert.equal(fromReturn.sale_number, sale.data.sale.number);
  assert.equal(fromReturn.reason, 'المقاس ما ناسب');

  // Damaged straight from stock: 2 M (loss at cost)
  const over = await call('POST', '/api/v1/admin/damaged', { token: adminToken, body: { product_id: pid, size: 'M', quantity: 99 } });
  assert.equal(over.status, 409);
  const fromStock = await call('POST', '/api/v1/admin/damaged', { token: adminToken, body: { product_id: pid, size: 'M', quantity: 2, reason: 'خيط مفلوت' } });
  assert.equal(fromStock.status, 201);
  assert.equal(fromStock.data.damaged.total_cost, 200);
  assert.deepEqual(await stockOf(pid), { M: 6, L: 3 });
  const afterStockDamage = await summary();
  assert.equal(Math.round(after.net.profit - afterStockDamage.net.profit), 200);

  // Repair the returned L → back into stock, its cost is recovered
  const repaired = await call('PATCH', `/api/v1/admin/damaged/${fromReturn.id}`, { token: adminToken, body: { status: 'repaired', notes: 'تخيّط' } });
  assert.equal(repaired.data.damaged.status, 'repaired');
  assert.deepEqual(await stockOf(pid), { M: 6, L: 4 });
  after = await summary();
  assert.equal(Math.round(after.net.profit - afterStockDamage.net.profit), 100);
  const again = await call('PATCH', `/api/v1/admin/damaged/${fromReturn.id}`, { token: adminToken, body: { status: 'disposed' } });
  assert.equal(again.status, 409, 'repaired pieces are final');

  // Dispose the stock damage, then undo
  const disposed = await call('PATCH', `/api/v1/admin/damaged/${fromStock.data.damaged.id}`, { token: adminToken, body: { status: 'disposed' } });
  assert.equal(disposed.data.damaged.status, 'disposed');
  const undo = await call('PATCH', `/api/v1/admin/damaged/${fromStock.data.damaged.id}`, { token: adminToken, body: { status: 'pending' } });
  assert.equal(undo.data.damaged.status, 'pending');
  dmg = await call('GET', '/api/v1/admin/damaged', { token: adminToken });
  assert.ok(dmg.data.summary.pending.units >= 2);

  // Voiding the first return is blocked: one of its damaged pieces was already repaired
  const blocked = await call('POST', `/api/v1/admin/returns/${ret.data.return.id}/void`, { token: adminToken });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.error.code, 'DAMAGED_RESOLVED');

  // Refund can't exceed what's left of the sale (1400 − 560 = 840)
  const bigRefund = await call('POST', `/api/v1/admin/sales/${saleId}/returns`, { token: adminToken, body: { refund_amount: 900, items: [{ sale_item_id: lineM.id, quantity: 1, condition: 'restock' }] } });
  assert.equal(bigRefund.status, 400);

  // A second return with a custom refund, then void it → stock and refund go back
  const ret2 = await call('POST', `/api/v1/admin/sales/${saleId}/returns`, { token: adminToken, body: { refund_amount: 200, items: [{ sale_item_id: lineM.id, quantity: 2, condition: 'restock' }] } });
  assert.equal(ret2.data.return.refund_amount, 200);
  assert.deepEqual(await stockOf(pid), { M: 8, L: 4 });
  const list = await call('GET', `/api/v1/admin/returns?search=${sale.data.sale.number}`, { token: adminToken });
  assert.equal(list.data.data.length, 2);
  assert.equal(list.data.totals.refunds, 760);
  const voided = await call('POST', `/api/v1/admin/returns/${ret2.data.return.id}/void`, { token: adminToken });
  assert.equal(voided.data.return.status, 'void');
  assert.deepEqual(await stockOf(pid), { M: 6, L: 4 });
  const saleNow = await call('GET', `/api/v1/admin/sales/${saleId}`, { token: adminToken });
  assert.equal(saleNow.data.sale.refunded_amount, 560);
  assert.equal(saleNow.data.sale.items.find((i) => i.size === 'M').returnable_quantity, 2);

  // Dashboard counter of pieces set aside
  const dash = await call('GET', '/api/v1/admin/reports/dashboard', { token: adminToken });
  assert.ok(dash.data.counts.damaged_pending >= 2);
  // Sales list shows the refund on the row and in totals
  const sales = await call('GET', `/api/v1/admin/sales?search=${sale.data.sale.number}`, { token: adminToken });
  assert.equal(sales.data.data[0].refunded_amount, 560);
  assert.equal(sales.data.data[0].return_status, 'partial');
  assert.equal(sales.data.totals.refunds, 560);
});

test('batch report: capital, sold pieces, pieces to break even, profit after capital', async () => {
  const cat = await call('POST', '/api/v1/admin/categories', { token: adminToken, body: { name_ar: 'فئة تقرير الشروات' } });
  const catId = cat.data.category.id;
  const buy = await call('POST', '/api/v1/admin/purchases', { token: adminToken, body: { supplier: 'ورشة التقرير', items: [{ category_id: catId, quantity: 10, unit_cost: 100 }] } });
  const line = buy.data.purchase.items[0];
  const mk = (name_ar, price, stock) =>
    call('POST', '/api/v1/admin/products', { token: adminToken, body: { category_id: catId, name_ar, price, purchase_item_id: line.id, batch_quantity: 5, sizes: [{ size: 'M', stock }] } });
  const a = (await mk('تقرير أسود', 300, 4)).data.product;
  const b = (await mk('تقرير بيج', 250, 5)).data.product;
  const report = async () => (await call('GET', `/api/v1/admin/reports/batches?category_id=${catId}`, { token: adminToken })).data;

  let r = await report();
  let x = r.data[0];
  assert.equal(r.data.length, 1);
  assert.equal(x.capital, 1000);
  assert.equal(x.sold_units, 0);
  assert.equal(x.to_recover, 1000);
  assert.equal(x.pieces_to_break_even, Math.ceil(1000 / ((4 * 300 + 5 * 250) / 9)));
  assert.equal(x.products.length, 2);

  // Sale with a discount: 2 × 300 + 1 × 250 − 50 = 800 actually paid
  const sale = await call('POST', '/api/v1/admin/sales', { token: adminToken, body: { discount_amount: 50, items: [{ product_id: a.id, size: 'M', quantity: 2 }, { product_id: b.id, size: 'M', quantity: 1 }] } });
  x = (await report()).data[0];
  assert.equal(x.sold_units, 3);
  assert.equal(x.revenue, 800);
  assert.equal(x.to_recover, 200);
  assert.equal(x.recovered_percent, 80);
  assert.equal(x.pieces_to_break_even, 1, 'one more piece at ~267 covers the last 200');
  assert.equal(x.break_even_reached, false);
  assert.equal(x.cash_position, -200);

  // A returned piece takes its refund back off (300 × 800/850 = 282.35)
  const lineA = sale.data.sale.items.find((i) => i.product_id === a.id);
  await call('POST', `/api/v1/admin/sales/${sale.data.sale.id}/returns`, { token: adminToken, body: { items: [{ sale_item_id: lineA.id, quantity: 1, condition: 'restock' }] } });
  x = (await report()).data[0];
  assert.equal(x.sold_units, 2);
  assert.equal(x.returned_units, 1);
  assert.equal(x.revenue, 517.65);
  assert.equal(x.pieces_to_break_even, 2);
  assert.equal(x.products.find((p) => p.id === a.id).sold, 1);

  // Sell 4 more beige pieces → capital is back, the rest is profit
  await call('POST', '/api/v1/admin/sales', { token: adminToken, body: { items: [{ product_id: b.id, size: 'M', quantity: 4 }] } });
  r = await report();
  x = r.data[0];
  assert.equal(x.sold_units, 6);
  assert.equal(x.revenue, 1517.65);
  assert.equal(x.break_even_reached, true);
  assert.equal(x.pieces_to_break_even, 0);
  assert.equal(x.profit_after_capital, 517.65);
  assert.equal(x.profit_pieces, 2);
  assert.equal(x.gross_profit, 917.65, 'money in − cost of the 6 pieces sold');
  assert.equal(x.stock_units, 3);
  assert.equal(x.projected_profit, 517.65 + 3 * 300);
  assert.equal(r.totals.recovered_batches, 1);

  const open = await call('GET', `/api/v1/admin/reports/batches?category_id=${catId}&status=open`, { token: adminToken });
  assert.equal(open.data.data.length, 0);
  const bySupplier = await call('GET', '/api/v1/admin/reports/batches?search=ورشة التقرير', { token: adminToken });
  assert.equal(bySupplier.data.data.length, 1);
});
