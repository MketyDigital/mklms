PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS media_plans (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  monthly_usd REAL NOT NULL,
  storage_bytes INTEGER NOT NULL,
  delivery_bytes INTEGER NOT NULL,
  delivery_requests INTEGER NOT NULL,
  logical_buckets INTEGER NOT NULL,
  team_seats INTEGER NOT NULL,
  max_object_bytes INTEGER NOT NULL,
  overage_mode TEXT NOT NULL CHECK (overage_mode IN ('hard-cap','prepaid-wallet')),
  dedicated_storage_eligible INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  display_order INTEGER NOT NULL DEFAULT 100,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS media_tenants (
  id TEXT PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','suspended','closed')),
  plan_code TEXT NOT NULL REFERENCES media_plans(code),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS media_users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL COLLATE NOCASE UNIQUE,
  email TEXT,
  password_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  activated_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS media_memberships (
  tenant_id TEXT NOT NULL REFERENCES media_tenants(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES media_users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner','admin','member','billing')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (tenant_id,user_id)
);

CREATE TABLE IF NOT EXISTS media_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES media_users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS media_sessions_user_idx ON media_sessions(user_id);

CREATE TABLE IF NOT EXISTS media_subscriptions (
  tenant_id TEXT PRIMARY KEY REFERENCES media_tenants(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','trial','active','past_due','manual','cancelled')),
  payment_provider TEXT CHECK (payment_provider IN ('nowpayments','bank_transfer','invoice')),
  checkout_provider TEXT,
  external_customer_id TEXT,
  external_subscription_id TEXT,
  current_period_end TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS media_tenant_commercial_terms (
  tenant_id TEXT PRIMARY KEY REFERENCES media_tenants(id) ON DELETE CASCADE,
  base_plan_code TEXT NOT NULL REFERENCES media_plans(code),
  display_name TEXT,
  monthly_usd REAL,
  storage_bytes INTEGER,
  delivery_bytes INTEGER,
  delivery_requests INTEGER,
  logical_buckets INTEGER,
  team_seats INTEGER,
  max_object_bytes INTEGER,
  overage_mode TEXT CHECK (overage_mode IN ('hard-cap','prepaid-wallet')),
  enterprise_features INTEGER NOT NULL DEFAULT 0,
  infrastructure_mode TEXT NOT NULL DEFAULT 'automatic' CHECK (infrastructure_mode IN ('automatic','regional','dedicated')),
  preferred_pool_key TEXT,
  billing_term_months INTEGER NOT NULL DEFAULT 1 CHECK (billing_term_months IN (1,3,6,12)),
  custom_discount_percent REAL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS media_buckets (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES media_tenants(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  pool_key TEXT NOT NULL DEFAULT 'r2-global',
  prefix TEXT NOT NULL,
  public_read INTEGER NOT NULL DEFAULT 1,
  cache_control TEXT NOT NULL DEFAULT 'public, max-age=86400, s-maxage=86400, stale-while-revalidate=3600',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tenant_id,slug),
  UNIQUE (pool_key,prefix)
);

CREATE TABLE IF NOT EXISTS media_objects (
  id TEXT PRIMARY KEY,
  bucket_id TEXT NOT NULL REFERENCES media_buckets(id) ON DELETE CASCADE,
  object_key TEXT NOT NULL,
  content_type TEXT,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  etag TEXT,
  status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('pending','ready','deleted')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  deleted_at TEXT,
  UNIQUE (bucket_id,object_key)
);
CREATE INDEX IF NOT EXISTS media_objects_bucket_status_idx ON media_objects(bucket_id,status);

CREATE TABLE IF NOT EXISTS media_usage_daily (
  tenant_id TEXT NOT NULL REFERENCES media_tenants(id) ON DELETE CASCADE,
  usage_date TEXT NOT NULL,
  stored_bytes INTEGER NOT NULL DEFAULT 0,
  uploads INTEGER NOT NULL DEFAULT 0,
  deletes INTEGER NOT NULL DEFAULT 0,
  delivery_requests INTEGER NOT NULL DEFAULT 0,
  delivered_bytes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id,usage_date)
);

CREATE TABLE IF NOT EXISTS media_invoices (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES media_tenants(id) ON DELETE CASCADE,
  reference TEXT UNIQUE NOT NULL,
  amount_usd REAL NOT NULL,
  amount_local REAL,
  local_currency TEXT,
  payment_method TEXT NOT NULL CHECK (payment_method IN ('nowpayments','bank_transfer','invoice')),
  checkout_provider TEXT,
  checkout_amount REAL,
  checkout_currency TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','expired','rejected','cancelled')),
  provider_invoice_id TEXT,
  provider_payment_id TEXT,
  due_at TEXT,
  paid_at TEXT,
  approved_by TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS media_invoices_tenant_status_idx ON media_invoices(tenant_id,status);

CREATE TABLE IF NOT EXISTS media_payment_events (
  id TEXT PRIMARY KEY,
  invoice_id TEXT REFERENCES media_invoices(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  external_event_id TEXT,
  event_type TEXT NOT NULL,
  payload_hash TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (provider,external_event_id)
);

CREATE TABLE IF NOT EXISTS media_prepaid_wallets (
  tenant_id TEXT PRIMARY KEY REFERENCES media_tenants(id) ON DELETE CASCADE,
  balance_usd REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS media_quota_reservations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES media_tenants(id) ON DELETE CASCADE,
  bucket_id TEXT NOT NULL REFERENCES media_buckets(id) ON DELETE CASCADE,
  reservation_key TEXT UNIQUE NOT NULL,
  reserved_bytes INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  committed_at TEXT,
  provider_upload_id TEXT,
  storage_key TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS media_operator_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by TEXT
);

CREATE TABLE IF NOT EXISTS media_provider_pools (
  pool_key TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  provider TEXT NOT NULL,
  region_label TEXT,
  available_to_customers INTEGER NOT NULL DEFAULT 0,
  priority INTEGER NOT NULL DEFAULT 100,
  health_status TEXT NOT NULL DEFAULT 'unknown' CHECK (health_status IN ('unknown','healthy','degraded','offline')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS media_audit_log (
  id TEXT PRIMARY KEY,
  tenant_id TEXT REFERENCES media_tenants(id) ON DELETE SET NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('customer','operator','system','payment')),
  actor_id TEXT,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS media_manual_payment_nonces (
  nonce TEXT PRIMARY KEY,
  invoice_id TEXT NOT NULL REFERENCES media_invoices(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  consumed_at TEXT
);

INSERT OR IGNORE INTO media_plans
(code,name,monthly_usd,storage_bytes,delivery_bytes,delivery_requests,logical_buckets,team_seats,max_object_bytes,overage_mode,dedicated_storage_eligible,active,display_order)
VALUES
('starter','Starter',5,10737418240,107374182400,1000000,3,1,2147483648,'hard-cap',0,1,10),
('growth','Growth',15,53687091200,536870912000,5000000,10,3,5368709120,'hard-cap',0,1,20),
('business','Business',39,214748364800,2147483648000,20000000,50,10,5368709120,'hard-cap',1,1,30),
('enterprise','Enterprise',99,536870912000,5368709120000,50000000,250,25,5368709120,'hard-cap',1,1,40);

INSERT OR IGNORE INTO media_provider_pools
(pool_key,label,provider,region_label,available_to_customers,priority,health_status)
VALUES
('r2-global','Mkety Global','r2','Global',1,10,'unknown'),
('oci-johannesburg','Mkety Africa','oci','Johannesburg',0,20,'unknown'),
('aws-s3','Mkety Regional','aws',NULL,0,50,'unknown'),
('google-cloud-storage','Mkety Regional','gcs',NULL,0,50,'unknown'),
('azure-blob','Mkety Regional','azure',NULL,0,50,'unknown'),
('backblaze-b2','Mkety Storage','backblaze',NULL,0,60,'unknown'),
('wasabi','Mkety Storage','wasabi',NULL,0,60,'unknown'),
('digitalocean-spaces','Mkety Storage','digitalocean',NULL,0,60,'unknown');



CREATE TABLE IF NOT EXISTS media_addon_products (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  price_usd REAL NOT NULL CHECK (price_usd >= 0),
  storage_bytes INTEGER NOT NULL DEFAULT 0,
  delivery_bytes INTEGER NOT NULL DEFAULT 0,
  delivery_requests INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  display_order INTEGER NOT NULL DEFAULT 100,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS media_tenant_addons (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES media_tenants(id) ON DELETE CASCADE,
  product_code TEXT NOT NULL REFERENCES media_addon_products(code),
  storage_bytes INTEGER NOT NULL DEFAULT 0,
  delivery_bytes INTEGER NOT NULL DEFAULT 0,
  delivery_requests INTEGER NOT NULL DEFAULT 0,
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  invoice_id TEXT REFERENCES media_invoices(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS media_tenant_addons_active_idx
  ON media_tenant_addons(tenant_id,starts_at,ends_at);

CREATE TABLE IF NOT EXISTS media_purchases (
  invoice_id TEXT PRIMARY KEY REFERENCES media_invoices(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES media_tenants(id) ON DELETE CASCADE,
  purchase_type TEXT NOT NULL CHECK (purchase_type IN ('subscription','plan_upgrade','addon')),
  target_plan_code TEXT,
  addon_code TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT OR IGNORE INTO media_addon_products
(code,name,price_usd,storage_bytes,delivery_bytes,delivery_requests,active,display_order)
VALUES
('storage-10','Extra 10 GB Storage',3,10737418240,0,0,1,10),
('delivery-100','Extra 100 GB Delivery',3,0,107374182400,0,1,20),
('requests-1m','Extra 1 Million Requests',2,0,0,1000000,1,30),
('boost-pack','Extra Capacity Pack',6,10737418240,107374182400,1000000,1,40);

CREATE TABLE IF NOT EXISTS media_enterprise_requests (
  id TEXT PRIMARY KEY,
  company_name TEXT NOT NULL,
  contact_name TEXT NOT NULL,
  telegram_contact TEXT NOT NULL,
  requirements TEXT,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','contacted','provisioned','declined')),
  tenant_id TEXT REFERENCES media_tenants(id),
  operator_notes TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);



INSERT OR IGNORE INTO media_operator_settings (key,value_json)
VALUES (
  'portal_content',
  '{"heroTitle":"Store your media. Use it anywhere.","heroSubtitle":"Upload images, videos and files, organize them in one place, and use fast media links across your websites, apps and campaigns.","enterpriseTitle":"Need a custom plan?","enterpriseText":"Get a plan tailored to your storage, delivery, team, branding and business requirements.","maintenanceNotice":"","signupEnabled":true,"planBenefits":["Images, videos and files","Fast media delivery","Usage dashboard","Large-file uploads","File previews and management","Flexible billing and renewals"]}'
);



CREATE TABLE IF NOT EXISTS media_account_recovery_links (
  user_id TEXT PRIMARY KEY REFERENCES media_users(id) ON DELETE CASCADE,
  telegram_chat_id TEXT UNIQUE,
  telegram_user_id TEXT UNIQUE,
  linked_at TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS media_recovery_binding_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES media_users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS media_password_reset_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES media_users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS media_password_reset_tokens_user_idx
  ON media_password_reset_tokens(user_id, expires_at);

CREATE TABLE IF NOT EXISTS media_telegram_contacts (
  chat_id TEXT PRIMARY KEY,
  telegram_user_id TEXT,
  username TEXT,
  first_name TEXT,
  last_name TEXT,
  state TEXT NOT NULL DEFAULT 'support',
  invoice_id TEXT REFERENCES media_invoices(id) ON DELETE SET NULL,
  support_mode TEXT NOT NULL DEFAULT 'general',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS media_telegram_relays (
  id TEXT PRIMARY KEY,
  operator_chat_id TEXT NOT NULL,
  operator_message_id INTEGER NOT NULL,
  customer_chat_id TEXT NOT NULL,
  customer_message_id INTEGER,
  relay_kind TEXT NOT NULL DEFAULT 'support',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (operator_chat_id, operator_message_id)
);
CREATE INDEX IF NOT EXISTS media_telegram_relays_customer_idx
  ON media_telegram_relays(customer_chat_id, created_at);

CREATE TABLE IF NOT EXISTS media_telegram_payment_proofs (
  id TEXT PRIMARY KEY,
  invoice_id TEXT NOT NULL REFERENCES media_invoices(id) ON DELETE CASCADE,
  customer_chat_id TEXT NOT NULL,
  customer_message_id INTEGER NOT NULL,
  operator_summary_message_id INTEGER,
  operator_proof_message_id INTEGER,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','approved','rejected')),
  reviewed_by TEXT,
  reviewed_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS media_telegram_payment_proofs_invoice_idx
  ON media_telegram_payment_proofs(invoice_id, status, created_at);


CREATE TABLE IF NOT EXISTS media_custom_domains (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES media_tenants(id) ON DELETE CASCADE,
  hostname TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested','provisioning','pending_dns','active','failed','removed')),
  cf_hostname_id TEXT,
  cf_route_id TEXT,
  ssl_status TEXT,
  ownership_name TEXT,
  ownership_type TEXT,
  ownership_value TEXT,
  cname_target TEXT NOT NULL DEFAULT 'media-fallback.mkety.app',
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS media_custom_domains_tenant_idx
  ON media_custom_domains(tenant_id,status,created_at);


-- Production copy migration: replace only the original stock Mkety Media wording.
UPDATE media_operator_settings
SET value_json=json_set(value_json,'$.heroTitle','Store your media. Use it anywhere.')
WHERE key='portal_content'
  AND json_extract(value_json,'$.heroTitle')='Upload once. Get fast links. Keep your media simple.';

UPDATE media_operator_settings
SET value_json=json_set(value_json,'$.heroSubtitle','Upload images, videos and files, organize them in one place, and use fast media links across your websites, apps and campaigns.')
WHERE key='portal_content'
  AND json_extract(value_json,'$.heroSubtitle')='Managed image, video and file storage with cached delivery, straightforward limits and one clean dashboard.';

UPDATE media_operator_settings
SET value_json=json_set(value_json,'$.enterpriseTitle','Need a custom plan?')
WHERE key='portal_content'
  AND json_extract(value_json,'$.enterpriseTitle')='Need custom limits?';

UPDATE media_operator_settings
SET value_json=json_set(value_json,'$.enterpriseText','Get a plan tailored to your storage, delivery, team, branding and business requirements.')
WHERE key='portal_content'
  AND json_extract(value_json,'$.enterpriseText') IN (
    'Tell us what you need and Mkety will prepare a private Enterprise offer.',
    'Enterprise accounts can use any exact limits, billing terms, regional placement or dedicated infrastructure while keeping the same simple Mkety Media dashboard.'
  );

UPDATE media_operator_settings
SET value_json=json_set(value_json,'$.maintenanceNotice','')
WHERE key='portal_content'
  AND json_extract(value_json,'$.maintenanceNotice')='Private launch: self-service signup opens after final platform verification.';

UPDATE media_operator_settings
SET value_json=json_set(
  value_json,
  '$.planBenefits',
  json('["Images, videos and files","Fast media delivery","Usage dashboard","Large-file uploads","File previews and management","Flexible billing and renewals"]')
)
WHERE key='portal_content'
  AND json_extract(value_json,'$.planBenefits[0]')='Images, video and files';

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
