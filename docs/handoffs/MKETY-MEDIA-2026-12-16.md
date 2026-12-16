# Mkety Media — canonical engineering and production handoff
**Snapshot:** 2026-12-16 UTC, after PR #162 merged and the guarded production release was initiated.  
**Repository:** MketyDigital/mklms  
**Production branch:** media-platform (NOT main).  
**Purpose:** Resume in a new ChatGPT/Codex session from verified repository and runtime state, not from assumptions in an older chat. This file contains no secret values, customer identities, object URLs, or private IDs. Configuration variable and secret names are deliberately documented.

> START HERE: Check the actual GitHub branch, the production release run below, and the latest Cloudflare state before changing anything. A successful merge or green build is NOT proof of a successful deployment. The most recent release was still in progress when this handoff was prepared. Do not redeploy blindly.

## 1. Owner's requirements and non-negotiable safety boundaries

The owner asked to finish Media's accounting, quotas, billing enforcement and customer notifications, then safely deploy. Existing customers must NOT be left without proper usage accounting, unfairly charged, blocked by an unvalidated metering change, or have their data/plan entitlements reset. Use existing resources and keep operating cost low. Notify customers of renewal/expiry and usage approaching limits via the existing connected Telegram account and Mkety Mail. Protect current service availability and assets.

- Scope is **Mkety Media only**: the media-platform subtree and dedicated Media workflows. Work from a fresh isolated branch off the latest media-platform commit; use a PR, review its complete diff, and validate the exact head SHA before merging. Merging code to media-platform automatically triggers deployment. Do not use main or change Starpips, Mkety Academy, central payments, Mkety Mail infrastructure, or other products as a shortcut.
- Never create replacement D1, R2, KV, Worker, namespace, queue, cron, Durable Object, or DNS route merely to fix a binding. Resolve and verify the existing resource identities. Do not reuse a different tenant's credentials, shared admin fallback, or broad provider credential for notifications. No new Durable Objects were introduced.
- No destructive migrations, bulk deletes, storage purges, account resets, subscription/payment history resets, plan overwrites, or automatic reactivation of administratively suspended accounts. Keep existing customer content, balances, custom limits, subscription dates, domains, account access, and URLs. Never delete an R2 object just because metadata/size verification fails.
- Never print, paste into a chat, commit, or expose access keys, bot tokens, mail API keys, customer information, database identifiers, object keys, session cookies, or raw Cloudflare API payloads. Keep secret values in GitHub Actions/Worker secret bindings. Log aggregate counts and sanitized outcomes only. Treat old chat values as potentially stale or sensitive.
- Avoid needless production writes, repeated audit scans, real transactions, test-account cleanup, or release retries. Use local SQLite fixtures and isolated CI first; production read-only audit next. A controlled E2E may write only specifically authorized disposable fixtures, with verified scoped ownership and a safe cleanup plan. No real customer is a test fixture.
- If a deployment fails, inspect its exact logs, whether the migration ran, which Worker versions were promoted, and rollback outcome before taking another action. Never overwrite a concurrent deployment or assume rollback reversed data mutations. Do not use the old launch/provision workflows to recover a routine release.

## 2. Verified Git history and deployment checkpoint

| Item | Verified state |
| --- | --- |
| Repository | https://github.com/MketyDigital/mklms |
| Original isolated repair branch | repair/media-safe-enforcement-20261216 |
| PR | https://github.com/MketyDigital/mklms/pull/162 — CLOSED / MERGED, not a draft anymore |
| Previous successful production revision | 3807a96f296fd76fa103ab524ebb3e66386d3c60, deployed 2026-12-09, run 48260672022 |
| Validated PR head | 5044c8a7a9188a719a5b8941389958f6d8474e40 |
| Merge commit / release revision | a3f0e4ab1228ed2e2cb37eb8e2614b6b8be36d84, merged 2026-12-16 16:52:32 UTC |
| PR scope | 70 commits, 38 changed files, all in media-platform/ or dedicated media-* workflows |
| Complete PR CI | https://github.com/MketyDigital/mklms/actions/runs/49851307010 — success |
| Merge-revision CI | https://github.com/MketyDigital/mklms/actions/runs/49851718623 — completed/success at handoff |
| Guarded production deployment | https://github.com/MketyDigital/mklms/actions/runs/49851718285 — IN PROGRESS at handoff, job 153612488140; dependency install and bash validation passed; release step running, no final smoke result yet |
| Last verified read-only preflight | https://github.com/MketyDigital/mklms/actions/runs/49851278111 — success |
| Original operator-key synchronization | https://github.com/MketyDigital/mklms/actions/runs/49837868698 — success |

