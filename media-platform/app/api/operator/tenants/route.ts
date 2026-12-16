import { NextResponse } from "next/server";
import { isOperator } from "../../../../src/auth/operator";
import { getMediaDb, getMediaEnv } from "../../../../src/lib/postgres";
import { calculateTermPrice, getSetting } from "../../../../src/lib/operator-settings";
import { getTenantState } from "../../../../src/lib/tenant-state";

function gb(value:FormDataEntryValue|null){
  if(value===null || String(value).trim()==="") return null;
  const n=Number(value);
  return Number.isFinite(n)&&n>=0?Math.round(n*1024**3):null;
}

export async function POST(request:Request){
  if(!(await isOperator())) return NextResponse.redirect(new URL("/operator/login",request.url),303);
  const form=await request.formData();
  const tenantId=String(form.get("tenantId")||"");
  const status=String(form.get("status")||"active");
  const requestedSlug=String(form.get("slug")||"").toLowerCase().trim();
  if(!/^[a-z0-9][a-z0-9-]{1,62}$/.test(requestedSlug)) return NextResponse.redirect(new URL("/operator?error=slug",request.url),303);
  const db=getMediaDb();
  const current=await db.prepare("SELECT plan_code,slug FROM media_tenants WHERE id=? LIMIT 1").bind(tenantId).first<any>();
  if(!current) return NextResponse.redirect(new URL("/operator?error=tenant",request.url),303);

  const customPriceRaw=String(form.get("monthlyUsd")||"").trim();
  const displayName=String(form.get("displayName")||"").trim();
  const customMonthly=customPriceRaw===""?null:Number(customPriceRaw);
  const maxObjectBytes=gb(form.get("maxObjectGb"));
  const term=Number(form.get("term")||1);
  const infrastructure=String(form.get("infrastructure")||"automatic");
  const enterprise=form.get("enterprise")==="on"?1:0;

  if(!["pending","active","suspended","closed"].includes(status)||!["automatic","regional","dedicated"].includes(infrastructure)||![1,3,6,12].includes(term)|| (customMonthly!==null&&(!Number.isFinite(customMonthly)||customMonthly<0))) return NextResponse.redirect(new URL("/operator?error=tenant",request.url),303);
  for(const key of ["storageGb","deliveryGb","maxObjectGb","requests","buckets","seats"]){
    const raw=String(form.get(key)||"").trim(); if(!raw) continue;
    const n=Number(raw); const valid=key.endsWith("Gb")?Number.isSafeInteger(Math.round(n*1024**3)):Number.isSafeInteger(n);
    if(!Number.isFinite(n)||n<0||!valid||(key==="seats"&&n<1)||(key==="maxObjectGb"&&(n<=0||n>5))) return NextResponse.redirect(new URL("/operator?error=tenant",request.url),303);
  }
  const buckets=await db.prepare("SELECT id,slug,pool_key,prefix,cache_control FROM media_buckets WHERE tenant_id=?").bind(tenantId).all<any>();

  await db.batch([
    db.prepare("UPDATE media_tenants SET status=?,slug=? WHERE id=?").bind(status,requestedSlug,tenantId),
    db.prepare(
      "INSERT INTO media_tenant_commercial_terms (tenant_id,base_plan_code,display_name,monthly_usd,storage_bytes,delivery_bytes,delivery_requests,logical_buckets,team_seats,max_object_bytes,overage_mode,enterprise_features,infrastructure_mode,preferred_pool_key,billing_term_months,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now')) ON CONFLICT(tenant_id) DO UPDATE SET display_name=excluded.display_name,monthly_usd=excluded.monthly_usd,storage_bytes=excluded.storage_bytes,delivery_bytes=excluded.delivery_bytes,delivery_requests=excluded.delivery_requests,logical_buckets=excluded.logical_buckets,team_seats=excluded.team_seats,max_object_bytes=excluded.max_object_bytes,overage_mode=excluded.overage_mode,enterprise_features=excluded.enterprise_features,infrastructure_mode=excluded.infrastructure_mode,preferred_pool_key=excluded.preferred_pool_key,billing_term_months=excluded.billing_term_months,updated_at=datetime('now')"
    ).bind(
      tenantId,
      String(current.plan_code),
      displayName||null,
      customMonthly,
      gb(form.get("storageGb")),
      gb(form.get("deliveryGb")),
      form.get("requests")?Number(form.get("requests")):null,
      form.get("buckets")?Number(form.get("buckets")):null,
      form.get("seats")?Number(form.get("seats")):null,
      maxObjectBytes===null?null:Math.min(5*1024**3,maxObjectBytes),
      "hard-cap",
      enterprise,
      infrastructure,
      String(form.get("preferredPoolKey")||"r2-global"),
      [1,3,6,12].includes(term)?term:1,
    ),
    db.prepare("INSERT INTO media_audit_log (id,tenant_id,actor_type,actor_id,action,target_type,target_id) VALUES (?,?,'operator','operator','tenant.commercial.updated','tenant',?)")
      .bind(crypto.randomUUID(),tenantId,tenantId),
  ]);
  const effectiveMonthly=customMonthly===null
    ? Number((await db.prepare("SELECT monthly_usd FROM media_plans WHERE code=? LIMIT 1").bind(String(current.plan_code)).first<any>())?.monthly_usd||0)
    : customMonthly;
  const pending=await db.prepare("SELECT i.id FROM media_invoices i LEFT JOIN media_purchases p ON p.invoice_id=i.id WHERE i.tenant_id=? AND i.status='pending' AND i.payment_method='invoice' AND i.checkout_provider IS NULL AND COALESCE(p.purchase_type,'subscription')='subscription' ORDER BY i.created_at DESC LIMIT 1").bind(tenantId).first<any>();
  if(pending && effectiveMonthly>0){
    const amount=await calculateTermPrice(effectiveMonthly,[1,3,6,12].includes(term)?term:1);
    await db.prepare("UPDATE media_invoices SET amount_usd=?,amount_local=NULL,local_currency=NULL,payment_method='invoice',updated_at=datetime('now') WHERE id=? AND status='pending' AND payment_method='invoice' AND checkout_provider IS NULL")
      .bind(amount,String(pending.id)).run();
  }

  await db.prepare("DELETE FROM media_route_sync_state WHERE tenant_id=?").bind(tenantId).run();
  const directory=getMediaEnv().BUCKET_DIRECTORY;
  if(directory && (String(current.slug)!==requestedSlug || status!=="active")){
    let blocked=status!=="active";
    if(!blocked){
      // A slug edit must never reopen a quota- or billing-blocked route.
      const state=await getTenantState(tenantId);
      const policy=await getSetting("enforcement",{graceDays:3,suspendDeliveryAfterGrace:true});
      const end=Date.parse(state.renewalAt||"");
      const expired=Number.isFinite(end) && end<=Date.now();
      const pastDue=state.subscriptionStatus==="past_due" || (state.subscriptionStatus==="active" && expired);
      const graceEnd=end+Math.max(0,Number(policy.graceDays)||0)*86400000;
      const paymentBlocked=Boolean(policy.suspendDeliveryAfterGrace) && pastDue && (!Number.isFinite(end)||Date.now()>graceEnd);
      blocked=paymentBlocked || state.deliveryUsedBytes>=state.deliveryLimitBytes || state.requestsUsed>=state.requestLimit;
    }
    for(const bucket of buckets.results||[]){
      const oldKey=String(current.slug)+"/"+String(bucket.slug);
      const newKey=requestedSlug+"/"+String(bucket.slug);
      await directory.put(newKey,JSON.stringify({
        tenantId,
        bucketId:String(bucket.id),
        poolKey:String(bucket.pool_key),
        prefix:String(bucket.prefix),
        cacheControl:String(bucket.cache_control),
        deliveryBlocked:blocked,
      }));
      if(oldKey!==newKey) await directory.delete(oldKey);
    }
  }

  return NextResponse.redirect(new URL("/operator?saved=tenant",request.url),303);
}
