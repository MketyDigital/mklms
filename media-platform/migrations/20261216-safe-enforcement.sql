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