The original repair branch is historical evidence now; **do not reopen/merge PR #162 again**. New application changes belong on a fresh branch based on current media-platform, not on the obsolete repair head. This handoff is intentionally stored at docs/handoffs/ in the production branch, outside the Media release's watched paths; a docs-only commit is not a new deployed application revision. Compare the actual release SHA, not just the tip of the branch. Do not manually trigger a deployment just because this handoff was committed.

### Significant commit references (all ancestors of the merge)

- 390d7d9a5c3b0d1ca9ff8adf5e6c5563c1c98b21 — prior isolated quota/payment repair passed complete CI 49845815762; earlier handoff cited 5d02406ae5ebbdbffed4fcad8e9d08b6b564f7bf, which was superseded.
- c14e2a9b2223532febee49fe0f840f53ed3b84ec — presigned finalization retries and multipart payment-state checks; CI 49847237306 passed.
- 055d3111e899cd885ea2023a94953f6660b262cb — preserve reservations on unverifiable multipart abort; CI 49847489813 passed.
- 788b37ba4988ea252a6dc8e9692c597294bdbe7d — indexed usage reconciliation, exact-mode dashboard/accounting and maintenance integration; CI 49849493672 passed.
- 70cae2e63a865513b71c699ccb2bf4cc299f3bd6 — deduplicated Telegram and Mkety Mail customer notices; CI 49849701400 passed.
- 7a4f683d3e3b55e3c81e944f87cdb8cdd9ed306e — staged notice credentials and release configuration; CI 49849820158 passed.
- 9d41a901abbfe962defb24725fa36099572678a1 — read-only indexed analytics/notification readiness audit, run 49849956636 passed; CI 49849973600 passed.
- ce58d6481e8e9d9d2e0c9eeebea39ed32cd5ad2e — bounded non-blocking shadow accounting; CI 49850643675 passed.
- 818b150a655918407140a6d2205ca91699b5d120 — staged shadow rollout, consistent exact-mode config, future-month safeguards; CI 49850924441 passed.
- 5044c8a7a9188a719a5b8941389958f6d8474e40 — staged binding-preservation check, separate email gate, verified bot default, policy tests and stronger read-only audit; final PR CI 49851307010 and audit 49851278111 passed.
- a3f0e4ab1228ed2e2cb37eb8e2614b6b8be36d84 — merged application revision; production run 49851718285. Verify the run's final result before claiming deployed.

## 3. Current infrastructure / entry points

| Component | Existing identity / role |
| --- | --- |
| Portal | https://media.mkety.com, Worker mkety-media (Next.js/OpenNext) |
| Operator | https://media.mkety.com/operator/login; existing rotated MEDIA_OPERATOR_ACCESS_KEY |
| Delivery | https://assets.mkety.app, Worker mkety-media-assets; custom customer domains via existing KV mapping |
| Maintenance | mkety-media-maintenance; existing cron every 10 minutes (*/10 * * * *), hourly notice check |
| D1 | mkety-media; MEDIA_DB |
| KV | mkety-media-directory; BUCKET_DIRECTORY |
| R2 | mkety-media-storage; MEDIA_R2_BUCKET, pool r2-global |
| Analytics Engine | mkety_media_usage; MEDIA_USAGE_ANALYTICS, tenant index1, tenant/bucket blobs, request + bytes doubles |
| Source | media-platform/; independent package.json with Node 24 / Next 16 / Wrangler 4 |
| Related mail product (read only for integration) | MketyDigital/mksaas, existing Mkety Mail API |

No new Durable Objects, KV namespaces, buckets, databases, queues, or scheduled triggers were created by the PR. The new migration is additive within existing D1. Shadow and exact modes have intentionally different D1 cost profiles; legacy customer delivery has no new per-request D1 query or per-request KV operation unless selected for shadow/exact.

### Dated production audit evidence — do not confuse snapshots with current totals

