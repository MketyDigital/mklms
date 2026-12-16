import { getMediaDb, getMediaEnv } from "../lib/postgres";
import { getTenantState } from "../lib/tenant-state";

export async function settleInvoice(input:{
  invoiceId:string;
  provider:"nowpayments"|"bank_transfer"|"flutterwave"|"kora";
  paymentId:string;
  approvedBy?:string;
}){
  const db=getMediaDb();
  const invoice=await db.prepare(
    "SELECT i.id,i.tenant_id,i.status,i.provider_payment_id,c.billing_term_months,s.current_period_end,p.purchase_type,p.target_plan_code,p.addon_code,p.metadata_json FROM media_invoices i LEFT JOIN media_tenant_commercial_terms c ON c.tenant_id=i.tenant_id LEFT JOIN media_subscriptions s ON s.tenant_id=i.tenant_id LEFT JOIN media_purchases p ON p.invoice_id=i.id WHERE i.id=? LIMIT 1"
  ).bind(input.invoiceId).first<any>();

  if(!invoice) throw new Error("Invoice not found");
  if(invoice.status==="paid") return {ok:true,alreadyPaid:true,matchedPayment:String(invoice.provider_payment_id||"")===input.paymentId};
  if(invoice.status!=="pending") return {ok:false,notPayable:true,invoiceStatus:String(invoice.status)};

  const purchaseType=String(invoice.purchase_type||"subscription");
  const legacyProvider=input.provider==="flutterwave"||input.provider==="kora"?"invoice":input.provider;
  const now=new Date();
  const nowIso=now.toISOString();
  const claimId=crypto.randomUUID();
  const statements:any[]=[
    db.prepare("INSERT INTO media_audit_log (id,tenant_id,actor_type,actor_id,action,target_type,target_id,metadata_json) SELECT ?,tenant_id,'payment',?,'invoice.settled','invoice',?,? FROM media_invoices WHERE id=? AND status='pending' AND NOT EXISTS (SELECT 1 FROM media_invoices other WHERE other.id<>media_invoices.id AND other.status='paid' AND COALESCE(other.checkout_provider,other.payment_method)=? AND other.provider_payment_id=?)").bind(claimId,input.approvedBy||input.provider,input.invoiceId,JSON.stringify({provider:input.provider,paymentId:input.paymentId,purchaseType}),input.invoiceId,input.provider,input.paymentId),
    db.prepare("UPDATE media_invoices SET status='paid',payment_method=?,checkout_provider=?,provider_payment_id=?,paid_at=?,approved_by=?,updated_at=? WHERE id=? AND status='pending' AND NOT EXISTS (SELECT 1 FROM media_invoices other WHERE other.id<>media_invoices.id AND other.status='paid' AND COALESCE(other.checkout_provider,other.payment_method)=? AND other.provider_payment_id=?) AND EXISTS (SELECT 1 FROM media_audit_log WHERE id=?)")
      .bind(legacyProvider,input.provider,input.paymentId,nowIso,input.approvedBy||null,nowIso,input.invoiceId,input.provider,input.paymentId,claimId),
  ];

  let periodEnd:string|null=invoice.current_period_end?String(invoice.current_period_end):null;

  if(purchaseType==="plan_upgrade"){
    const targetPlan=String(invoice.target_plan_code||"");
    if(!targetPlan) throw new Error("Upgrade target is missing");
    statements.push(
      db.prepare("UPDATE media_tenants SET plan_code=? WHERE id=? AND EXISTS (SELECT 1 FROM media_invoices WHERE id=? AND status='paid' AND provider_payment_id=? AND EXISTS (SELECT 1 FROM media_audit_log WHERE id=? AND action='invoice.settled'))").bind(targetPlan,String(invoice.tenant_id),input.invoiceId,input.paymentId,claimId),
      db.prepare("UPDATE media_tenant_commercial_terms SET base_plan_code=?,display_name=NULL,monthly_usd=NULL,storage_bytes=NULL,delivery_bytes=NULL,delivery_requests=NULL,logical_buckets=NULL,team_seats=NULL,max_object_bytes=NULL,enterprise_features=0,infrastructure_mode='automatic',preferred_pool_key='r2-global',updated_at=datetime('now') WHERE tenant_id=? AND EXISTS (SELECT 1 FROM media_invoices WHERE id=? AND status='paid' AND provider_payment_id=? AND EXISTS (SELECT 1 FROM media_audit_log WHERE id=? AND action='invoice.settled'))").bind(targetPlan,String(invoice.tenant_id),input.invoiceId,input.paymentId,claimId),
      db.prepare("UPDATE media_subscriptions SET status='active',payment_provider=?,checkout_provider=?,updated_at=? WHERE tenant_id=? AND EXISTS (SELECT 1 FROM media_invoices WHERE id=? AND status='paid' AND provider_payment_id=? AND EXISTS (SELECT 1 FROM media_audit_log WHERE id=? AND action='invoice.settled'))").bind(legacyProvider,input.provider,nowIso,String(invoice.tenant_id),input.invoiceId,input.paymentId,claimId),
    );
  } else if(purchaseType==="addon"){
    const addonCode=String(invoice.addon_code||"");
    const snapshot=JSON.parse(String(invoice.metadata_json||'{}'));
    const hasSnapshot=[snapshot.storage_bytes,snapshot.delivery_bytes,snapshot.delivery_requests].every(n=>Number.isSafeInteger(n)&&n>=0);
    const addon=hasSnapshot?snapshot:await db.prepare("SELECT * FROM media_addon_products WHERE code=? LIMIT 1").bind(addonCode).first<any>();
    if(!addon) throw new Error("Add-on product is unavailable");
    if(!periodEnd || new Date(periodEnd).getTime()<=Date.now()) throw new Error("Active paid period required for add-on");
    statements.push(
      db.prepare("INSERT INTO media_tenant_addons (id,tenant_id,product_code,storage_bytes,delivery_bytes,delivery_requests,starts_at,ends_at,invoice_id) SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM media_invoices WHERE id=? AND status='paid' AND provider_payment_id=? AND EXISTS (SELECT 1 FROM media_audit_log WHERE id=? AND action='invoice.settled')) AND NOT EXISTS (SELECT 1 FROM media_tenant_addons WHERE invoice_id=?)")
        .bind(crypto.randomUUID(),String(invoice.tenant_id),addonCode,Number(addon.storage_bytes||0),Number(addon.delivery_bytes||0),Number(addon.delivery_requests||0),nowIso,periodEnd,input.invoiceId,input.invoiceId,input.paymentId,claimId,input.invoiceId)
    );
  } else {
    const months=Number(invoice.billing_term_months||1);
    if(![1,3,6,12].includes(months)) throw new Error("Unsupported billing term");
    // Calculate from the subscription row inside the settlement transaction.
    // Two different paid invoices must each extend the latest paid period.
    statements.push(
      db.prepare("UPDATE media_tenants SET status='active' WHERE id=? AND status IN ('pending','active') AND EXISTS (SELECT 1 FROM media_invoices WHERE id=? AND status='paid' AND provider_payment_id=? AND EXISTS (SELECT 1 FROM media_audit_log WHERE id=? AND action='invoice.settled'))").bind(String(invoice.tenant_id),input.invoiceId,input.paymentId,claimId),
      db.prepare("UPDATE media_subscriptions SET status='active',payment_provider=?,checkout_provider=?,current_period_end=(WITH renewal(base,months) AS (SELECT CASE WHEN julianday(current_period_end)>julianday(?) THEN current_period_end ELSE ? END,?), target AS (SELECT base,date(base,'start of month',printf('+%d months',months)) AS first_day FROM renewal) SELECT date(first_day,printf('+%d days',MIN(CAST(strftime('%d',base) AS INTEGER),CAST(strftime('%d',date(first_day,'+1 month','-1 day')) AS INTEGER))-1))||'T'||strftime('%H:%M:%fZ',base) FROM target),updated_at=? WHERE tenant_id=? AND EXISTS (SELECT 1 FROM media_invoices WHERE id=? AND status='paid' AND provider_payment_id=? AND EXISTS (SELECT 1 FROM media_audit_log WHERE id=? AND action='invoice.settled'))")
        .bind(legacyProvider,input.provider,nowIso,nowIso,months,nowIso,String(invoice.tenant_id),input.invoiceId,input.paymentId,claimId),
    );
  }



  const outcome=await db.batch(statements);
  if(!outcome[1].meta.changes && outcome[0].meta.changes) throw new Error("Settlement claim conflict");

  const settled=await db.prepare("SELECT i.status,i.provider_payment_id,s.current_period_end FROM media_invoices i LEFT JOIN media_subscriptions s ON s.tenant_id=i.tenant_id WHERE i.id=? LIMIT 1").bind(input.invoiceId).first<any>();
  if(purchaseType==="subscription") periodEnd=settled?.current_period_end?String(settled.current_period_end):null;
  if(String(settled?.status||"")!=="paid"){
    return {ok:false,notPayable:true,invoiceStatus:String(settled?.status||"missing")};
  }
  if(String(settled.provider_payment_id||"")!==input.paymentId){
    return {ok:true,alreadyPaid:true,matchedPayment:false};
  }

  if(!outcome[1].meta.changes) return {ok:true,alreadyPaid:true,matchedPayment:true};
  await db.prepare("DELETE FROM media_route_sync_state WHERE tenant_id=?").bind(String(invoice.tenant_id)).run();
  const env=getMediaEnv();
  if(env.BUCKET_DIRECTORY){
    const state=await getTenantState(String(invoice.tenant_id));
    const blocked=state.status!=="active" || state.subscriptionStatus!=="active" || !state.renewalAt || !(Date.parse(state.renewalAt)>Date.now()) || state.deliveryUsedBytes>=state.deliveryLimitBytes || state.requestsUsed>=state.requestLimit;
    const tenant=await db.prepare("SELECT slug FROM media_tenants WHERE id=? LIMIT 1").bind(String(invoice.tenant_id)).first<any>();
    const buckets=await db.prepare("SELECT id,slug,pool_key,prefix,cache_control FROM media_buckets WHERE tenant_id=?").bind(String(invoice.tenant_id)).all<any>();
    if(tenant){
      for(const bucket of buckets.results||[]){
        await env.BUCKET_DIRECTORY.put(String(tenant.slug)+"/"+String(bucket.slug),JSON.stringify({
          tenantId:String(invoice.tenant_id),
          bucketId:String(bucket.id),
          poolKey:String(bucket.pool_key),
          prefix:String(bucket.prefix),
          cacheControl:String(bucket.cache_control),
          deliveryBlocked:blocked,
        }));
      }
    }
  }

  return {ok:true,alreadyPaid:false,tenantId:String(invoice.tenant_id),periodEnd,purchaseType};
}


