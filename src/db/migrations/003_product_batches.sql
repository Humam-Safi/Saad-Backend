-- A product can say which purchase batch (شروة) it came from: one purchase line of the same category.
-- batch_quantity = how many pieces of this product were taken from that batch.
ALTER TABLE products
  ADD COLUMN purchase_item_id uuid REFERENCES purchase_items (id) ON DELETE SET NULL,
  ADD COLUMN batch_quantity integer CHECK (batch_quantity IS NULL OR batch_quantity >= 0);

CREATE INDEX products_purchase_item_idx ON products (purchase_item_id);
