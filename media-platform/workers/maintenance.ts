import { quotaEnabled } from "./delivery-quota";

import { notifyCustomers, type NoticeEnv } from "./notifications";

interface Env extends NoticeEnv {
  MEDIA_DB:D1Database;
  BUCKET_DIRECTORY:KVNamespace;
  MEDIA_R2_BUCKET?:R2Bucket;
  CLOUDFLARE_ACCOUNT_ID?:string;
  CLOUDFLARE_API_TOKEN?:string;
}

type UsageRow={
  tenantId:string;
  day:string;
  requests:number;
  bytes:number;
};

function uid(){return crypto.randomUUID();}

async function analyticsRows(env:Env):Promise<UsageRow[]>{
  if(!env.CLOUDFLARE_ACCOUNT_ID||!env.CLOUDFLARE_API_TOKEN) throw new Error("Media analytics credentials unavailable");
  const sql=[
    "SELECT index1 AS tenantId, toDate(timestamp) AS day,",
    "SUM(double1 * _sample_interval) AS requests,",
    "SUM(double2 * _sample_interval) AS bytes",
    "FROM mkety_media_usage",
    new Date().getUTCHours()===0 && new Date().getUTCMinutes()<15 ? "WHERE timestamp >= toStartOfMonth(now())" : "WHERE timestamp >= greatest(toStartOfMonth(now()), toStartOfDay(now() - INTERVAL 2 DAY))",
    "GROUP BY tenantId, day",
    "ORDER BY day ASC"
  ].join(" ");
  const response=await fetch("https://api.cloudflare.com/client/v4/accounts/"+env.CLOUDFLARE_ACCOUNT_ID+"/analytics_engine/sql",{
    method:"POST",
    headers:{Authorization:"Bearer "+env.CLOUDFLARE_API_TOKEN},
    body:sql,
  });
  if(!response.ok) throw new Error("Analytics Engine query failed: "+response.status);
  const payload=await response.json() as any;
  return Array.isArray(payload?.data)?payload.data.map((row:any)=>({
    tenantId:String(row.tenantId||""),
    day:String(row.day||""),
    requests:Math.round(Number(row.requests)||0),
    bytes:Math.round(Number(row.bytes)||0),
  })).filter((row:UsageRow)=>row.tenantId&&row.day):[];
}

async function syncUsage(env:Env){
  const rows=await analyticsRows(env);
  for(let i=0;i<rows.length;i+=50){
    await env.MEDIA_DB.batch(rows.slice(i,i+50).map(row=>env.MEDIA_DB.prepare(
      "INSERT INTO media_usage_daily (tenant_id,usage_date,delivery_requests,delivered_bytes) VALUES (?,?,?,?) ON CONFLICT(tenant_id,usage_date) DO UPDATE SET delivery_requests=excluded.delivery_requests,delivered_bytes=excluded.delivered_bytes WHERE media_usage_daily.delivery_requests<>excluded.delivery_requests OR media_usage_daily.delivered_bytes<>excluded.delivered_bytes"
    ).bind(row.tenantId,row.day,row.requests,row.bytes)));
  }
}

async function getSetting(env:Env,key:string,fallback:any){
  const row=await env.MEDIA_DB.prepare("SELECT value_json FROM media_operator_settings WHERE key=? LIMIT 1").bind(key).first<any>();
  if(!row?.value_json) return fallback;
  try{return JSON.parse(String(row.value_json));}catch{return fallback;}
}

function addMonths(date:Date,months:number){
  const next=new Date(date); const day=next.getUTCDate();
  next.setUTCDate(1); next.setUTCMonth(next.getUTCMonth()+months);
  const maxDay=new Date(Date.UTC(next.getUTCFullYear(),next.getUTCMonth()+1,0)).getUTCDate();
  next.setUTCDate(Math.min(day,maxDay)); return next;
}

async function ensureRenewalInvoice(env:Env,tenant:any,terms:any[]){
  if(!tenant.current_period_end) return;
  const end=new Date(String(tenant.current_period_end));
  if(end.getTime()-Date.now()>7*24*60*60*1000) return;

  const existing=await env.MEDIA_DB.prepare(
    "SELECT i.id FROM media_invoices i LEFT JOIN media_purchases p ON p.invoice_id=i.id WHERE i.tenant_id=? AND i.status='pending' AND COALESCE(p.purchase_type,'subscription')='subscription' AND datetime(i.created_at)>=datetime(?,'-14 days') LIMIT 1"
  ).bind(String(tenant.id),String(tenant.current_period_end)).first();
  if(existing) return;

  const months=Number(tenant.billing_term_months||1);
  const term=terms.find((item:any)=>Number(item.months)===months)||{discountPercent:0};
  const monthly=Number(tenant.custom_monthly_usd??tenant.monthly_usd);
  const amount=Math.round(monthly*months*(1-Number(term.discountPercent||0)/100)*100)/100;
  const reference="MKM-"+uid().replace(/-/g,"").slice(0,10).toUpperCase();
  const invoiceId=uid();
  await env.MEDIA_DB.batch([
    env.MEDIA_DB.prepare(
      "INSERT INTO media_invoices (id,tenant_id,reference,amount_usd,payment_method,status,due_at) VALUES (?,?,?,?,'invoice','pending',?)"
    ).bind(invoiceId,String(tenant.id),reference,amount,String(tenant.current_period_end)),
    env.MEDIA_DB.prepare("INSERT INTO media_purchases (invoice_id,tenant_id,purchase_type) VALUES (?,?,'subscription')")
      .bind(invoiceId,String(tenant.id)),
  ]);
}