export async function settleVerifiedPayment(input:{
  invoiceId:string;
  provider:"nowpayments"|"flutterwave"|"kora";
  paymentId:string;
  eventType:string;
}){
  const db=getMediaDb();
  await db.prepare(
    "INSERT OR IGNORE INTO media_payment_events (id,invoice_id,provider,external_event_id,event_type) VALUES (?,?,?,?,?)"
  ).bind(crypto.randomUUID(),input.invoiceId,input.provider,input.paymentId,input.eventType).run();

  const result=await settleInvoice({
    invoiceId:input.invoiceId,
    provider:input.provider,
    paymentId:input.paymentId,
  });
  const invoice=await db.prepare("SELECT tenant_id,status,provider_payment_id FROM media_invoices WHERE id=? LIMIT 1").bind(input.invoiceId).first<any>();
  const settled=String(invoice?.status||"")==="paid"&&String(invoice?.provider_payment_id||"")===input.paymentId;
  if(!settled){
    await db.batch([
      db.prepare("UPDATE media_payment_events SET event_type='success_unapplied' WHERE provider=? AND external_event_id=?")
        .bind(input.provider,input.paymentId),
      db.prepare("INSERT INTO media_audit_log (id,tenant_id,actor_type,actor_id,action,target_type,target_id,metadata_json) SELECT ?,?,'payment',?,'payment.success_unapplied','invoice',?,? WHERE NOT EXISTS (SELECT 1 FROM media_audit_log WHERE action='payment.success_unapplied' AND actor_id=?)")
        .bind(
          crypto.randomUUID(),
          String(invoice?.tenant_id||""),
          input.paymentId,
          input.invoiceId,
          JSON.stringify({provider:input.provider,invoiceStatus:String(invoice?.status||"missing")}),
          input.paymentId
        ),
    ]);
  }

  return {
    settled,
    duplicate:Boolean(result.alreadyPaid),
    invoiceStatus:String(invoice?.status||"missing"),
  };
}
