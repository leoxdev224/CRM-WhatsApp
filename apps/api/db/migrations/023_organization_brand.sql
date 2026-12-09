ALTER TABLE organizations
  ADD COLUMN brand_name TEXT CHECK (length(btrim(brand_name)) BETWEEN 1 AND 100),
  ADD COLUMN brand_color TEXT CHECK (brand_color ~ '^#[0-9a-fA-F]{6}$'),
  ADD COLUMN brand_logo TEXT CHECK (length(brand_logo) <= 1398130);
