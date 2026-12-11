-- Each color is its own product. Products from the same purchase batch (شروة) are the same model
-- in different colors, so the product page offers them as color choices.
ALTER TABLE products ADD COLUMN color_name text;
ALTER TABLE products ADD COLUMN color_hex text CHECK (color_hex IS NULL OR color_hex ~ '^#[0-9a-fA-F]{6}$');
