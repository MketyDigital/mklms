# Delivery quota pilot — not activated by default

The delivery Worker retains the existing KV routing and Analytics Engine on legacy
traffic. The new D1 ledger is dormant unless both MEDIA_DELIVERY_QUOTA_START_MONTH
(YYYY-MM-01) and MEDIA_DELIVERY_QUOTA_TENANTS (comma-separated tenant IDs) are
explicitly configured. Use a fresh UTC calendar month; never initialize mid-month
from zero. Do not set "*" until the rollout and commercial policy are verified.

Exact mode reserves one request plus the advertised response-body size before
returning any successful response, including Worker cache hits and HEAD. HEAD
reserves zero bytes. Unknown lengths are rejected for opted-in accounts only.
The ledger is conservative on client disconnects and charges authorized response
sizes, not confirmed network transfer. It does not retroactively meter old usage.

Optional MEDIA_DELIVERY_QUOTA_BATCH=true grants a bounded short-lived local lease
only for warm traffic (16 requests, up to 64 MiB of extra capacity); the SQL update
reserves both dimensions atomically. Near the limit, it retries with an exact grant.
Unused credits may be stranded after eviction or expiration; they MUST NOT be
reclaimed automatically because that could allow double spending. This mode
provides a conservative cap, not exact customer usage accounting. Never enable
without measuring reservation waste, latency, and customer availability.

Before any activation: test isolated exact mode with R2 and external provider
lengths/ranges, full month rollover, administrative suspension, add-on expiry,
legacy analytics interaction, and concurrent requests. Ensure no alternate
asset delivery URLs bypass the ledger. D1 limits are recalculated on allocation;
lowering entitlements can leave a bounded outstanding lease until expiration.
The current analytics-based delivery block remains a compatibility safeguard;
sampled reporting may block earlier than the ledger, so resolve that interaction
before enabling for customers. Do not toggle the pilot off/on within a month
and treat it as exact because intervening requests would not be reserved.

No new Durable Objects, database, namespace, or per-asset KV calls are required.
D1 marginal cost in exact mode is at most one counter row written per authorized
request (plus reads for the plan/active addons). Batch mode can reduce this by up
to 16x on suitable warm traffic, but real results depend on object sizes and
isolate churn. No ledger queries or writes occur for unselected tenants.
