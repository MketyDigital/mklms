-- Additive upload accounting; no existing customer rows are changed.
CREATE TABLE IF NOT EXISTS media_upload_parts (
  reservation_id TEXT NOT NULL REFERENCES media_quota_reservations(id) ON DELETE CASCADE,
  part_number INTEGER NOT NULL CHECK(part_number BETWEEN 1 AND 10000),
  size_bytes INTEGER NOT NULL CHECK(size_bytes > 0),
  PRIMARY KEY(reservation_id,part_number)
);
CREATE INDEX IF NOT EXISTS media_quota_reservations_tenant_idx ON media_quota_reservations(tenant_id,committed_at,expires_at);

-- Last successfully synchronized routing state. Reconcile all routes periodically
-- to recover from interrupted or out-of-band changes; otherwise skip unchanged tenants.
CREATE TABLE IF NOT EXISTS media_route_sync_state (
  tenant_id TEXT PRIMARY KEY REFERENCES media_tenants(id) ON DELETE CASCADE,
  tenant_slug TEXT NOT NULL,
  blocked INTEGER NOT NULL CHECK(blocked IN (0,1)),
  synced_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS media_paid_payment_id_idx ON media_invoices(provider_payment_id) WHERE status='paid';

-- Opt-in delivery quota reservations. Existing traffic is unaffected until a
-- fresh-month rollout is explicitly configured on the delivery Worker.
CREATE TABLE IF NOT EXISTS media_delivery_quota_monthly (
  tenant_id TEXT NOT NULL REFERENCES media_tenants(id) ON DELETE CASCADE,
  usage_month TEXT NOT NULL,
  reserved_bytes INTEGER NOT NULL CHECK(reserved_bytes>=0),
  reserved_requests INTEGER NOT NULL CHECK(reserved_requests>=0),
  PRIMARY KEY(tenant_id,usage_month)
);

-- Service notice claims: no recipient addresses, message bodies or credentials.
CREATE TABLE IF NOT EXISTS media_customer_notices (
 tenant_id TEXT NOT NULL REFERENCES media_tenants(id) ON DELETE CASCADE,
 user_id TEXT NOT NULL REFERENCES media_users(id) ON DELETE CASCADE,
 channel TEXT NOT NULL CHECK(channel IN ('email','telegram')),
 kind TEXT NOT NULL CHECK(kind IN ('usage','renewal')),
 cycle TEXT NOT NULL,
 level INTEGER NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('sending','accepted','retry','failed','unknown')),
 attempts INTEGER NOT NULL DEFAULT 1,
 updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY(tenant_id,user_id,channel,kind,cycle,level)
);

-- Independent observational accounting. Never used to block delivery or bill
-- historical customer traffic. One row per tenant/day.
CREATE TABLE IF NOT EXISTS media_delivery_quota_shadow (
 tenant_id TEXT NOT NULL REFERENCES media_tenants(id) ON DELETE CASCADE,
 usage_date TEXT NOT NULL,
 observed_bytes INTEGER NOT NULL CHECK(observed_bytes>=0),
 observed_requests INTEGER NOT NULL CHECK(observed_requests>=0),
 unknown_length_requests INTEGER NOT NULL CHECK(unknown_length_requests>=0),
 PRIMARY KEY(tenant_id,usage_date)
);