- Earlier run 49840731454, 16:03 UTC: 9 tenants, 2 active, 0 suspended, 32/32 ready R2 objects size-verified, zero missing/mismatches, one expired uncommitted reservation.
- Run 49849956636, 16:44 UTC: 139/139 R2 assets verified, zero missing/mismatch/orphan ready-metadata discrepancy; 300 requests / 760,213,903 bytes in D1, weighted indexed analytics 309 requests / 799,005,142 bytes, 9 day/tenant groups and max sample interval 5. The difference is consistent with asynchronous reconciliation/sampling; do not add these totals together.
- **Latest pre-release run 49851278111 at ~16:50 UTC** (job 153610909220): 9 tenants; 2 active; 0 suspended; 0 closed; 0 active without a current paid subscription. 144 ready objects / 837,731,108 metadata bytes; all 144 expected R2 keys and sizes matched; zero missing, zero size mismatches, zero R2 objects outside ready metadata, one list request. Zero tenants over bucket, seat or storage allowance. **Two** expired uncommitted reservations (earlier snapshots had one); do not delete automatically without reviewing provider state. Current-month D1 and weighted Analytics Engine totals both 356 requests / 947,757,408 bytes, 9 groups, max sample interval 5. Two eligible billing recipients, both with registered email, zero linked Telegram recipients. Bot getMe verified; dedicated Media Mail key not configured. Existing 100% active Worker-version metadata verified for all three Workers; respective binding counts 5 (1 secret), 24 (16 secrets), 5 (2 secrets) before release. No customer identifiers were logged.
- Audit validates physical R2 metadata and aggregate D1 integrity at the recorded moment, not all alternate provider behavior, successful customer logins, invoice correctness or future availability. Counts change as customers use Media. Re-read live state when needed; don't treat these snapshots as permanent inventory.

Read-only audit workflow: .github/workflows/media-readonly-audit.yml. **Its job guard/trigger is specific to repair/media-safe-enforcement-20261216**. For a new session, inspect/refactor the guard to the new isolated audit branch if needed, then use scoped read-only checks. Do not dispatch on an unsupported ref and assume it actually audited. Never move the old branch backwards or edit production just to run an audit.

## 4. What was repaired (code complete / isolated CI verified; production confirmation pending)

### 4.1 Account / commercial enforcement and routing
- Separate administrative tenant suspension/closure from billing subscription state. Renewal activates a pending/active account only, not administratively suspended/closed accounts. Billing delinquency changes subscription state; grace-period delivery block is applied using the existing enforcement settings, not by permanently suspending the tenant.
- Restrict pending/closed accounts and avoid reopening blocked routes on a tenant slug change. Maintenance reconciles KV routing and persists media_route_sync_state; unchanged routes avoid repeat writes, with periodic reconciliation. Check actual grace policy and custom commercial terms before any operator action.
- Atomic storage allocation and pending object creation re-check tenant/subscription and effective storage/max-object allowances in the same D1 write. Outstanding non-expired reservations count against storage allocation. Atomic logical bucket and team seat allocations re-check effective limits and active paid state in the write transaction. Add-ons and custom allowances are respected in the relevant queries.
- Files: app/api/operator/tenants/route.ts, app/api/buckets/route.ts, app/api/team/route.ts, app/api/uploads/sign/route.ts, src/lib/tenant-state.ts, workers/maintenance.ts (all under media-platform).
- Important limit: KV routing is eventually consistent, not globally instantaneous revocation. Verify renewal, slug change, administrative suspension/reactivation and custom-domain behavior with controlled fixtures. Old administrative suspensions must be reviewed individually, never reclassified blindly.

### 4.2 Upload correctness and data preservation
- Multipart part sizes are allocated atomically in media_upload_parts; same-size retries accepted, changed-size retries and over-reservation rejected; stop additional parts if subscription expires or account is suspended.
- Multipart complete verifies ordered parts and actual R2 size; completion retries recover from provider success before database commit, and do not double-count. Presigned finalize now returns success for a verified committed ready object, counts upload once via conditional D1 batch, and preserves both physical object and reservation on size mismatch.
- Multipart abort refuses cleanup if completion may already have succeeded or provider abort cannot be verified. Conditional metadata cleanup avoids deleting a ready object's reservation. Maintenance checks R2 before aborting expired multipart uploads; completed objects remain for reconciliation. Presigned-provider expired reservations are retained for explicit reconciliation. No manual deletion of audited expired reservations was done.
- Files: app/api/uploads/r2/{part,complete,abort}/route.ts and app/api/uploads/finalize/route.ts, workers/maintenance.ts.
- Outstanding: test actual upload/HEAD/Range/cache and retry/cancellation races on a controlled disposable account (R2 and any enabled external pool); inspect expired reservations non-destructively, differentiate active uploads, completed-but-unfinalized objects, and verified aborted uploads. Do not remove a reservation or physical key just to make an aggregate report zero. Ensure cleanup is race-safe. Storage physical usage can include pending/abandoned objects not yet ready; reconcile these without customer harm.

