# Mkety Media service notifications

Reuse the existing maintenance cron; evaluate service notices hourly. No additional
asset-path D1/KV calls, queues, namespaces or Durable Objects.

- Storage, delivery and request warnings: 70%, 85%, 95%, 100% (operator
  warning settings respected). One combined alert for the highest newly reached
  stage per UTC month. Lower missed stages are not backfilled.
- Renewal reminders: 7, 3, 1 days before expiry and once after expiry; do not
  send notices for accounts expired more than 14 days.
- Active owners and billing users of active accounts only. Telegram uses the
  existing private recovery connection, never an arbitrary support chat or group.
  Registered email receives generic service notices, no credentials or asset URLs.
- Email reuses Mkety Mail: POST https://api.mkety.com/v1/mail/send with a dedicated
  first-party API key scoped to mail:send and sender info@mkety.com. Store it as
  MEDIA_MKETY_MAIL_API_KEY; do not use a customer's key, bypass Mail, or change DNS.
- Missing credentials skip their channel. The existing verified bot is enabled
  for linked owners/billing users on release, unless MEDIA_CUSTOMER_NOTICES=false.
  Email requires separate MEDIA_CUSTOMER_EMAIL_NOTICES=true after controlled acceptance.
- Atomic per-recipient/channel/stage claims prevent cron replay duplicates.
  Explicit rate-limit rejection may retry up to three times. Ambiguous outcomes
  remain unknown (or sending if interrupted), never automatically resent.
  Accepted means provider accepted/queued, not final inbox delivery.
- At most 24 provider calls per hourly run. No notification body, address or
  credentials are stored in the claim table. No customer notices are sent
  merely by installing the code or additive schema.

Before enabling email: confirm the dedicated Mail key and sender against a controlled
recipient. Verify the first linked private Telegram recipient and inspect aggregate
claim states; no existing linked eligible recipients were found in the pre-release audit. The maintenance Worker alone needs the bot token and Mail key.
No changes to other product deployments or existing Mail infrastructure.

## Release configuration

The guarded release script includes the existing Media bot token (using the
same configured secret precedence as the portal) and optional dedicated Mail
key in the staged maintenance Worker version via Wrangler's secrets file.
No token is printed or added to source. Set MEDIA_CUSTOMER_NOTICES=false to disable all notices; the configured existing
bot is otherwise enabled by default. Set MEDIA_CUSTOMER_EMAIL_NOTICES=true only
after controlled acceptance with the dedicated key. A new Media release reads
these variables into maintenance. No new Worker or scheduled trigger is created.
