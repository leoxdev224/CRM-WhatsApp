ALTER TABLE channel_accounts
  ADD COLUMN proxy_country_code TEXT CHECK (proxy_country_code IS NULL OR proxy_country_code ~ '^[A-Z]{2}$');