### 4.3 Billing / payment concurrency
- src/billing/settle.ts: atomic conditional claim + invoice settlement + entitlement update in D1 batch; prevent payment replay against another invoice, use payment provider/ID checks, audit log and index. Two different paid renewal invoices extend from the latest paid period within the transaction. Month-end clamping and UTC time are covered. Renewal cannot lift administrative suspension/closure.
- Subscription, upgrade and add-on fulfillment use claimed settlement. Verified webhooks for Kora, Flutterwave (including central attestation), NOWPayments and operator bank-transfer/proof flows retain existing provider configuration. No shared payment infrastructure was modified.
- Tests prove serialized SQLite outcomes/replay protection and month-end behavior, not live provider concurrency or actual customer payment E2E. Review provider event vs transaction identity (e.g. distinct webhook event IDs), finite/currency/amount validation, cross-invoice replay and duplicate audit behavior; test add-on and plan-upgrade races and post-commit routing sync failure. Ensure no verified payment can be recorded paid without its intended entitlement. Verify provider amount/currency and IDs from authoritative provider responses; never manufacture a payment success, reuse real payments or run a real charge without authorization.
- Live payment-provider E2E is still OUTSTANDING. Test each configured provider safely with authorized sandbox/controlled fixture, then confirm one entitlement grant, both same-payment replay and different concurrent renewal invoices, correct effective limits/period, no double grant, cancellation/failed/mismatched payment, and route state. Do not treat a green isolated CI as a live settlement audit.

### 4.4 Additive schema
Production release applies only media-platform/migrations/20261216-safe-enforcement.sql. The same structures are in schema.d1.sql for isolated/fresh environments:
- media_upload_parts; media_quota_reservations_tenant_idx
- media_route_sync_state
- media_paid_payment_id_idx (partial non-unique index for paid payment IDs; not a global unique constraint)
- media_delivery_quota_monthly
- media_customer_notices
- media_delivery_quota_shadow

No legacy schema rerun, destructive migration, bulk rewriting of existing rows, or customer-data reset. If deployment failed after migration, these tables/indexes may already exist. Reconcile safely; additive schema can remain while Workers are rolled back. Do not rerun the baseline schema against production as a shortcut.

## 5. Delivery accounting — understand all three modes and the shadow pilot

Read media-platform/docs/delivery-quota-pilot.md and workers/delivery-quota.ts, workers/delivery.ts, workers/maintenance.ts, src/lib/tenant-state.ts, app/dashboard/page.tsx, scripts/prepare-production-config.mjs. Source is authoritative where older notes conflict.

**Existing customers are not unmetered.** Existing delivery Worker performs KV route lookup, serves/cache-hits/R2/provider responses, records successful response request count and advertised bytes into the same Analytics Engine dataset. HEAD counts a request but zero body bytes. Maintenance reconciles weighted sums by index1 (tenant sampling index), date and _sample_interval into existing media_usage_daily approximately every 10 minutes; unchanged rows avoid unnecessary D1 writes. Dashboard labels estimated/delayed figures. Existing analytics quota block remains the compatibility safeguard for tenants not selected for exact mode. It is not a real-time exact cap, and sampled estimates can differ from actual authorized response counts. Historical daily usage is preserved.

**Non-blocking shadow mode (prepared for initial production rollout).** A separate table, media_delivery_quota_shadow, counts observed authorized response bytes, requests and unknown-length requests per tenant/day asynchronously using ctx.waitUntil. It is never a source of billing, entitlement, or a block. Unknown lengths are separately counted; failures do not interrupt delivery. Only explicitly selected active hard-cap tenants, maximum 50 chosen during initial release, for seven full UTC days starting the next UTC day; no wildcard. Max 10,000 successful observations per tenant/day (this caps accepted counter increments, not every attempted SQL operation; isolate-local skip after rejection reduces repeated calls). The window automatically expires and is not silently renewed. Actual dates and cohort must be read from deployed configuration, not assumed. If the first release occurs Dec 16 UTC, expected window is Dec 17 00:00 UTC through Dec 24 00:00 UTC, exclusive end; this is conditional until deployed version metadata confirms. If migration exists but release/activation failed, initial selection may not automatically restart; check the script's table-exists logic before retry. Shadow table is distinct from the paid monthly ledger. Never sum shadow and analytics together.

**Exact mode (not enabled by default; pending evidence).** One atomic D1 allocation reserves the request and advertised response-body size before a successful response is returned, for cache hits and misses (HEAD=0 bytes). Both monthly quotas are checked against live effective plan/custom/add-on limits; unknown lengths or ledger failure can return 503 for opted-in tenants and exhausted allowance returns 429. The ledger counts authorized response lengths rather than actual network transfer on client disconnect; do not market it as wire-byte precision. Dashboard uses reserved-exact totals for exact selected hard-cap tenants. Maintenance does not impose the sampled usage block on these selected accounts. Watch related KV route state writers (payment settlement, bucket creation, slug edits) to ensure consistent policy, and don't switch between modes mid-month.

