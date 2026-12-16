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

## Preserve existing customer accounting

Existing tenants continue to record successful Worker delivery through the
same tenant-indexed Analytics Engine dataset and retain all existing daily usage
rows. Maintenance queries by index1 (the tenant sampling index), uses weighted
sums, and reconciles existing daily totals without resetting them. This is
estimated usage, not a hard real-time cap; the dashboard explains the distinction.

When a fresh UTC month and a hard-cap tenant are explicitly enabled, exact
reservation mode becomes the portal's usage source for that tenant and maintenance
does not override the atomic ledger with sampled analytics quota blocks.
The reporting and maintenance Workers must receive the identical start-month,
tenant and batch variables as delivery before any activation. Do not activate
mid-month or enable all tenants by wildcard. Retain historical analytics rows.
Batch mode continues to display analytics instead of treating stranded reservation
credits as actual delivered usage. Measure exact-mode D1 row reads/writes and
latency against a representative tenant before deciding whether to use it broadly.

## Non-blocking shadow accounting

The separate daily shadow table records authorized response lengths and request
counts for an explicitly bounded seven-day observation window. Successful
responses continue through the existing path regardless of a shadow database
error. Unknown response lengths are counted separately. No shadow count is
used for billing, entitlement, or a hard cap. Daily writes are capped at
10,000 observations per selected tenant; local isolates skip further queries
after a rejected capped write. Compare only complete observed days to weighted
Analytics Engine totals, and flag capped/unknown-length days. The exact monthly
ledger stays empty until its independently configured fresh-month activation.

## Guarded production configuration

On the first additive installation of the shadow table, the release script
selects existing active hard-cap tenants (maximum 50) without printing IDs,
then stages one seven-day observation window beginning at the next UTC day.
It preserves an in-progress window across redeploys and never renews it
automatically. No new customer-visible restriction is enabled by shadow mode.

After reviewing the observation data and verifying range/cache/provider behavior,
set MEDIA_DELIVERY_QUOTA_START_MONTH (first of a future UTC month) and
MEDIA_DELIVERY_QUOTA_TENANTS (explicit comma-separated hard-cap tenant IDs) as
repository variables. The release refuses wildcard/batch mode, requires at least
24 hours before first activation, and verifies identical staged settings across
all three existing Workers. An active exact selection cannot be changed by this
routine release; expanding or emergency reverting an active cohort needs a
reviewed fresh-cycle migration so a partial ledger is not presented as complete.