async function syncTenantRouteBlock(env:Env,tenantId:string,blocked:boolean,tenantSlug:string){
  const buckets=await env.MEDIA_DB.prepare("SELECT id,slug,pool_key,prefix,cache_control FROM media_buckets WHERE tenant_id=?").bind(tenantId).all<any>();
  for(const bucket of buckets.results||[]){
    const key=tenantSlug+"/"+String(bucket.slug);
    const desired={
      tenantId,
      bucketId:String(bucket.id),
      poolKey:String(bucket.pool_key),
      prefix:String(bucket.prefix),
      cacheControl:String(bucket.cache_control),
      deliveryBlocked:blocked,
    };
    const existing=await env.BUCKET_DIRECTORY.get<typeof desired>(key,"json");
    if(existing && existing.tenantId===desired.tenantId && existing.bucketId===desired.bucketId && existing.poolKey===desired.poolKey && existing.prefix===desired.prefix && existing.cacheControl===desired.cacheControl && existing.deliveryBlocked===desired.deliveryBlocked) continue;
    await env.BUCKET_DIRECTORY.put(key,JSON.stringify(desired));
  }
  await env.MEDIA_DB.prepare("INSERT INTO media_route_sync_state (tenant_id,tenant_slug,blocked,synced_at) VALUES (?,?,?,datetime('now')) ON CONFLICT(tenant_id) DO UPDATE SET tenant_slug=excluded.tenant_slug,blocked=excluded.blocked,synced_at=excluded.synced_at").bind(tenantId,tenantSlug,blocked?1:0).run();
}

