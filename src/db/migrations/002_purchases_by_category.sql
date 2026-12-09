-- Purchases are now recorded per category (e.g. "50 hoodies at 120,000 each"), not per product/size.
-- They count as spending in reports and no longer change product stock.
-- Older product-based lines are kept as they were (and still return their stock if voided).

ALTER TABLE purchase_items
  ADD COLUMN category_id uuid REFERENCES categories (id) ON DELETE SET NULL,
  ADD COLUMN category_name text;

ALTER TABLE purchase_items
  ALTER COLUMN product_name DROP NOT NULL,
  ALTER COLUMN size DROP NOT NULL;

UPDATE purchase_items pi
SET category_id = p.category_id, category_name = c.name_ar
FROM products p
JOIN categories c ON c.id = p.category_id
WHERE pi.product_id = p.id;

CREATE INDEX purchase_items_category_idx ON purchase_items (category_id);
