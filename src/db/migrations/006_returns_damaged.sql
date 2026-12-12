-- Returns (مرتجعات) and damaged goods (معطوب).
-- A return takes pieces back from a sale. Each piece is either put back in stock ('restock')
-- or set aside as damaged ('damaged', a row in damaged_items).
-- Damaged pieces can also be taken straight out of stock (source 'stock').

CREATE TABLE sale_returns (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number          integer GENERATED ALWAYS AS IDENTITY (START WITH 1001) UNIQUE,
  sale_id         uuid NOT NULL REFERENCES sales (id) ON DELETE CASCADE,
  status          text NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'void')),
  reason          text,
  notes           text,
  refund_amount   numeric(14, 2) NOT NULL DEFAULT 0 CHECK (refund_amount >= 0), -- money given back to the customer
  cost_amount     numeric(14, 2) NOT NULL DEFAULT 0,  -- cost of all returned pieces
  restocked_cost  numeric(14, 2) NOT NULL DEFAULT 0,  -- cost of the pieces that went back into stock
  returned_at     timestamptz NOT NULL DEFAULT now(),
  voided_at       timestamptz,
  created_by      uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sale_returns_sale_idx ON sale_returns (sale_id);
CREATE INDEX sale_returns_date_idx ON sale_returns (status, returned_at DESC);

CREATE TABLE sale_return_items (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  return_id      uuid NOT NULL REFERENCES sale_returns (id) ON DELETE CASCADE,
  sale_item_id   uuid REFERENCES sale_items (id) ON DELETE SET NULL,
  product_id     uuid REFERENCES products (id) ON DELETE SET NULL,
  product_name   text NOT NULL,
  size           text NOT NULL,
  quantity       integer NOT NULL CHECK (quantity > 0),
  unit_price     numeric(14, 2) NOT NULL,
  unit_cost      numeric(14, 2) NOT NULL,
  condition      text NOT NULL CHECK (condition IN ('restock', 'damaged'))
);
CREATE INDEX sale_return_items_return_idx ON sale_return_items (return_id);
CREATE INDEX sale_return_items_sale_item_idx ON sale_return_items (sale_item_id);

-- Pieces set aside. 'pending' = موضوع على جنب, 'repaired' = تصلّح ورجع للمخزن, 'disposed' = تالف نهائياً.
CREATE TABLE damaged_items (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number          integer GENERATED ALWAYS AS IDENTITY (START WITH 1001) UNIQUE,
  source          text NOT NULL CHECK (source IN ('return', 'stock')),
  return_item_id  uuid REFERENCES sale_return_items (id) ON DELETE CASCADE,
  product_id      uuid REFERENCES products (id) ON DELETE SET NULL,
  product_name    text NOT NULL,
  size            text NOT NULL,
  quantity        integer NOT NULL CHECK (quantity > 0),
  unit_cost       numeric(14, 2) NOT NULL,
  reason          text,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'repaired', 'disposed')),
  resolution_notes text,
  resolved_at     timestamptz,
  resolved_by     uuid REFERENCES users (id) ON DELETE SET NULL,
  created_by      uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX damaged_items_status_idx ON damaged_items (status, created_at DESC);
CREATE INDEX damaged_items_product_idx ON damaged_items (product_id);
