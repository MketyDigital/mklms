import { readFile, writeFile } from "node:fs/promises";

const [d1Id, kvId, r2Bucket] = process.argv.slice(2);
if (!d1Id || !kvId || !r2Bucket) throw new Error("Usage: node prepare-production-config.mjs <d1Id> <kvId> <r2Bucket>");

async function load(name) {
  return JSON.parse(await readFile(name, "utf8"));
}

async function save(name, value) {
  await writeFile(name, JSON.stringify(value, null, 2) + "\n");
}

// Use the identical exact-metering configuration on all three Workers.
const start=String(process.env.MEDIA_DELIVERY_QUOTA_START_MONTH||"").trim();
const tenants=[...new Set(String(process.env.MEDIA_DELIVERY_QUOTA_TENANTS||"").split(",").map(s=>s.trim()).filter(Boolean))].sort();
if(Boolean(start)!==Boolean(tenants.length)|| (start&&!/^\d{4}-(0[1-9]|1[0-2])-01$/.test(start))||tenants.length>50||tenants.some(id=>!/^[A-Za-z0-9_-]{1,128}$/.test(id))) throw new Error("Invalid exact metering selection; no wildcard or batch mode");
const quotaVars={MEDIA_DELIVERY_QUOTA_START_MONTH:start,MEDIA_DELIVERY_QUOTA_TENANTS:tenants.join(","),MEDIA_DELIVERY_QUOTA_BATCH:"false"};
const shadowVars={
  MEDIA_DELIVERY_QUOTA_SHADOW_FROM:String(process.env.MEDIA_DELIVERY_QUOTA_SHADOW_FROM||""),
  MEDIA_DELIVERY_QUOTA_SHADOW_UNTIL:String(process.env.MEDIA_DELIVERY_QUOTA_SHADOW_UNTIL||""),
  MEDIA_DELIVERY_QUOTA_SHADOW_TENANTS:String(process.env.MEDIA_DELIVERY_QUOTA_SHADOW_TENANTS||""),
};

const portal = await load("wrangler.jsonc");
portal.d1_databases[0].database_id = d1Id;
portal.kv_namespaces[0].id = kvId;
portal.r2_buckets[0].bucket_name = r2Bucket;
portal.vars = { ...(portal.vars ?? {}), MEDIA_R2_ENABLED: "true", MEDIA_DEFAULT_POOL_KEY: "r2-global", ...quotaVars };
portal.routes = [{ pattern: "media.mkety.com", custom_domain: true }];
await save("wrangler.production.jsonc", portal);

const assets = await load("wrangler.delivery.jsonc");
assets.d1_databases[0].database_id = d1Id;
assets.kv_namespaces[0].id = kvId;
assets.r2_buckets[0].bucket_name = r2Bucket;
assets.vars = { ...(assets.vars ?? {}), MEDIA_R2_ENABLED: "true", ...quotaVars, ...shadowVars };
assets.routes = [{ pattern: "assets.mkety.app", custom_domain: true }];
await save("wrangler.delivery.production.jsonc", assets);

const maintenance = await load("wrangler.maintenance.jsonc");
maintenance.d1_databases[0].database_id = d1Id;
maintenance.kv_namespaces[0].id = kvId;
maintenance.r2_buckets[0].bucket_name = r2Bucket;
// Existing bot notifications are enabled by default when its configured key is available;
// email activation requires separate acceptance and explicit opt-in.
const notices=process.env.MEDIA_CUSTOMER_NOTICES;
maintenance.vars={...(maintenance.vars??{}),...quotaVars,MEDIA_CUSTOMER_NOTICES:notices==="false"?"false":notices==="true"||Boolean(process.env.MEDIA_TELEGRAM_BOT_TOKEN)?"true":"false",MEDIA_CUSTOMER_EMAIL_NOTICES:process.env.MEDIA_CUSTOMER_EMAIL_NOTICES==="true"?"true":"false"};
await save("wrangler.maintenance.production.jsonc", maintenance);
