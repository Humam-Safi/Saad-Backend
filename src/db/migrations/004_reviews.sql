-- Customer reviews (آراء العملاء): a star rating with a written comment.
-- New reviews wait for the admin (status 'pending') and only 'approved' ones are shown publicly.
CREATE TABLE reviews (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid REFERENCES users (id) ON DELETE SET NULL,
  customer_name  text NOT NULL,
  city           text,
  rating         smallint NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment        text NOT NULL,
  order_number   integer,
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'hidden')),
  is_featured    boolean NOT NULL DEFAULT false,
  admin_reply    text,
  approved_at    timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX reviews_public_idx ON reviews (status, is_featured DESC, created_at DESC);
CREATE INDEX reviews_user_idx ON reviews (user_id);