**Batched reservation mode (implemented but deliberately NOT deployed as exact accounting).** Warm isolate can reserve up to 16 request credits plus bounded byte capacity (up to 64 MiB grant target, with large response accommodated), short lifetime, fallback exact near cap. Unused credits can be stranded by expiry/eviction, so a customer may be charged allowance without using it. Do not enable or reclaim unused credits blindly. The guarded production generator pins MEDIA_DELIVERY_QUOTA_BATCH=false and rejects wildcard selections. No Durable Object added.

### Before activating exact mode for any paying customer
1. Confirm deployment success and actual shadow variables (MEDIA_DELIVERY_QUOTA_SHADOW_FROM / _UNTIL / _TENANTS) on the live assets Worker using sanitized version metadata. Check shadow table exists and data accumulates only in its window. Monitor customer availability and existing analytics/route block independently. Do not edit customer quotas to force the pilot.
2. Compare complete observed tenant/day rows with weighted Analytics Engine rows for the SAME tenants/dates, same request and byte definitions. Include days with zero activity, flag unknown lengths, capped days, sampling, missing observations, lag and any gaps. Use aggregate output and no customer identifiers in logs. Read the full window after it closes; do not infer exactness from one low-volume day. If traffic insufficient or pilot missed, create a reviewed, bounded follow-up shadow window; don't falsely declare validation complete.
3. Test cache hits/misses, HEAD, GET, partial ranges (including suffix/invalid/overlapping ranges), external-provider lengths, custom domains, preview behavior, month rollover, plan/add-on changes and expiry, administrative suspension, D1 errors, concurrency and service latency. Confirm all delivery paths are metered and no stale route can bypass enforcement; never expose private assets or test by disrupting real customer URLs. Resolve potential discrepancies first.
4. Measure incremental D1 rows read/written, latency, Worker subrequests and actual bill/remaining shared allowance using account metrics. The Dec 16 traffic is low (356 weighted requests at last audit). Prior rough cost illustration used paid-plan marginal $1/million rows written beyond included allowance; verify current Cloudflare pricing and plan, read costs, index writes and Worker charges. Not a total invoice estimate. Shadow incurs extra D1 operations for selected deliveries, exact incurs per-response allocation; no additional per-asset KV operation.
5. Choose explicit eligible tenant IDs privately; review customer commercial policy and support/notification readiness. Use a fresh UTC calendar month with a complete ledger, and do not reset historical D1 usage. January 1, 2027 is the earliest suggested fresh-month boundary IF all acceptance gates pass and deployment/configuration is complete at least 24 hours ahead; otherwise choose a later month. Set repository variables MEDIA_DELIVERY_QUOTA_START_MONTH (YYYY-MM-01) and MEDIA_DELIVERY_QUOTA_TENANTS (comma-separated explicit IDs). Do not use '*'. Do not activate mid-month or silently modify an active cohort. Review future onboarding/expansion and emergency fallback so partial ledgers cannot be mistaken for full-cycle usage. Existing billing-cycle dates are distinct from UTC usage months.
6. Verify all three staged Workers have identical quota configuration and existing binding preservation, then deploy through guarded release. Confirm actual live versions/config, customer dashboards, near-limit behavior and notices. If an incident demands disabling an active exact cohort, use a reviewed recovery plan with reconciled usage and honest reporting rather than bypassing the script's protection.

## 6. Customer notifications — implementation and remaining activation

Read media-platform/docs/customer-notifications.md, workers/notifications.ts, workers/maintenance.ts, app/api/telegram/webhook/route.ts, app/api/auth/recovery/telegram-link/route.ts and app/billing/page.tsx.

