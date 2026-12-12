// OpenAPI 3 description of the API, served at /docs (Swagger UI) and /docs.json.
const SIZES = ['S', 'M', 'L', 'XL', 'XXL', 'XXXL'];

const p = (name, where = 'query', schema = { type: 'string' }, description, required = false) => ({ name, in: where, schema, description, required: where === 'path' || required });
const idPath = p('id', 'path', { type: 'string', format: 'uuid' });
const page = [p('page', 'query', { type: 'integer', default: 1 }), p('limit', 'query', { type: 'integer', default: 20, maximum: 100 })];
const range = [p('from', 'query', { type: 'string', format: 'date' }, 'YYYY-MM-DD'), p('to', 'query', { type: 'string', format: 'date' }, 'YYYY-MM-DD')];
const lang = p('lang', 'query', { type: 'string', enum: ['ar', 'en'] }, 'لغة الأسماء والوصف (الافتراضي عربي، أو حسب Accept-Language)');
const cartToken = p('X-Cart-Token', 'header', { type: 'string' }, 'للزائر فقط: الرمز اللي رجع من أول استدعاء للسلة. خزّنه بالجهاز وابعته بكل طلبات السلة.');
const json = (schema) => ({ required: true, content: { 'application/json': { schema } } });
const multipart = { required: true, content: { 'multipart/form-data': { schema: { type: 'object', required: ['image'], properties: { image: { type: 'string', format: 'binary' } } } } } };
const ok = (description = 'OK') => ({ 200: { description } });
const created = (description = 'Created') => ({ 201: { description } });
const admin = [{ bearer: [] }];
const user = [{ bearer: [] }];
const optionalUser = [{}, { bearer: [] }];

const op = (tag, summary, extra = {}) => ({ tags: [tag], summary, responses: ok(), ...extra });

const ProductInput = {
  type: 'object',
  required: ['category_id', 'name_ar', 'cost_price', 'price'],
  properties: {
    category_id: { type: 'string', format: 'uuid', description: 'الفئة' },
    name_ar: { type: 'string', example: 'هودي سادة بيج' },
    name_en: { type: 'string', nullable: true, example: 'Plain Hoodie Beige' },
    description_ar: { type: 'string', nullable: true },
    description_en: { type: 'string', nullable: true },
    cost_price: { type: 'number', description: 'سعر التكلفة (ل.س) — لا يظهر للزبون أبداً', example: 150000 },
    price: { type: 'number', description: 'سعر المبيع الحالي (السعر الجديد)', example: 220000 },
    old_price: { type: 'number', nullable: true, description: 'السعر القديم قبل الخصم (اختياري، لازم يكون أكبر من price). نسبة الخصم بتنحسب تلقائياً لأقرب رقم صحيح', example: 275000 },
    sizes: {
      type: 'array',
      description: 'المقاسات المتوفرة مع العدد. إرسالها بالتعديل بيستبدل كل القائمة',
      items: { type: 'object', required: ['size', 'stock'], properties: { size: { type: 'string', enum: SIZES }, stock: { type: 'integer', minimum: 0 } } },
      example: [{ size: 'M', stock: 5 }, { size: 'L', stock: 8 }, { size: 'XL', stock: 3 }],
    },
    status: { type: 'string', enum: ['active', 'draft'], default: 'active' },
    is_featured: { type: 'boolean', default: false },
    purchase_item_id: { type: 'string', format: 'uuid', nullable: true, description: 'الشروة (سطر شراء من نفس الفئة). إذا ما بعتت cost_price بيتعبّى من تكلفة القطعة بالشروة' },
    batch_quantity: { type: 'integer', nullable: true, description: 'كم قطعة من هالمنتج من الشروة. ما بيصير أكثر من المتبقي فيها', example: 12 },
    color_name: { type: 'string', nullable: true, description: 'اسم اللون اللي بيشوفه الزبون', example: 'زيتي' },
    color_hex: { type: 'string', nullable: true, description: 'لون الدائرة بصفحة المنتج (#RRGGBB)', example: '#4a5d3a' },
  },
};

const SaleItem = {
  type: 'object',
  required: ['product_id', 'size', 'quantity'],
  properties: {
    product_id: { type: 'string', format: 'uuid' },
    size: { type: 'string', enum: SIZES },
    quantity: { type: 'integer', minimum: 1 },
    unit_price: { type: 'number', description: 'سعر بيع القطعة الفعلي. فاضي = السعر الحالي للمنتج' },
  },
};