async function enforce(env:Env){
  const enforcement=await getSetting(env,"enforcement",{graceDays:3,suspendDeliveryAfterGrace:true});
  const terms=await getSetting(env,"billing_terms",[
    {months:1,discountPercent:0},{months:3,discountPercent:3},{months:6,discountPercent:5},{months:12,discountPercent:8}
  ]);

  const tenants=await env.MEDIA_DB.prepare(
    "SELECT t.id,t.slug,t.status,rs.tenant_slug AS synced_slug,rs.blocked AS synced_blocked,rs.synced_at,p.monthly_usd,p.storage_bytes,p.delivery_bytes,p.delivery_requests,COALESCE(c.overage_mode,p.overage_mode) AS overage_mode,c.monthly_usd AS custom_monthly_usd,c.storage_bytes AS custom_storage_bytes,c.delivery_bytes AS custom_delivery_bytes,c.delivery_requests AS custom_delivery_requests,c.billing_term_months,s.status AS subscription_status,s.current_period_end FROM media_tenants t JOIN media_plans p ON p.code=t.plan_code LEFT JOIN media_tenant_commercial_terms c ON c.tenant_id=t.id LEFT JOIN media_subscriptions s ON s.tenant_id=t.id LEFT JOIN media_route_sync_state rs ON rs.tenant_id=t.id WHERE t.status IN ('pending','active','suspended','closed')"
  ).all<any>();

  for(const tenant of tenants.results||[]){
    const syncIfChanged=async(blocked:boolean)=>{
      const last=Date.parse(String(tenant.synced_at||"").replace(" ","T")+"Z");
      if(String(tenant.synced_slug||"")===String(tenant.slug) && tenant.synced_blocked!==null && Number(tenant.synced_blocked)===(blocked?1:0) && Number.isFinite(last) && Date.now()-last<24*60*60*1000) return;
      await syncTenantRouteBlock(env,String(tenant.id),blocked,String(tenant.slug));
    };
    if(tenant.status==='closed' || tenant.status==='pending') { await syncIfChanged(true); continue; }
    await ensureRenewalInvoice(env,tenant,terms as any[]);

    const now=Date.now();
    const periodEnd=tenant.current_period_end?new Date(String(tenant.current_period_end)).getTime():0;
    let subscriptionStatus=String(tenant.subscription_status||"pending");
    const accountStatus=String(tenant.status);

    if(subscriptionStatus==="active" && periodEnd>0 && periodEnd<=now){
      subscriptionStatus="past_due";
      const expired=await env.MEDIA_DB.prepare("UPDATE media_subscriptions SET status='past_due',updated_at=datetime('now') WHERE tenant_id=? AND status='active' AND datetime(current_period_end)<=datetime('now')").bind(String(tenant.id)).run();
      if(!expired.meta.changes) continue;
    }

    const graceDays=Math.max(0,Number(enforcement.graceDays||0));
    const graceEnd=periodEnd+graceDays*24*60*60*1000;
    const paymentBlocked=Boolean(enforcement.suspendDeliveryAfterGrace) && subscriptionStatus==="past_due" && now>graceEnd;

    const usage=await env.MEDIA_DB.prepare(
      "SELECT COALESCE(SUM(delivered_bytes),0) AS delivery_bytes,COALESCE(SUM(delivery_requests),0) AS delivery_requests FROM media_usage_daily WHERE tenant_id=? AND usage_date>=date('now','start of month')"
    ).bind(String(tenant.id)).first<any>();

    const addons=await env.MEDIA_DB.prepare(
      "SELECT COALESCE(SUM(delivery_bytes),0) AS delivery_bytes,COALESCE(SUM(delivery_requests),0) AS delivery_requests FROM media_tenant_addons WHERE tenant_id=? AND datetime(starts_at)<=datetime('now') AND datetime(ends_at)>datetime('now')"
    ).bind(String(tenant.id)).first<any>();

    const deliveryLimit=Number(tenant.custom_delivery_bytes??tenant.delivery_bytes)+Number(addons?.delivery_bytes??0);
    const requestLimit=Number(tenant.custom_delivery_requests??tenant.delivery_requests)+Number(addons?.delivery_requests??0);
    // The opted-in ledger enforces delivery directly; sampled analytics must not override it.
    const ledgerEnforced=tenant.overage_mode==='hard-cap' && quotaEnabled(env,String(tenant.id),now);
    const usageBlocked=!ledgerEnforced && (Number(usage?.delivery_bytes||0)>=deliveryLimit || Number(usage?.delivery_requests||0)>=requestLimit);

    const deliveryBlocked=usageBlocked || paymentBlocked || accountStatus==="suspended";
    await syncIfChanged(deliveryBlocked);

    // Billing restrictions are represented by subscription state, not the
    // administrative tenant status. Renewal must not lift an operator suspension.
  }

  const expired=await env.MEDIA_DB.prepare(
    "SELECT id,reservation_key,provider_upload_id,storage_key FROM media_quota_reservations WHERE committed_at IS NULL AND datetime(expires_at)<datetime('now','-1 hour') LIMIT 200"
  ).all<any>();
  for(const row of expired.results||[]){
    if(row.provider_upload_id&&row.storage_key&&env.MEDIA_R2_BUCKET){
      try{
        // Preserve completed objects if DB finalization was interrupted.
        if(await env.MEDIA_R2_BUCKET.head(String(row.storage_key))) continue;
        await env.MEDIA_R2_BUCKET.resumeMultipartUpload(String(row.storage_key),String(row.provider_upload_id)).abort();
      }catch(error){ console.error("Expired upload reconciliation failed",error); continue; }
    }
    if(!row.provider_upload_id) continue; // Preserve presigned-provider reservations for explicit reconciliation.
    await env.MEDIA_DB.batch([
      env.MEDIA_DB.prepare("DELETE FROM media_objects WHERE id=? AND status='pending'").bind(String(row.reservation_key)),
      env.MEDIA_DB.prepare("DELETE FROM media_quota_reservations WHERE id=? AND committed_at IS NULL").bind(String(row.id)),
    ]);
  }
  await env.MEDIA_DB.prepare("DELETE FROM media_sessions WHERE datetime(expires_at)<datetime('now','-7 days')").run();
}

export default {
  async scheduled(_event:ScheduledEvent,env:Env,ctx:ExecutionContext){
    ctx.waitUntil((async()=>{
      let analyticsFresh=false;
      try{await syncUsage(env);analyticsFresh=true;}catch(error){console.error("usage sync",error);}
      try{await enforce(env);}catch(error){console.error("enforcement",error);}
      // Reuse the existing cron; evaluate service notices only once per hour.
      if(new Date(_event.scheduledTime).getUTCMinutes()===0 && env.MEDIA_CUSTOMER_NOTICES==="true"){
        try{
          const policy=await getSetting(env,"enforcement",{warning70:true,warning85:true,warning95:true});
          await notifyCustomers(env,analyticsFresh,policy);
        }catch{console.error("Media customer notice processing failed");}
      }
    })());
  },
  async fetch(){
    return new Response("Not Found",{status:404});
  }
};