- Existing maintenance cron reused: hourly check within existing 10-minute schedule, no additional Worker, queue or cron. Renewal reminder at 7, 3, 1 days, one overdue notice (no backfill beyond 14 days). Usage thresholds 70/85/95/100%, respecting existing warning policy. One combined highest newly reached usage stage per UTC month, not separate notifications every ten minutes. Currently includes storage, delivery bandwidth and requests; bucket/team-seat notices and payment-confirmation/explicit suspension/restoration notices are not implemented as additional event types. Consider if needed after baseline acceptance; avoid sending false cutoff promises.
- Recipients: active owner or billing membership in active tenant with active/past_due subscription; registered account email; verified linked private Telegram recovery chat only. No arbitrary support/proof chat, public group or operator group notifications. Current recipient/renewal state rechecked before claim. When analytics sync failed, usage warnings omit analytics-dependent metrics; storage and renewal checks can still run.
- D1 table media_customer_notices: unique tenant/user/channel/kind/cycle/level claim before send, higher stage suppresses older, maximum 24 provider sends per hourly invocation. Explicit 429 rejection may retry after one hour, max 3 attempts. Unknown or interrupted sending states are intentionally not automatically resent, since provider endpoints do not document safe idempotency. Accepted means Telegram accepted / Mail queued, not necessarily customer read/delivered. Review unknown/sending/failed states and stale contact risks; avoid blindly resending. No address/body/credential in the notice claim table.
- Telegram existing bot token verified with getMe in latest audit; 0 eligible linked recipients at that moment. On successful base deployment Telegram notice processing defaults on when configured token exists unless MEDIA_CUSTOMER_NOTICES=false. Customers can use Billing > Account recovery > Connect Telegram (existing secure link); updated bot connection confirmation explains transactional service alerts. Do not recreate bot, rotate token, reset webhook, use support group, or link a customer's chat yourself. Controlled end-to-end link and notification acceptance remains outstanding; improve visible Billing text/connect CTA if needed so users understand reminders as well as recovery.
- Email uses EXISTING Mkety Mail transactional endpoint, POST https://api.mkety.com/v1/mail/send, Bearer key, JSON from/to/subject/text, fixed sender info@mkety.com. Verified source: MketyDigital/mksaas main src/app/api/v1/mail/send/route.ts and src/features/mail/server/api-auth.ts. Provider validates tenant-scoped mail:send key, sender/domain/mailbox readiness, capacity and suppression; 202 queued is accepted. REST route has no documented idempotency support, so do not promise exactly-once provider delivery. Do not change Mkety Mail platform, DNS/MX, sender-domain setup, SMTP gateway or other product keys.
- Mkety Mail first-party architecture notes record info@mkety.com active and sending-ready at earlier Mail release; fresh credential and delivery still must be checked. A dedicated key is NOT configured in mklms as of audit. Through first-party Mkety Mail workspace (not a customer workspace), authorized admin/manager creates a named Mkety Media Notifications API key under Transactional email > API keys. Source: mksaas src/app/app/[tenant]/mail/developer/page.tsx and src/features/mail/server/api-key-actions.ts. Store secret directly in mklms GitHub Settings > Secrets and variables > Actions as MEDIA_MKETY_MAIL_API_KEY; never paste in chat or commit. Existing GitHub connector cannot read or write secrets; owner/authorized operator can perform secure UI configuration. Key is tenant-scoped mail:send, not necessarily sender-scoped by provider; keep dedicated and rotate/revoke independently.
- Controlled email acceptance: use a specifically authorized test recipient, verify exact sender/key, 202/queued status AND actual inbox/delivery event using Mail, no bulk mail or existing-customer trial sends. Check suppression/capacity, failure/ambiguous handling and sanitized logs. Then set repository variable MEDIA_CUSTOMER_EMAIL_NOTICES=true, with overall MEDIA_CUSTOMER_NOTICES enabled, deploy through guarded Media release and verify live channel. Missing key/channel disabled skips email. No alternate SMTP fallback. The bot token is staged into maintenance from existing MEDIA_TELEGRAM_BOT_TOKEN or TELEGRAM_BOT_TOKEN secret; dedicated Mail key only if present. Keep existing secret bindings intact.
- Operationally inspect aggregate notice counts by channel/kind/status, retry age and failed/unknown outcomes. No existing recipient was messaged as part of pre-release audits. No end-to-end notice delivery was verified in the previous session. Add an operator-safe status view, controlled dry-run/test workflow, provider message IDs/delivery-state reconciliation and better retry/backoff only if needed; don't change global Mail API to solve Media-specific concerns without explicit separate scope. Consider more scalable candidate scheduling/fairness as recipients grow. Test renewed/disabled users, stale Telegram links, simultaneous cron replay, repeated thresholds, month rollover, threshold jump, email gating, rate-limiting and failure isolation. Usage alerts should not make an already stale figure appear exact.