export const openapi = {
  openapi: '3.0.3',
  info: {
    title: 'SAAD (صاد) Store API',
    version: '1.0.0',
    description: [
      'كل المبالغ بالليرة السورية (SYP). الحقول `*_usd` بتنحسب من سعر الصرف بالإعدادات.',
      '',
      '**الدخول:** `POST /auth/login` بيرجع `access_token` (ساعة) و `refresh_token` (30 يوم). ابعت `Authorization: Bearer <access_token>`، ولما يرجع `401 TOKEN_EXPIRED` استدعي `/auth/refresh`.',
      '',
      '**الأخطاء:** دائماً بالشكل `{ "error": { "code", "message", "details" } }` والرسالة بالعربي جاهزة للعرض.',
      '',
      '**سلة الزائر:** أول طلب للسلة بيرجع `cart_token` (وبالهيدر `X-Cart-Token`). خزّنه وابعته بالهيدر `X-Cart-Token`. إذا سجّل الزبون دخول وابعتت نفس الهيدر مع login/register، بتندمج السلة بحسابه.',
    ].join('\n'),
  },
  servers: [{ url: '/api/v1' }],
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
  tags: [
    { name: 'Auth', description: 'تسجيل ودخول (أدمن وزبائن)' },
    { name: 'Catalog', description: 'تطبيق الزبون — عرض المنتجات (بدون سعر التكلفة)' },
    { name: 'Cart', description: 'تطبيق الزبون — السلة وإرسال الطلب' },
    { name: 'Me', description: 'حساب الزبون' },
    { name: 'Reviews', description: 'آراء العملاء — كتابة رأي وتقييم بالنجوم، وعرض الآراء المعتمدة' },
    { name: 'Admin · Dashboard', description: 'الملخصات والتقارير' },
    { name: 'Admin · Users' },
    { name: 'Admin · Categories' },
    { name: 'Admin · Products' },
    { name: 'Admin · Order requests', description: 'الطلبات الواردة من التطبيق' },
    { name: 'Admin · Sales', description: 'المبيعات (بتنسجل يدوياً)' },
    { name: 'Admin · Returns', description: 'المرتجعات والمعطوب: المرتجع بيرجع للمخزن، والمعطوب بينحط على جنب' },
    { name: 'Admin · Purchases', description: 'شراء البضاعة حسب الفئة (مصاريف، ما بيغيّر مخزون المنتجات)' },
    { name: 'Admin · Reviews', description: 'مراجعة آراء العملاء: اعتماد، إخفاء، تثبيت، رد' },
    { name: 'Admin · Settings' },
  ],
  paths: {
    // ---------- Auth ----------
    '/auth/register': { post: op('Auth', 'تسجيل زبون جديد', { parameters: [cartToken], requestBody: json({ type: 'object', required: ['name', 'email', 'password'], properties: { name: { type: 'string' }, email: { type: 'string', format: 'email' }, password: { type: 'string', minLength: 8 }, phone: { type: 'string' } } }), responses: created() }) },
    '/auth/login': { post: op('Auth', 'تسجيل الدخول', { parameters: [cartToken], requestBody: json({ type: 'object', required: ['email', 'password'], properties: { email: { type: 'string', example: 'admin@saad.com' }, password: { type: 'string' } } }) }) },
    '/auth/refresh': { post: op('Auth', 'تجديد الجلسة', { requestBody: json({ type: 'object', required: ['refresh_token'], properties: { refresh_token: { type: 'string' } } }) }) },
    '/auth/logout': { post: op('Auth', 'تسجيل الخروج', { requestBody: json({ type: 'object', properties: { refresh_token: { type: 'string' } } }) }) },
    '/auth/logout-all': { post: op('Auth', 'تسجيل الخروج من كل الأجهزة', { security: user }) },

    // ---------- Catalog ----------
    '/reviews': {
      get: op('Reviews', 'الآراء المعتمدة (المثبّتة أولاً) مع متوسط التقييم وتوزيع النجوم', {
        parameters: [...page.map((x) => (x.name === 'limit' ? { ...x, schema: { type: 'integer', default: 12, maximum: 50 } } : x)), p('rating', 'query', { type: 'integer', minimum: 1, maximum: 5 }, 'عدد نجوم معيّن')],
      }),
      post: op('Reviews', 'كتابة رأي وتقييم (بدون حساب)', {
        description: 'الرأي بينحفظ بحالة `pending` وما بيظهر إلا بعد ما الأدمن يعتمده. الحد: 5 آراء بالساعة لكل جهاز. إذا الزبون مسجّل دخول، `customer_name` اختياري.',
        parameters: [{ name: 'Authorization', in: 'header', required: false, schema: { type: 'string' }, description: 'اختياري' }],
        requestBody: json({ type: 'object', required: ['customer_name', 'rating', 'comment'], properties: { customer_name: { type: 'string', example: 'سامي' }, rating: { type: 'integer', minimum: 1, maximum: 5, example: 5 }, comment: { type: 'string', example: 'القماش ممتاز والتوصيل سريع' }, city: { type: 'string', example: 'حمص' }, order_number: { type: 'integer', example: 1034, description: 'اختياري — إذا صحيح بيطلع "طلب مؤكد"' } } }),
        responses: created(),
      }),
    },
    '/settings': { get: op('Catalog', 'معلومات المتجر، سعر الصرف، قائمة المقاسات') },
    '/categories': { get: op('Catalog', 'الفئات الظاهرة مع عدد المنتجات', { parameters: [lang] }) },
    '/products': {
      get: op('Catalog', 'المنتجات مع فلترة وبحث وترتيب وصفحات', {
        description: 'المنتجات اللي خلصت كميتها بتضل ظاهرة مع `in_stock: false` (نفدت الكمية) وبتجي بآخر القائمة.',
        parameters: [
          ...page.map((x) => (x.name === 'limit' ? { ...x, schema: { type: 'integer', default: 12, maximum: 60 } } : x)),
          p('search', 'query', { type: 'string' }, 'بحث بالاسم والوصف والفئة'),
          p('category', 'query', { type: 'string' }, 'slug أو id الفئة'),
          p('sizes', 'query', { type: 'string' }, 'مقاسات مفصولة بفاصلة، مثلاً M,L (المتوفر منها فقط)'),
          p('min_price', 'query', { type: 'number' }),
          p('max_price', 'query', { type: 'number' }),
          p('in_stock', 'query', { type: 'boolean' }, 'true = المتوفر فقط'),
          p('on_sale', 'query', { type: 'boolean' }, 'true = اللي عليها خصم فقط'),
          p('featured', 'query', { type: 'boolean' }),
          p('sort', 'query', { type: 'string', enum: ['newest', 'oldest', 'price_asc', 'price_desc', 'discount', 'best_selling', 'name'], default: 'newest' }),
          lang,
        ],
      }),
    },
    '/products/filters': { get: op('Catalog', 'خيارات لوحة الفلترة (نطاق السعر، المقاسات المتوفرة)', { parameters: [p('category'), p('search')] }) },
    '/products/{idOrSlug}': {
      get: op('Catalog', 'صفحة المنتج + ألوانه + منتجات مشابهة', {
        description: '`data.colors` = كل المنتجات المنشورة من نفس الشروة (نفس الموديل بألوان تانية)، مع المنتج نفسه (`is_current: true`). إذا الموديل إله لون واحد بتكون فاضية. نفس الحقل موجود بقائمة `/products` لتعرض دوائر الألوان على الكروت. الألوان التانية ما بتتكرر بـ `related`.',
        parameters: [p('idOrSlug', 'path'), lang],
      }),
    },

    // ---------- Cart ----------
    '/cart': {
      get: op('Cart', 'عرض السلة', { security: optionalUser, parameters: [cartToken, lang] }),
      delete: op('Cart', 'تفريغ السلة', { security: optionalUser, parameters: [cartToken] }),
    },
    '/cart/items': {
      post: op('Cart', 'إضافة منتج للسلة', {
        security: optionalUser,
        parameters: [cartToken],
        requestBody: json({ type: 'object', required: ['product_id', 'size'], properties: { product_id: { type: 'string', format: 'uuid' }, size: { type: 'string', enum: SIZES }, quantity: { type: 'integer', default: 1 } } }),
        responses: { 201: { description: 'السلة كاملة بعد الإضافة' }, 409: { description: 'INSUFFICIENT_STOCK' } },
      }),
    },
    '/cart/items/{itemId}': {
      patch: op('Cart', 'تعديل الكمية أو المقاس', { security: optionalUser, parameters: [p('itemId', 'path'), cartToken], requestBody: json({ type: 'object', properties: { quantity: { type: 'integer' }, size: { type: 'string', enum: SIZES } } }) }),
      delete: op('Cart', 'حذف منتج من السلة', { security: optionalUser, parameters: [p('itemId', 'path'), cartToken] }),
    },
    '/cart/checkout': {
      post: op('Cart', 'إرسال الطلب للمتجر (الدفع عند الاستلام)', {
        description: 'بيحوّل السلة لطلب بحالة "جديد" ويفرّغ السلة. الزائر لازم يبعت الاسم والموبايل؛ الزبون المسجّل بتنأخذ بياناته تلقائياً إذا ما بعتها.',
        security: optionalUser,
        parameters: [cartToken],
        requestBody: json({ type: 'object', properties: { customer_name: { type: 'string' }, phone: { type: 'string', example: '0944123456' }, governorate: { type: 'string', example: 'حمص' }, address: { type: 'string' }, notes: { type: 'string' } } }),
        responses: created('الطلب'),
      }),
    },

    // ---------- Me ----------
    '/me': {
      get: op('Me', 'بيانات حسابي', { security: user }),
      patch: op('Me', 'تعديل الاسم والموبايل', { security: user, requestBody: json({ type: 'object', properties: { name: { type: 'string' }, phone: { type: 'string' } } }) }),
    },
    '/me/password': { post: op('Me', 'تغيير كلمة السر', { security: user, requestBody: json({ type: 'object', required: ['current_password', 'new_password'], properties: { current_password: { type: 'string' }, new_password: { type: 'string' } } }) }) },
    '/me/orders': { get: op('Me', 'طلباتي', { security: user, parameters: page }) },

    // ---------- Admin: dashboard & reports ----------
    '/admin/reports/dashboard': { get: op('Admin · Dashboard', 'أرقام الصفحة الرئيسية: مبيعات وربح اليوم والشهر، طلبات جديدة، نواقص', { security: admin }) },
    '/admin/reports/summary': {
      get: op('Admin · Dashboard', 'ملخص المبيعات والشراء والربح لفترة', {
        description: 'الافتراضي: الشهر الحالي. بيرجع المجاميع، مقارنة بالفترة السابقة، سلسلة يومية/شهرية للرسوم البيانية، حسب القناة، أكثر المنتجات مبيعاً، وحسب الفئة.',
        security: admin,
        parameters: [...range, p('group_by', 'query', { type: 'string', enum: ['day', 'month'] })],
      }),
    },
    '/admin/reports/batches': {
      get: op('Admin · Reports', 'تقرير الشروات: رأس المال، المباع، الباقي لتحقيق رأس المال، والربح', {
        security: admin,
        description:
          'لكل شروة: `capital` = الكمية × سعر القطعة. `revenue` = المصاري اللي رجعت من بيع منتجات الشروة (بعد الخصم والمرتجعات). `pieces_to_break_even` = كم قطعة لازم تنباع لنرجّع رأس المال (بسعر المخزون الحالي). `profit_after_capital` = اللي فوق رأس المال، و`profit_pieces` = تقريباً كم قطعة منها ربح صافي. `gross_profit` = المصاري ناقص تكلفة القطع المباعة. `projected_profit` = الربح إذا انباع كل المخزون بالأسعار الحالية.',
        parameters: [p('category_id', 'query', { type: 'string', format: 'uuid' }), p('status', 'query', { type: 'string', enum: ['open', 'recovered'] }, 'open = لسا ما رجع رأس مالها'), p('search', 'query', { type: 'string' }, 'المورد، رقم الشراء، الفئة أو المنتج')],
      }),
    },
    '/admin/reports/inventory': { get: op('Admin · Dashboard', 'المخزون: عدد القطع، قيمته بالتكلفة وبسعر البيع، النواقص', { security: admin }) },
    '/admin/activity': { get: op('Admin · Dashboard', 'سجل النشاطات', { security: admin, parameters: [...page, p('user_id'), p('action', 'query', { type: 'string' }, 'مثلاً product. أو sale.create'), p('entity_type'), p('entity_id'), ...range] }) },

    // ---------- Admin: users ----------
    '/admin/users': {
      get: op('Admin · Users', 'المستخدمين', { security: admin, parameters: [...page, p('search'), p('role', 'query', { type: 'string', enum: ['admin', 'customer'] }), p('is_active', 'query', { type: 'boolean' }), p('sort', 'query', { type: 'string', enum: ['newest', 'oldest', 'name', 'last_login'] })] }),
      post: op('Admin · Users', 'إضافة مستخدم', { security: admin, requestBody: json({ type: 'object', required: ['name', 'email', 'password'], properties: { name: { type: 'string' }, email: { type: 'string' }, password: { type: 'string' }, phone: { type: 'string' }, role: { type: 'string', enum: ['admin', 'customer'] }, is_active: { type: 'boolean' } } }), responses: created() }),
    },
    '/admin/users/{id}': {
      get: op('Admin · Users', 'مستخدم مع آخر طلباته', { security: admin, parameters: [idPath] }),
      patch: op('Admin · Users', 'تعديل / تعطيل / تغيير الدور / إعادة تعيين كلمة السر', { security: admin, parameters: [idPath], requestBody: json({ type: 'object', properties: { name: { type: 'string' }, email: { type: 'string' }, phone: { type: 'string' }, role: { type: 'string', enum: ['admin', 'customer'] }, is_active: { type: 'boolean' }, password: { type: 'string' } } }) }),
      delete: op('Admin · Users', 'حذف مستخدم', { security: admin, parameters: [idPath] }),
    },

    // ---------- Admin: categories ----------
    '/admin/categories': {
      get: op('Admin · Categories', 'كل الفئات مع عدد المنتجات والقطع', { security: admin }),
      post: op('Admin · Categories', 'إضافة فئة', { security: admin, requestBody: json({ type: 'object', required: ['name_ar'], properties: { name_ar: { type: 'string', example: 'هوديز' }, name_en: { type: 'string', example: 'Hoodies' }, sort_order: { type: 'integer' }, is_active: { type: 'boolean' } } }), responses: created() }),
    },
    '/admin/categories/reorder': { put: op('Admin · Categories', 'ترتيب الفئات', { security: admin, requestBody: json({ type: 'object', properties: { ids: { type: 'array', items: { type: 'string', format: 'uuid' } } } }) }) },
    '/admin/categories/{id}': {
      get: op('Admin · Categories', 'فئة', { security: admin, parameters: [idPath] }),
      patch: op('Admin · Categories', 'تعديل فئة', { security: admin, parameters: [idPath], requestBody: json({ type: 'object', properties: { name_ar: { type: 'string' }, name_en: { type: 'string' }, sort_order: { type: 'integer' }, is_active: { type: 'boolean' } } }) }),
      delete: op('Admin · Categories', 'حذف فئة (فقط إذا فاضية)', { security: admin, parameters: [idPath] }),
    },
    '/admin/categories/{id}/image': {
      put: op('Admin · Categories', 'رفع صورة الفئة', { security: admin, parameters: [idPath], requestBody: multipart }),
      delete: op('Admin · Categories', 'حذف صورة الفئة', { security: admin, parameters: [idPath] }),
    },

    // ---------- Admin: products ----------
    '/admin/products': {
      get: op('Admin · Products', 'المنتجات مع التكلفة والمخزون والربح', { security: admin, parameters: [...page, p('search'), p('category', 'query', { type: 'string', format: 'uuid' }), p('status', 'query', { type: 'string', enum: ['active', 'draft'] }), p('stock', 'query', { type: 'string', enum: ['in_stock', 'out_of_stock', 'low_stock'] }), p('featured', 'query', { type: 'boolean' }), p('on_sale', 'query', { type: 'boolean' }), p('sort', 'query', { type: 'string', enum: ['newest', 'oldest', 'name', 'price_asc', 'price_desc', 'stock_asc', 'stock_desc', 'margin_desc'] })] }),
      post: op('Admin · Products', 'إضافة منتج', { description: 'بعد الإضافة ارفع الصورتين بـ PUT /admin/products/{id}/images/real و /images/ai', security: admin, requestBody: json(ProductInput), responses: created() }),
    },
    '/admin/products/{id}': {
      get: op('Admin · Products', 'منتج', { security: admin, parameters: [idPath] }),
      patch: op('Admin · Products', 'تعديل منتج (أي حقل)', { security: admin, parameters: [idPath], requestBody: json({ ...ProductInput, required: [] }) }),
      delete: op('Admin · Products', 'حذف منتج (المبيعات القديمة بتضل محفوظة)', { security: admin, parameters: [idPath] }),
    },
    '/admin/products/{id}/images/{kind}': {
      put: op('Admin · Products', 'رفع صورة: real = الحقيقية، ai = صورة الـ AI', { security: admin, parameters: [idPath, p('kind', 'path', { type: 'string', enum: ['real', 'ai'] })], requestBody: multipart }),
      delete: op('Admin · Products', 'حذف صورة', { security: admin, parameters: [idPath, p('kind', 'path', { type: 'string', enum: ['real', 'ai'] })] }),
    },
    '/admin/products/{id}/sizes/{size}': {
      patch: op('Admin · Products', 'تعديل سريع لعدد مقاس', { description: '`{ "stock": 10 }` لتحديد العدد، أو `{ "adjust": -2 }` للزيادة/النقص', security: admin, parameters: [idPath, p('size', 'path', { type: 'string', enum: SIZES })], requestBody: json({ type: 'object', properties: { stock: { type: 'integer' }, adjust: { type: 'integer' } } }) }),
      delete: op('Admin · Products', 'إزالة مقاس من المنتج', { security: admin, parameters: [idPath, p('size', 'path', { type: 'string', enum: SIZES })] }),
    },
    '/admin/products/{id}/duplicate': { post: op('Admin · Products', 'نسخ منتج (لإضافة نفس الموديل بلون تاني)', { description: 'بينسخ النصوص والأسعار والفئة والشروة والمقاسات (العدد = 0) كمسودة، بدون الصور. ابعت اسم ولون النسخة الجديدة.', security: admin, parameters: [idPath], requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { name_ar: { type: 'string', example: 'هودي سادة أسود' }, name_en: { type: 'string' }, color_name: { type: 'string', example: 'أسود' }, color_hex: { type: 'string', example: '#111111' } } } } } }, responses: created() }) },

    // ---------- Admin: order requests ----------
    '/admin/order-requests': { get: op('Admin · Order requests', 'الطلبات الواردة من التطبيق', { security: admin, parameters: [...page, p('status', 'query', { type: 'string', enum: ['new', 'contacted', 'converted', 'cancelled'] }), p('search'), ...range] }) },
    '/admin/order-requests/{id}': {
      get: op('Admin · Order requests', 'تفاصيل طلب مع المخزون الحالي لكل قطعة', { security: admin, parameters: [idPath] }),
      patch: op('Admin · Order requests', 'تغيير الحالة / ملاحظات', { security: admin, parameters: [idPath], requestBody: json({ type: 'object', properties: { status: { type: 'string', enum: ['new', 'contacted', 'cancelled'] }, admin_notes: { type: 'string' } } }) }),
      delete: op('Admin · Order requests', 'حذف طلب', { security: admin, parameters: [idPath] }),
    },
    '/admin/order-requests/{id}/convert': { post: op('Admin · Order requests', 'تسجيل الطلب كبيعة (بينقص المخزون)', { description: 'بدون body بياخد منتجات الطلب وأسعاره كما هي. فيك تبعت items لتعديل اللي انباع فعلياً.', security: admin, parameters: [idPath], requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { channel: { type: 'string', default: 'app' }, discount_amount: { type: 'number' }, notes: { type: 'string' }, items: { type: 'array', items: SaleItem } } } } } }, responses: created() }) },

    // ---------- Admin: sales ----------
    '/admin/sales': {
      get: op('Admin · Sales', 'المبيعات مع مجاميع الفترة', { security: admin, parameters: [...page, ...range, p('channel', 'query', { type: 'string', enum: ['app', 'instagram', 'tiktok', 'whatsapp', 'store', 'other'] }), p('status', 'query', { type: 'string', enum: ['completed', 'void'] }), p('search'), p('product_id')] }),
      post: op('Admin · Sales', 'تسجيل بيعة يدوياً', {
        description: 'بتنقص الكميات من المخزون، وبينحفظ سعر التكلفة الحالي مع كل قطعة لحساب الربح.',
        security: admin,
        requestBody: json({ type: 'object', required: ['items'], properties: { customer_name: { type: 'string' }, phone: { type: 'string' }, channel: { type: 'string', enum: ['app', 'instagram', 'tiktok', 'whatsapp', 'store', 'other'] }, notes: { type: 'string' }, sold_at: { type: 'string', format: 'date-time' }, discount_amount: { type: 'number', description: 'خصم على كامل البيعة' }, items: { type: 'array', items: SaleItem } } }),
        responses: { 201: { description: 'Created' }, 409: { description: 'INSUFFICIENT_STOCK' } },
      }),
    },
    '/admin/sales/{id}': { get: op('Admin · Sales', 'تفاصيل بيعة', { security: admin, parameters: [idPath] }) },
    '/admin/sales/{id}/void': { post: op('Admin · Sales', 'إلغاء بيعة (بترجع القطع للمخزون). ممنوع إذا عليها مرتجعات', { security: admin, parameters: [idPath] }) },
    '/admin/sales/{id}/returns': {
      post: op('Admin · Returns', 'تسجيل مرتجع على بيعة', {
        security: admin,
        parameters: [idPath],
        description:
          'كل قطعة إما `restock` (بترجع للمخزن) أو `damaged` (بتنحط بقائمة المعطوب وما بترجع للمخزن). `refund_amount` اختياري: الافتراضي هو السعر المدفوع للقطع بعد توزيع خصم البيعة، وما بيصير أكتر من الباقي من البيعة. بالتقارير: المبلغ المرجّع بينطرح من الإيراد، والربح بينقص المبلغ المرجّع وبيرجعله تكلفة القطع اللي رجعت للمخزن.',
        requestBody: json({
          type: 'object',
          required: ['items'],
          properties: {
            items: { type: 'array', items: { type: 'object', required: ['sale_item_id', 'quantity', 'condition'], properties: { sale_item_id: { type: 'string', format: 'uuid' }, quantity: { type: 'integer', example: 1 }, condition: { type: 'string', enum: ['restock', 'damaged'] } } } },
            refund_amount: { type: 'number', example: 175000 },
            reason: { type: 'string', example: 'المقاس ما ناسب' },
            notes: { type: 'string' },
            returned_at: { type: 'string', format: 'date-time' },
          },
        }),
        responses: created(),
      }),
    },
    '/admin/returns': {
      get: op('Admin · Returns', 'كل المرتجعات مع المجاميع', {
        security: admin,
        parameters: [...page, p('from', 'query', { type: 'string', format: 'date' }), p('to', 'query', { type: 'string', format: 'date' }), p('status', 'query', { type: 'string', enum: ['completed', 'void'] }), p('condition', 'query', { type: 'string', enum: ['restock', 'damaged'] }), p('search', 'query', { type: 'string' }, 'رقم المرتجع أو البيعة، اسم الزبون أو المنتج')],
      }),
    },
    '/admin/returns/{id}': { get: op('Admin · Returns', 'تفاصيل مرتجع', { security: admin, parameters: [idPath] }) },
    '/admin/returns/{id}/void': { post: op('Admin · Returns', 'إلغاء مرتجع (القطع بتطلع من المخزن من جديد والمعطوب بينشال)', { security: admin, parameters: [idPath] }) },
    '/admin/damaged': {
      get: op('Admin · Returns', 'قائمة المعطوب + ملخص لكل حالة', {
        security: admin,
        parameters: [...page, p('status', 'query', { type: 'string', enum: ['pending', 'repaired', 'disposed'] }, 'pending = على جنب، repaired = تصلّح ورجع للمخزن، disposed = تالف'), p('source', 'query', { type: 'string', enum: ['return', 'stock'] }), p('search', 'query', { type: 'string' })],
      }),
      post: op('Admin · Returns', 'تسجيل قطع معطوبة من المخزن (بتنقص من المخزون)', {
        security: admin,
        requestBody: json({ type: 'object', required: ['product_id', 'size', 'quantity'], properties: { product_id: { type: 'string', format: 'uuid' }, size: { type: 'string', example: 'L' }, quantity: { type: 'integer', example: 1 }, reason: { type: 'string', example: 'خيط مفلوت' } } }),
        responses: created(),
      }),
    },
    '/admin/damaged/{id}': {
      patch: op('Admin · Returns', 'شو صار بالقطع المعطوبة', {
        security: admin,
        parameters: [idPath],
        description: '`repaired` بيرجّعها للمخزن (نهائي). `disposed` = تالف. فيك ترجّع `disposed` لـ `pending`.',
        requestBody: json({ type: 'object', required: ['status'], properties: { status: { type: 'string', enum: ['pending', 'repaired', 'disposed'] }, notes: { type: 'string' } } }),
      }),
    },

    // ---------- Admin: purchases ----------
    '/admin/purchases': {
      get: op('Admin · Purchases', 'عمليات الشراء', { security: admin, parameters: [...page, ...range, p('status', 'query', { type: 'string', enum: ['completed', 'void'] }), p('category_id', 'query', { type: 'string', format: 'uuid' }), p('search')] }),
      post: op('Admin · Purchases', 'تسجيل شراء بضاعة حسب الفئة', {
        description: 'مثلاً: 50 هودي بـ 120,000 للقطعة. بينحسب بالمصاريف والتقارير، وما بيغيّر مخزون المنتجات (المخزون بيتعدّل من صفحة المنتج).',
        security: admin,
        requestBody: json({
          type: 'object',
          required: ['items'],
          properties: {
            supplier: { type: 'string' },
            notes: { type: 'string' },
            purchased_at: { type: 'string', format: 'date-time' },
            items: {
              type: 'array',
              items: { type: 'object', required: ['category_id', 'quantity', 'unit_cost'], properties: { category_id: { type: 'string', format: 'uuid' }, quantity: { type: 'integer', example: 50 }, unit_cost: { type: 'number', example: 120000 } } },
            },
          },
        }),
        responses: created(),
      }),
    },
    '/admin/purchases/batches': {
      get: op('Admin · Purchases', 'شروات فئة معيّنة مع المتبقي منها', {
        description: 'كل سطر شراء = شروة. remaining = الكمية − مجموع batch_quantity للمنتجات المربوطة فيها.',
        security: admin,
        parameters: [p('category_id', 'query', { type: 'string', format: 'uuid' }, undefined, true), p('exclude_product_id', 'query', { type: 'string', format: 'uuid' }, 'لا تحسب كمية هالمنتج (وقت التعديل)'), p('available', 'query', { type: 'boolean' }, 'true = اللي فيها متبقي بس')],
      }),
    },
    '/admin/purchases/{id}': { get: op('Admin · Purchases', 'تفاصيل شراء', { security: admin, parameters: [idPath] }) },
    '/admin/purchases/{id}/void': { post: op('Admin · Purchases', 'إلغاء شراء', { security: admin, parameters: [idPath] }) },

    // ---------- Admin: reviews ----------
    '/admin/reviews': {
      get: op('Admin · Reviews', 'كل الآراء مع عدّاد لكل حالة', {
        security: admin,
        parameters: [...page, p('status', 'query', { type: 'string', enum: ['pending', 'approved', 'hidden'] }), p('rating', 'query', { type: 'integer', minimum: 1, maximum: 5 }), p('featured', 'query', { type: 'boolean' }), p('search', 'query', { type: 'string' }, 'بالاسم أو النص أو المدينة')],
      }),
    },
    '/admin/reviews/{id}': {
      patch: op('Admin · Reviews', 'اعتماد / إخفاء / تثبيت / رد المتجر', {
        security: admin,
        parameters: [idPath],
        requestBody: json({ type: 'object', properties: { status: { type: 'string', enum: ['pending', 'approved', 'hidden'] }, is_featured: { type: 'boolean', description: 'بيطلع بأول القائمة وبالصفحة الرئيسية' }, admin_reply: { type: 'string', nullable: true } } }),
      }),
      delete: op('Admin · Reviews', 'حذف رأي نهائياً', { security: admin, parameters: [idPath] }),
    },

    // ---------- Admin: settings ----------
    '/admin/settings': {
      get: op('Admin · Settings', 'الإعدادات', { security: admin }),
      patch: op('Admin · Settings', 'سعر الصرف ومعلومات التواصل', { security: admin, requestBody: json({ type: 'object', properties: { usd_rate: { type: 'number', description: 'كم ليرة بالدولار', nullable: true }, store_name: { type: 'string' }, store_phone: { type: 'string' }, whatsapp: { type: 'string' }, instagram: { type: 'string' }, tiktok: { type: 'string' }, delivery_note: { type: 'string' } } }) }),
    },
  },
};
