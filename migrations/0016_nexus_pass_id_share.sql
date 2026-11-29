-- Nexus Pass: verified FOREVYE ID bridge and bounded share codes.
-- The ID Worker proxies calls to /api/ext/pass/* using the existing
-- GIFTCARD_API_SECRET / NEXUS_SECRET HMAC trust relationship.

CREATE TABLE IF NOT EXISTS nxp_share_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  owner_user_id TEXT NOT NULL REFERENCES users(id),
  owner_id_user_id TEXT NOT NULL,
  purchase_id TEXT NOT NULL REFERENCES nxp_purchases(id),
  product_id TEXT NOT NULL,
  request_key TEXT NOT NULL,
  max_uses INTEGER NOT NULL CHECK(max_uses BETWEEN 1 AND 10),
  expires_in_hours INTEGER NOT NULL DEFAULT 24 CHECK(expires_in_hours BETWEEN 1 AND 168),
  uses INTEGER NOT NULL DEFAULT 0 CHECK(uses >= 0),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  UNIQUE(owner_user_id, request_key)
);
CREATE INDEX IF NOT EXISTS idx_nxp_share_owner ON nxp_share_codes(owner_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_nxp_share_purchase ON nxp_share_codes(purchase_id, expires_at);

CREATE TABLE IF NOT EXISTS nxp_share_redemptions (
  id TEXT PRIMARY KEY,
  code_id TEXT NOT NULL REFERENCES nxp_share_codes(id),
  purchase_id TEXT NOT NULL REFERENCES nxp_purchases(id),
  owner_user_id TEXT NOT NULL REFERENCES users(id),
  recipient_user_id TEXT NOT NULL REFERENCES users(id),
  recipient_id_user_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  app TEXT NOT NULL,
  name TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  apply_token TEXT NOT NULL UNIQUE,
  UNIQUE(code_id, recipient_id_user_id),
  UNIQUE(purchase_id, recipient_id_user_id)
);
CREATE INDEX IF NOT EXISTS idx_nxp_share_redeem_recipient ON nxp_share_redemptions(recipient_user_id, created_at DESC);