Configuration reference (names only):
- Secrets: CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, MEDIA_OPERATOR_ACCESS_KEY (rotated and sync verified), MEDIA_TELEGRAM_BOT_TOKEN (existing fallback TELEGRAM_BOT_TOKEN), MEDIA_MKETY_MAIL_API_KEY (missing at audit).
- Repository variables: MEDIA_CUSTOMER_NOTICES (false disables all; otherwise existing configured bot defaults on), MEDIA_CUSTOMER_EMAIL_NOTICES (true explicitly enables email after acceptance), MEDIA_DELIVERY_QUOTA_START_MONTH, MEDIA_DELIVERY_QUOTA_TENANTS.
- Runtime vars: MEDIA_DELIVERY_QUOTA_BATCH pinned false in release generator; shadow vars generated for bounded initial observation. Do not manually set these inconsistently on individual Workers.

## 7. Guarded deployment / rollback runbook

Primary workflow .github/workflows/media-platform-production.yml calls media-platform/scripts/release-existing-production.sh and scripts/prepare-production-config.mjs. It uses the production branch only, serialized concurrency, exact Git SHA checkout, existing D1/KV/R2 lookup, existing 100% Worker version IDs, CI tests and builds, and existing portal/asset endpoints. No resource creation or cron/DNS edits. Production release should:
1. Find existing Media resources, check active versions, gather safe binding metadata and prepare consistent quota configuration; select a one-time bounded shadow window when appropriate.
2. Validate SQLite regressions, TypeScript, Next/OpenNext builds and all Worker dry runs. Pre-release smoke: portal pages, negative asset lookup, operator authentication using existing rotated key, at most 3 existing public R2 asset HEAD samples (no body download, no object keys/URLs logged).
3. Apply only the additive migration. Stage all three new Worker versions with keep-vars and optional maintenance secrets file; ensure existing resource/secret bindings are preserved and quota vars match. Verify no concurrent deployment changed old versions.
4. Promote assets, portal, maintenance, and verify version IDs and post-release smoke. On failure the trap attempts rollback of only promoted versions belonging to this release, in reverse order, without overwriting concurrent deployments. Check logs for actual rollback successes or warnings. **Rollback does not revert D1 migrations, writes, messages, cron side effects, or storage changes.** Never describe it as a full transactional rollback.
5. Confirm release output "Media release verified: all three Worker versions, operator authentication, and existing public asset sample." Check final workflow success plus live state; verify actual active versions, public endpoint responses, D1 tables and R2 audit again as justified. Ensure existing customers' plans and dates unchanged. Check maintenance analytics and shadow status after deployment, no unrelated infrastructure changes, no accidental new exact enforcement or email sending.

Known release-specific checks: script validates existing/staged version binding shapes (preflight confirmed .result.resources.bindings), uses Wrangler versions upload/deploy and optional --secrets-file. CI dry-runs and bash syntax checks do not prove live version upload/rollback permissions or CLI compatibility. If failure occurs before promotion, don't assume deployed; if after promotion, inspect rollback. Preserve additive schema and inspect shadow start selection on retry. Never rerun automatically on a failed or running release. Keep old successful revision reference 3807a96f... and recorded version IDs privately; avoid replacing entire Worker configs or reapplying old provisioning/launch migrations.

Legacy workflows: media-platform-launch.yml is a one-time signup state change, NOT deployment verification. media-platform-e2e.yml is an older disposable production flow that assumes signup paused and includes real D1 deletes for fixture cleanup; do NOT run it as-is. Review and adapt to current public signup, safe controlled fixture scope, payments and cleanup before any production E2E. Operator key sync workflows are historical; key is already rotated and verified, no need to rotate again unless authorized. Do not run old shared installation, Academy, Starpips or provision workflows.

## 8. Validation commands and evidence

Run in media-platform on an isolated checkout, with CI-only resource placeholders, never production bindings:
- npm install --no-audit --no-fund (Node 24)
- node --test tests/quota-regression.test.mjs
- bash -n scripts/release-existing-production.sh
- node scripts/prepare-production-config.mjs with CI-only fake IDs/bucket as in .github/workflows/media-platform-ci.yml
- npx tsc --noEmit
- npm run build
- npm run cf:build
- npx wrangler deploy -c wrangler.jsonc --dry-run; repeat with wrangler.delivery.jsonc and wrangler.maintenance.jsonc (substitute CI identifiers as in workflow).
Tests include schema reapply preserving terms, atomic bucket/storage/seat/part limits, settlement replay and double renewal, suspended/closed accounts, month-end UTC handling, atomic byte/request quotas, presigned retry, abort cleanup protection, shadow independent counters/cap/window/fail-open, notice dedup/retry/stage policy and disabled-channel behavior. Test fixtures use Node SQLite and transpiled functions, not actual production Cloudflare or payment/Mail calls. Complete isolated CI passed final PR head and merge revision. See workflow logs for detailed step results; verify new test changes on exact new SHA.

