#!/usr/bin/env bash
# Deploy only the already-provisioned Media Workers. Never create storage or edit triggers.
set -euo pipefail
umask 077
: "${CLOUDFLARE_ACCOUNT_ID:?required}"
: "${CLOUDFLARE_API_TOKEN:?required}"
: "${MEDIA_OPERATOR_ACCESS_KEY:?required}"
test "${#MEDIA_OPERATOR_ACCESS_KEY}" -ge 24
test "${GITHUB_REF:-}" = refs/heads/media-platform
test "$(git rev-parse HEAD)" = "${GITHUB_SHA:?required}"
base="https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID"
tmp=$(mktemp -d)
auth=(-H "Authorization: Bearer $CLOUDFLARE_API_TOKEN")
workers=(mkety-media-assets mkety-media mkety-media-maintenance)
configs=(wrangler.delivery.production.jsonc wrangler.production.jsonc wrangler.maintenance.production.jsonc)
declare -a old new promoted
promoted=()
active_version() {
  curl -fsS "$base/workers/scripts/$1/deployments?per_page=1" "${auth[@]}" |
    jq -er 'select(.success) | .result.deployments[0].versions | select(length==1 and .[0].percentage==100) | .[0].version_id'
}
rollback() {
  local rc=$?
  if (( rc != 0 )); then
    echo "Release failed; checking activated Media versions for safe rollback."
    for ((j=${#promoted[@]}-1;j>=0;j--)); do
      i=${promoted[$j]}
      current=$(active_version "${workers[$i]}") || { echo "Cannot verify current version of ${workers[$i]}"; continue; }
      if [[ "$current" == "${new[$i]}" ]]; then
        npx wrangler rollback "${old[$i]}" --config "${configs[$i]}" --message "Media release smoke rollback" || echo "Rollback failed for ${workers[$i]}; manual intervention required."
      elif [[ "$current" != "${old[$i]}" ]]; then
        echo "Concurrent deployment detected for ${workers[$i]}; not overwriting it."
      fi
    done
  fi
  rm -rf "$tmp"
  exit "$rc"
}
trap rollback EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Refuse to create a replacement database/bucket/namespace if an existing one cannot be found.
d1=$(curl -fsS "$base/d1/database?per_page=100" "${auth[@]}" | jq -er 'select(.success)|[.result[]|select(.name=="mkety-media")]|select(length==1)|.[0]|(.uuid//.id)')
kv=$(curl -fsS "$base/storage/kv/namespaces?per_page=100" "${auth[@]}" | jq -er 'select(.success)|[.result[]|select(.title=="mkety-media-directory")]|select(length==1)|.[0].id')
curl -fsS "$base/r2/buckets/mkety-media-storage" "${auth[@]}" | jq -e '.success' >/dev/null
for i in "${!workers[@]}"; do
  old[$i]=$(active_version "${workers[$i]}")
  test -n "${old[$i]}"
  printf 'Rollback point recorded for %s\n' "${workers[$i]}"
done

# Read only selected non-secret quota settings from the active Worker versions.
# Refuse a live-month change: otherwise a partial ledger could be mistaken for
# a full month, or maintenance could disable the legacy cap before delivery does.
version_bindings() {
  curl -fsS "$base/workers/scripts/$1/versions/$2" "${auth[@]}" |
    jq -ec 'select(.success)|.result.resources.bindings|select(type=="array")|
      {quota:(map(select(.type=="plain_text" and (.name|startswith("MEDIA_DELIVERY_QUOTA_"))))|map({key:.name,value:.text})|from_entries),
       required:(map(select(.type!="plain_text" and .type!="json")|{name,type,database_id,namespace_id,bucket_name,dataset,service,namespace})|sort_by(.name))}'
}
quota_bindings() {
  version_bindings "$1" "$2" | jq -ec '.quota'
}
for i in "${!workers[@]}"; do
  version_bindings "${workers[$i]}" "${old[$i]}" > "$tmp/old-bindings-$i.json"
  jq -ec '.quota' "$tmp/old-bindings-$i.json" > "$tmp/old-quota-$i.json"
done
# First release only: select existing active hard-cap tenants, then observe up to
# seven full UTC days with no delivery blocking. Do not renew this pilot silently.
audit_query() {
  curl -fsS "$base/d1/database/$d1/query" "${auth[@]}" -H "Content-Type: application/json" --data "$(jq -nc --arg sql "$1" '{sql:$sql}')" |
    jq -ec 'select(.success)|.result[0].results'
}
shadow_table=$(audit_query "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='media_delivery_quota_shadow'" | jq -er '.[0].n')
if [[ "$shadow_table" == 0 ]]; then
  selected=$(audit_query "SELECT t.id FROM media_tenants t JOIN media_plans p ON p.code=t.plan_code LEFT JOIN media_tenant_commercial_terms c ON c.tenant_id=t.id WHERE t.status='active' AND COALESCE(c.overage_mode,p.overage_mode)='hard-cap' ORDER BY t.id LIMIT 51")
  if [[ "$(jq length <<< "$selected")" -le 50 ]]; then
    export MEDIA_DELIVERY_QUOTA_SHADOW_TENANTS=$(jq -r 'map(.id)|join(",")' <<< "$selected")
    if [[ -n "$MEDIA_DELIVERY_QUOTA_SHADOW_TENANTS" ]]; then
      export MEDIA_DELIVERY_QUOTA_SHADOW_FROM=$(date -u -d 'tomorrow' +%F)
      export MEDIA_DELIVERY_QUOTA_SHADOW_UNTIL=$(date -u -d "$MEDIA_DELIVERY_QUOTA_SHADOW_FROM +7 days" +%F)
      echo "Bounded non-blocking shadow window prepared for existing eligible accounts."
    fi
  else
    echo "Shadow pilot skipped: too many accounts for the bounded initial sample."
  fi
else
  # Preserve an in-progress observation window across ordinary redeploys.
  export MEDIA_DELIVERY_QUOTA_SHADOW_FROM=$(jq -r '.MEDIA_DELIVERY_QUOTA_SHADOW_FROM//""' "$tmp/old-quota-0.json")
  export MEDIA_DELIVERY_QUOTA_SHADOW_UNTIL=$(jq -r '.MEDIA_DELIVERY_QUOTA_SHADOW_UNTIL//""' "$tmp/old-quota-0.json")
  export MEDIA_DELIVERY_QUOTA_SHADOW_TENANTS=$(jq -r '.MEDIA_DELIVERY_QUOTA_SHADOW_TENANTS//""' "$tmp/old-quota-0.json")
fi

node scripts/prepare-production-config.mjs "$d1" "$kv" mkety-media-storage
# Compare active configuration to requested exact configuration before any
# migration or upload. A new activation must be at least 24h in the future.
node --input-type=module - "$tmp" <<'JS'
import {readFileSync} from "node:fs";
const folder=process.argv[2];
const desired=JSON.parse(readFileSync("wrangler.delivery.production.jsonc","utf8")).vars;
const keys=["MEDIA_DELIVERY_QUOTA_START_MONTH","MEDIA_DELIVERY_QUOTA_TENANTS","MEDIA_DELIVERY_QUOTA_BATCH"];
const normalized=(x)=>[x[keys[0]]||"",x[keys[1]]||"",x[keys[2]]||"false"];
const next=normalized(desired);
const old=[0,1,2].map(i=>normalized(JSON.parse(readFileSync(folder+"/old-quota-"+i+".json","utf8"))));
const changed=old.some(x=>JSON.stringify(x)!==JSON.stringify(next));
const month=new Date().toISOString().slice(0,7)+"-01";
if(changed&&old.some(x=>x[0]&&x[0]<=month))throw Error("Active exact accounting configuration cannot change during its current cycle");
if(changed&&next[0]&&Date.parse(next[0])-Date.now()<86400000)throw Error("New exact activation must be at least 24 hours before a fresh UTC month");
JS
if [[ -n "${MEDIA_DELIVERY_QUOTA_TENANTS:-}" ]]; then
  # Explicit tenant selection must match active hard-cap accounts only.
  valid=$(audit_query "SELECT t.id FROM media_tenants t JOIN media_plans p ON p.code=t.plan_code LEFT JOIN media_tenant_commercial_terms c ON c.tenant_id=t.id WHERE t.status='active' AND COALESCE(c.overage_mode,p.overage_mode)='hard-cap'")
  jq -e --arg ids "$MEDIA_DELIVERY_QUOTA_TENANTS" 'map(.id) as $allowed | ($ids|split(",")|map(gsub("^ +| +$";""))|unique) | all(. as $id | $allowed|index($id)!=null)' <<< "$valid" >/dev/null
fi
cp wrangler.production.jsonc wrangler.jsonc
node --test tests/quota-regression.test.mjs
npx tsc --noEmit
npm run build
npm run cf:build
for config in "${configs[@]}"; do
  npx wrangler deploy --config "$config" --dry-run >/dev/null
done

smoke() {
  local status location
  for url in https://media.mkety.com/ https://media.mkety.com/login https://media.mkety.com/signup https://media.mkety.com/enterprise; do
    curl -fsS --retry 3 --retry-delay 3 --max-time 30 "$url" >/dev/null || return 1
  done
  status=$(curl -sS --max-time 30 --output /dev/null --write-out '%{http_code}' https://assets.mkety.app/not-a-tenant/not-a-bucket/not-a-file) || return 1
  test "$status" = 404 || return 1
  rm -f "$tmp/login.headers" "$tmp/login.cookies"
  status=$(curl -sS --max-time 30 --dump-header "$tmp/login.headers" --cookie-jar "$tmp/login.cookies" --output /dev/null --write-out '%{http_code}' -X POST https://media.mkety.com/api/operator/login --data-urlencode "accessKey=$MEDIA_OPERATOR_ACCESS_KEY") || return 1
  location=$(awk 'tolower($1)=="location:" {gsub(/\r/,"",$2); print $2}' "$tmp/login.headers")
  test "$status" = 303 || return 1
  [[ "$location" == "https://media.mkety.com/operator" || "$location" == "/operator" ]] || return 1
  grep -q mkety_media_operator "$tmp/login.cookies" || return 1
  status=$(curl -sS --max-time 30 --cookie "$tmp/login.cookies" --output /dev/null --write-out '%{http_code}' https://media.mkety.com/operator) || return 1
  test "$status" = 200
}
smoke
echo "Pre-release public endpoints and current operator key verified."

# Capture a small sample of existing public assets; never print customer URLs.
sql="SELECT t.slug AS tenant_slug,b.slug AS bucket_slug,o.object_key,o.size_bytes FROM media_objects o JOIN media_buckets b ON b.id=o.bucket_id JOIN media_tenants t ON t.id=b.tenant_id WHERE t.status='active' AND b.public_read=1 AND b.pool_key='r2-global' AND o.status='ready' ORDER BY o.id LIMIT 3"
curl -fsS "$base/d1/database/$d1/query" "${auth[@]}" -H "Content-Type: application/json" --data "$(jq -nc --arg sql "$sql" '{sql:$sql}')" | jq -e 'select(.success)|.result[0].results' > "$tmp/assets.json"
python3 scripts/release-asset-smoke.py "$tmp/assets.json" "$tmp/asset-baseline.json" before

# Apply additive tables/indexes only. Do not rerun old copy or integration migrations.
npx wrangler d1 execute mkety-media --remote --file=migrations/20261216-safe-enforcement.sql --config wrangler.production.jsonc --yes

# Upload all versions before promoting any of them. Existing routes, crons and secrets stay in place.
for i in "${!workers[@]}"; do
  output="$tmp/version-$i.jsonl"
  extra=()
  if [[ "${workers[$i]}" == "mkety-media-maintenance" ]]; then
    # The staged version alone receives configured notice credentials. Other
    # existing bindings/secrets remain inherited; never print the secret file.
    jq -n '(env.MEDIA_TELEGRAM_BOT_TOKEN//"") as $tg | (env.MEDIA_MKETY_MAIL_API_KEY//"") as $mail | (if $tg=="" then {} else {MEDIA_TELEGRAM_BOT_TOKEN:$tg} end) + (if $mail=="" then {} else {MEDIA_MKETY_MAIL_API_KEY:$mail} end)' > "$tmp/notice-secrets.json"
    if [[ "$(jq length "$tmp/notice-secrets.json")" != 0 ]]; then
      extra+=(--secrets-file "$tmp/notice-secrets.json")
    fi
  fi
  WRANGLER_OUTPUT_FILE_PATH="$output" npx wrangler versions upload --config "${configs[$i]}" --keep-vars "${extra[@]}" --message "Media release $GITHUB_SHA"
  new[$i]=$(jq -ers '[.[]|select(.type=="version-upload")]|last|.version_id|select(type=="string" and length>0)' "$output")
  test "${new[$i]}" != "${old[$i]}"
  version_bindings "${workers[$i]}" "${new[$i]}" > "$tmp/new-bindings-$i.json"
  jq -ec '.quota' "$tmp/new-bindings-$i.json" > "$tmp/new-quota-$i.json"
  # Never promote a version that lost an existing secret binding or changed
  # a previously bound database, KV namespace, bucket, dataset or service.
  jq -e --slurpfile old "$tmp/old-bindings-$i.json" '
    .required as $next | $old[0].required | all(. as $binding | $next|index($binding)!=null)
  ' "$tmp/new-bindings-$i.json" >/dev/null
  # Before promotion confirm that each staged version carries the exact same
  # month/tenant/batch configuration as the generated config.
  jq -e --slurpfile config "${configs[$i]}" '
    . as $live | $config[0].vars as $expected |
    ["MEDIA_DELIVERY_QUOTA_START_MONTH","MEDIA_DELIVERY_QUOTA_TENANTS","MEDIA_DELIVERY_QUOTA_BATCH"] |
    all(. as $key | ($live[$key]//"")==($expected[$key]//""))
  ' "$tmp/new-quota-$i.json" >/dev/null
done

# Fail if any other deployment happened while this release was building.
for i in "${!workers[@]}"; do
  test "$(active_version "${workers[$i]}")" = "${old[$i]}"
done

# Activate delivery, then portal, then maintenance. Roll back only our own promoted versions on failure.
for i in "${!workers[@]}"; do
  promoted+=("$i")
  npx wrangler versions deploy "${new[$i]}@100%" --config "${configs[$i]}" --yes --message "Media release $GITHUB_SHA"
  test "$(active_version "${workers[$i]}")" = "${new[$i]}"
done

# Propagation is asynchronous; use bounded retries on the release smoke only.
verified=false
for attempt in 1 2 3 4 5; do
  if smoke && python3 scripts/release-asset-smoke.py "$tmp/assets.json" "$tmp/asset-baseline.json" after; then
    verified=true
    break
  fi
  sleep 5
done
test "$verified" = true
echo "Media release verified: all three Worker versions, operator authentication, and existing public asset sample."
