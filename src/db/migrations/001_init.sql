-- SAAD store schema. All money values are in Syrian pounds (SYP).

CREATE TABLE users (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name           text NOT NULL,
  email          text NOT NULL UNIQUE,
  phone          text,
  password_hash  text NOT NULL,
  role           text NOT NULL DEFAULT 'customer' CHECK (role IN ('admin', 'customer')),
  is_active      boolean NOT NULL DEFAULT true,
  last_login_at  timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX users_role_idx ON users (role);

CREATE TABLE refresh_tokens (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX refresh_tokens_user_idx ON refresh_tokens (user_id);

CREATE TABLE categories (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name_ar          text NOT NULL,
  name_en          text,
  slug             text NOT NULL UNIQUE,
  image_url        text,
  image_public_id  text,
  sort_order       integer NOT NULL DEFAULT 0,
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE products (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  category_id         uuid NOT NULL REFERENCES categories (id) ON DELETE RESTRICT,
  slug                text NOT NULL UNIQUE,
  name_ar             text NOT NULL,
  name_en             text,
  description_ar      text,
  description_en      text,
  cost_price          numeric(14, 2) NOT NULL CHECK (cost_price >= 0),
  price               numeric(14, 2) NOT NULL CHECK (price >= 0),
  old_price           numeric(14, 2) CHECK (old_price IS NULL OR old_price > price),
  -- Discount is derived from old and new price, rounded to the nearest whole percent.
  discount_percent    integer GENERATED ALWAYS AS (
                        CASE WHEN old_price IS NOT NULL AND old_price > 0 AND old_price > price
                             THEN round(((old_price - price) / old_price) * 100)::integer
                             ELSE 0 END
                      ) STORED,
  real_image_url        text,
  real_image_public_id  text,
  ai_image_url          text,
  ai_image_public_id    text,
  status              text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'draft')),
  is_featured         boolean NOT NULL DEFAULT false,
  created_by          uuid REFERENCES users (id) ON DELETE SET NULL,
  updated_by          uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX products_category_idx ON products (category_id);
CREATE INDEX products_status_created_idx ON products (status, created_at DESC);

CREATE TABLE product_sizes (
  product_id  uuid NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  size        text NOT NULL CHECK (size IN ('S', 'M', 'L', 'XL', 'XXL', 'XXXL')),
  stock       integer NOT NULL DEFAULT 0 CHECK (stock >= 0),
  PRIMARY KEY (product_id, size)
);
CREATE INDEX product_sizes_size_idx ON product_sizes (size);

-- Carts belong to a signed-in customer or to a guest identified by a random token.
CREATE TABLE carts (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           uuid UNIQUE REFERENCES users (id) ON DELETE CASCADE,
  guest_token_hash  text UNIQUE,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (user_id IS NOT NULL OR guest_token_hash IS NOT NULL)
);

CREATE TABLE cart_items (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cart_id     uuid NOT NULL REFERENCES carts (id) ON DELETE CASCADE,
  product_id  uuid NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  size        text NOT NULL,
  quantity    integer NOT NULL CHECK (quantity > 0),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (cart_id, product_id, size)
);

-- Requests sent from the customer app. The admin follows up outside the app and records the sale.
CREATE TABLE order_requests (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number         integer GENERATED ALWAYS AS IDENTITY (START WITH 1001) UNIQUE,
  user_id        uuid REFERENCES users (id) ON DELETE SET NULL,
  customer_name  text NOT NULL,
  phone          text NOT NULL,
  governorate    text,
  address        text,
  notes          text,
  status         text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'contacted', 'converted', 'cancelled')),
  subtotal       numeric(14, 2) NOT NULL DEFAULT 0,
  sale_id        uuid,
  admin_notes    text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_requests_status_idx ON order_requests (status, created_at DESC);
CREATE INDEX order_requests_user_idx ON order_requests (user_id);

CREATE TABLE order_request_items (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id   uuid NOT NULL REFERENCES order_requests (id) ON DELETE CASCADE,
  product_id   uuid REFERENCES products (id) ON DELETE SET NULL,
  product_name text NOT NULL,
  size         text NOT NULL,
  quantity     integer NOT NULL CHECK (quantity > 0),
  unit_price   numeric(14, 2) NOT NULL
);

-- Sales recorded by the admin. Prices and costs are copied at sale time so later price changes keep reports correct.
CREATE TABLE sales (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number            integer GENERATED ALWAYS AS IDENTITY (START WITH 1001) UNIQUE,
  order_request_id  uuid REFERENCES order_requests (id) ON DELETE SET NULL,
  customer_name     text,
  phone             text,
  channel           text NOT NULL DEFAULT 'other'
                    CHECK (channel IN ('app', 'instagram', 'tiktok', 'whatsapp', 'store', 'other')),
  notes             text,
  status            text NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'void')),
  discount_amount   numeric(14, 2) NOT NULL DEFAULT 0,
  total_revenue     numeric(14, 2) NOT NULL DEFAULT 0,
  total_cost        numeric(14, 2) NOT NULL DEFAULT 0,
  profit            numeric(14, 2) GENERATED ALWAYS AS (total_revenue - total_cost) STORED,
  sold_at           timestamptz NOT NULL DEFAULT now(),
  voided_at         timestamptz,
  created_by        uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sales_sold_at_idx ON sales (status, sold_at DESC);

CREATE TABLE sale_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sale_id       uuid NOT NULL REFERENCES sales (id) ON DELETE CASCADE,
  product_id    uuid REFERENCES products (id) ON DELETE SET NULL,
  product_name  text NOT NULL,
  size          text NOT NULL,
  quantity      integer NOT NULL CHECK (quantity > 0),
  unit_price    numeric(14, 2) NOT NULL,
  unit_cost     numeric(14, 2) NOT NULL
);
CREATE INDEX sale_items_product_idx ON sale_items (product_id);

-- Stock bought from suppliers. Adds to product stock.
CREATE TABLE purchases (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number        integer GENERATED ALWAYS AS IDENTITY (START WITH 1001) UNIQUE,
  supplier      text,
  notes         text,
  status        text NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'void')),
  total_cost    numeric(14, 2) NOT NULL DEFAULT 0,
  purchased_at  timestamptz NOT NULL DEFAULT now(),
  voided_at     timestamptz,
  created_by    uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX purchases_date_idx ON purchases (status, purchased_at DESC);

CREATE TABLE purchase_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  purchase_id   uuid NOT NULL REFERENCES purchases (id) ON DELETE CASCADE,
  product_id    uuid REFERENCES products (id) ON DELETE SET NULL,
  product_name  text NOT NULL,
  size          text NOT NULL,
  quantity      integer NOT NULL CHECK (quantity > 0),
  unit_cost     numeric(14, 2) NOT NULL
);

CREATE TABLE settings (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE activity_logs (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id      uuid REFERENCES users (id) ON DELETE SET NULL,
  action       text NOT NULL,
  entity_type  text,
  entity_id    text,
  details      jsonb,
  ip           text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX activity_logs_created_idx ON activity_logs (created_at DESC);