## 9. Next-session priority checklist (do these in order, not all at once)

**P0 — determine actual release outcome**
- [ ] Fetch media-platform branch head; read PR #162 merged state and run 49851718285 final conclusion/job logs. Fetch exact current live Worker versions and verify bindings; do not rely on the docs-only tip as deployed SHA.
- [ ] If success: verify portal/operator and bounded existing asset HEAD samples, additive schema and aggregate D1/R2 integrity, existing account status/terms, analytics sync/cron. Confirm shadow configured dates/cohort and no unintended strict or email activation. If failed: identify precise step, migration/promotion/rollback state and safe isolated fix. If still running: no overlapping release; report actual state.
- [ ] Append dated outcome/evidence to this handoff in a docs-only update. Do not claim success from merge alone.

**P1 — protect current customers, validate actual behavior**
- [ ] Reconcile updated audit figures and two expired uncommitted reservations carefully, without blindly deleting. Review incomplete/expired uploads and actual provider metadata. Validate payment and route behavior with authorized controlled tests; do not use real customer transactions/records for testing. Confirm no unpaid/pending tenant bypass, no administrative suspension reactivation and no entitlement race. Identify any live mismatch and repair narrowly.
- [ ] Confirm customer dashboard usage reflects the existing weighted analytics and that quota/renewal behavior remains compatible; continue metering legacy traffic during shadow. Check maintenance invocation/errors and KV sync health.

**P2 — notifications and Mail**
- [ ] Verify deployed bot configuration and controlled linked private Telegram account notification. Improve customer-facing connection wording/CTA and safe operator diagnostics if needed. No bot/webhook reset.
- [ ] Owner/authorized operator creates dedicated first-party Mkety Mail mail:send key in the correct workspace; store in MEDIA_MKETY_MAIL_API_KEY. Do not ask for secret values in chat. Verify authorized controlled delivery and Mail status, then enable MEDIA_CUSTOMER_EMAIL_NOTICES=true through guarded release. Verify hourly notices, dedup, failures, actual delivery and disable switch. No mass notification blast.
- [ ] Decide whether to add payment receipts, explicit grace/suspension/restoration, bucket/seat limit notifications and customer notification preference controls; not part of the current implemented baseline. Avoid repetitive alerts or leaking customer data.

**P3 — full accounting acceptance and exact enforcement**
- [ ] Observe seven-day shadow window, compare complete-day per-tenant counts/bytes and weighted analytics, verify unknown/capped counts, actual D1 cost, latency and errors. No shadow number used to bill. If insufficient/failed, design another safe bounded observation.
- [ ] Complete provider/cache/range/concurrency/billing-month/account-state validation and resolve discrepancies. Only then schedule explicit eligible cohort for a fresh UTC month with consistent settings, 24-hour lead time and no mid-month reset, as Section 5.
- [ ] Verify end-to-end after activation, keep historical usage, explain authorized-response accounting and limitations honestly. Review safe expansion/emergency fallback before scaling; no automatic all-tenant wildcard or batched stranded-credit charging.

**P4 — maintain handoff**
- [ ] After each session append dated evidence, exact commit/PR/run links, final verified outcome, outstanding blockers, owner decisions, and what was intentionally not touched. Keep this file as a stable entry point in media-platform branch, outside deployment watched paths. Keep credentials and customer identifiers out.

## 10. Quick prompt for the next session

"Resume Mkety Media from docs/handoffs/MKETY-MEDIA-2026-12-16.md on MketyDigital/mklms, media-platform branch. Read it and verify current GitHub/production state first. Continue from the first incomplete priority with actual evidence; protect existing customers, use existing resources, do not touch unrelated products or secrets, and update the handoff. Do not redeploy blindly or claim deployment/notification/exact accounting success without verification."

## 11. Handoff limitations / status labels

This is a repository-backed engineering snapshot, not a certification of runtime behavior. The release workflow was still running at the snapshot; merge-revision isolated CI succeeded. Strict delivery enforcement remains intentionally gated; existing analytics accounting continues. Shadow mechanism code is merged but its live window/results must be verified. Telegram bot identity was verified, not actual linked-recipient notifications. Mail adapter code exists but dedicated credential was absent and actual email not tested. Payment SQL tests passed, live payment-provider E2E remains outstanding. The previous session did not manually delete audited reservations, change unrelated product branches, or enable a new durable coordination service. Ordinary maintenance and the initiated production deployment may change production state; verify live facts instead of assuming the earlier snapshots still hold.
