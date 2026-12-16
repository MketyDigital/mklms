import { quotaEnabled, type QuotaEnv } from "./delivery-quota";

export interface NoticeEnv extends QuotaEnv {
  MEDIA_DB:D1Database;
  MEDIA_TELEGRAM_BOT_TOKEN?:string;
  MEDIA_MKETY_MAIL_API_KEY?:string;
  MEDIA_CUSTOMER_NOTICES?:string;
  MEDIA_CUSTOMER_EMAIL_NOTICES?:string;
}

type Channel="email"|"telegram";
type Kind="renewal"|"usage";
type Outcome="accepted"|"retry"|"failed"|"unknown";
type Notice={kind:Kind;cycle:string;level:number;subject:string;text:string};

// Claim before sending. Higher stages supersede earlier stages. Neither provider
// documents idempotency here, so ambiguous results are not blindly retried.
export const claimNoticeSql=`INSERT INTO media_customer_notices(tenant_id,user_id,channel,kind,cycle,level,status)
SELECT ?1,?2,?3,?4,?5,?6,'sending'
WHERE EXISTS (SELECT 1 FROM media_memberships m JOIN media_users u ON u.id=m.user_id JOIN media_tenants t ON t.id=m.tenant_id WHERE m.tenant_id=?1 AND m.user_id=?2 AND m.role IN ('owner','billing') AND u.status='active' AND t.status='active')
AND NOT EXISTS (SELECT 1 FROM media_customer_notices n WHERE n.tenant_id=?1 AND n.user_id=?2 AND n.channel=?3 AND n.kind=?4 AND n.cycle=?5 AND n.level>?6)
ON CONFLICT(tenant_id,user_id,channel,kind,cycle,level) DO UPDATE SET status='sending',attempts=media_customer_notices.attempts+1,updated_at=datetime('now')
WHERE media_customer_notices.status='retry' AND media_customer_notices.attempts<3 AND datetime(media_customer_notices.updated_at)<=datetime('now','-1 hour')`;

export function renewalNotice(end:string,now:number):Notice|null{
  const expiry=Date.parse(end);
  if(!Number.isFinite(expiry))return null;
  const remaining=expiry-now,day=86400000;
  if(remaining>7*day||remaining< -14*day)return null;
  const days=Math.ceil(remaining/day);
  const level=remaining<=0?4:remaining<=day?3:remaining<=3*day?2:1;
  const timing=remaining<=0?"Your paid period has ended.":`Your paid period ends in ${days} day${days===1?"":"s"}.`;
  return {kind:"renewal",cycle:new Date(expiry).toISOString(),level,subject:remaining<=0?"Mkety Media renewal overdue":"Mkety Media renewal reminder",
    text:timing+" Renew or review your current invoice in your account to avoid interruption.\n\nBilling: https://media.mkety.com/billing"};
}

type Metric={name:string;used:number;limit:number};
export function usageNotice(metrics:Metric[],month:string,policy:Record<string,unknown>):Notice|null{
  const eligible=metrics.filter(m=>Number.isFinite(m.used)&&Number.isFinite(m.limit)&&m.limit>=0&&m.used>=0);
  const percentage=(m:Metric)=>m.limit===0?(m.used>0?100:0):m.used/m.limit*100;
  const peak=Math.max(0,...eligible.map(percentage));
  const level=[100,...[95,85,70].filter(n=>policy["warning"+n]!==false)].find(n=>peak>=n);
  if(!level)return null;
  const details=eligible.map(m=>`${m.name}: ${Math.floor(percentage(m))}% used`).join("\n");
  return {kind:"usage",cycle:month,level,subject:level===100?"Mkety Media plan allowance reached":"Mkety Media usage warning",
    text:`One or more plan allowances have reached ${level}%.\n${details}\n\nReview your usage and available capacity in your account. Analytics-based delivery figures may be estimated or delayed.\n\nDashboard: https://media.mkety.com/dashboard\nBilling: https://media.mkety.com/billing`};
}

async function deliver(env:NoticeEnv,channel:Channel,destination:string,notice:Notice):Promise<Outcome>{
  try{
    const telegram=channel==="telegram";
    const response=await fetch(telegram?"https://api.telegram.org/bot"+env.MEDIA_TELEGRAM_BOT_TOKEN+"/sendMessage":"https://api.mkety.com/v1/mail/send",{
      method:"POST",redirect:"error",signal:AbortSignal.timeout(10000),
      headers:{"content-type":"application/json",...(!telegram?{authorization:"Bearer "+env.MEDIA_MKETY_MAIL_API_KEY}:{})},
      body:JSON.stringify(telegram?{chat_id:destination,text:notice.subject+"\n\n"+notice.text,link_preview_options:{is_disabled:true}}:{from:"info@mkety.com",to:destination,subject:notice.subject,text:notice.text})
    });
    const data=await response.json().catch(()=>null) as any;
    if(response.status===429&&data?.ok===false)return "retry";
    if(response.ok&&data?.ok===true&&(telegram||response.status===202))return "accepted";
    if(response.status>=400&&response.status<500&&data?.ok===false)return "failed";
    return "unknown";
  }catch{return "unknown";}
}

export async function notifyCustomers(env:NoticeEnv,analyticsFresh:boolean,policy:Record<string,unknown>){
  if(env.MEDIA_CUSTOMER_NOTICES!=="true")return;
  const telegram=Boolean(env.MEDIA_TELEGRAM_BOT_TOKEN),email=env.MEDIA_CUSTOMER_EMAIL_NOTICES==="true"&&Boolean(env.MEDIA_MKETY_MAIL_API_KEY);
  if(!telegram&&!email)return;
  const now=Date.now(),month=new Date(now).toISOString().slice(0,7)+"-01";
  // One scheduled aggregation, never in the public delivery request path.
  const rows=await env.MEDIA_DB.prepare(`WITH usage AS (
    SELECT tenant_id,SUM(delivered_bytes) bytes,SUM(delivery_requests) requests FROM media_usage_daily WHERE usage_date>=?1 GROUP BY tenant_id
  ), storage AS (
    SELECT b.tenant_id,SUM(o.size_bytes) bytes FROM media_buckets b JOIN media_objects o ON o.bucket_id=b.id WHERE o.status='ready' GROUP BY b.tenant_id
  ), addons AS (
    SELECT tenant_id,SUM(storage_bytes) storage,SUM(delivery_bytes) bytes,SUM(delivery_requests) requests FROM media_tenant_addons WHERE datetime(starts_at)<=datetime('now') AND datetime(ends_at)>datetime('now') GROUP BY tenant_id
  )
  SELECT t.id tenant_id,u.id user_id,u.email,r.telegram_chat_id,s.current_period_end,
    COALESCE(c.overage_mode,p.overage_mode) overage_mode,
    COALESCE(st.bytes,0) storage_used,COALESCE(c.storage_bytes,p.storage_bytes)+COALESCE(a.storage,0) storage_limit,
    COALESCE(us.bytes,0) delivery_used,COALESCE(c.delivery_bytes,p.delivery_bytes)+COALESCE(a.bytes,0) delivery_limit,
    COALESCE(us.requests,0) requests_used,COALESCE(c.delivery_requests,p.delivery_requests)+COALESCE(a.requests,0) request_limit,
    COALESCE(q.reserved_bytes,0) ledger_bytes,COALESCE(q.reserved_requests,0) ledger_requests
  FROM media_tenants t JOIN media_plans p ON p.code=t.plan_code
  JOIN media_subscriptions s ON s.tenant_id=t.id JOIN media_memberships m ON m.tenant_id=t.id AND m.role IN ('owner','billing')
  JOIN media_users u ON u.id=m.user_id AND u.status='active'
  LEFT JOIN media_account_recovery_links r ON r.user_id=u.id AND r.linked_at IS NOT NULL
  LEFT JOIN media_tenant_commercial_terms c ON c.tenant_id=t.id
  LEFT JOIN usage us ON us.tenant_id=t.id LEFT JOIN storage st ON st.tenant_id=t.id
  LEFT JOIN addons a ON a.tenant_id=t.id LEFT JOIN media_delivery_quota_monthly q ON q.tenant_id=t.id AND q.usage_month=?1
  WHERE t.status='active' AND s.status IN ('active','past_due') ORDER BY t.id,u.id`).bind(month).all<any>();
  let sent=0;
  for(const row of rows.results||[]){
    const exact=row.overage_mode==="hard-cap"&&env.MEDIA_DELIVERY_QUOTA_BATCH!=="true"&&quotaEnabled(env,String(row.tenant_id),now);
    const metrics:Metric[]=[{name:"Storage",used:Number(row.storage_used),limit:Number(row.storage_limit)}];
    if(exact||analyticsFresh)metrics.push(
      {name:"Delivery bandwidth",used:Number(exact?row.ledger_bytes:row.delivery_used),limit:Number(row.delivery_limit)},
      {name:"Delivery requests",used:Number(exact?row.ledger_requests:row.requests_used),limit:Number(row.request_limit)});
    const notices=[renewalNotice(String(row.current_period_end||""),now),usageNotice(metrics,month,policy)].filter((n):n is Notice=>n!==null);
    const channels:[Channel,string][]=[];
    const address=String(row.email||"").trim().toLowerCase(),chat=String(row.telegram_chat_id||"");
    if(email&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address))channels.push(["email",address]);
    if(telegram&&/^\d+$/.test(chat))channels.push(["telegram",chat]);
    for(const notice of notices)for(const [channel,destination] of channels){
      if(sent>=24)return;
      const current=await env.MEDIA_DB.prepare(`SELECT 1 FROM media_users u JOIN media_memberships m ON m.user_id=u.id JOIN media_subscriptions s ON s.tenant_id=m.tenant_id JOIN media_tenants t ON t.id=m.tenant_id LEFT JOIN media_account_recovery_links r ON r.user_id=u.id WHERE u.id=? AND m.tenant_id=? AND u.status='active' AND m.role IN ('owner','billing') AND t.status='active' AND s.status IN ('active','past_due') AND (?<>'renewal' OR julianday(s.current_period_end)=julianday(?)) AND ((?='email' AND lower(trim(u.email))=?) OR (?='telegram' AND r.telegram_chat_id=? AND r.linked_at IS NOT NULL))`).bind(row.user_id,row.tenant_id,notice.kind,notice.cycle,channel,destination,channel,destination).first();
      if(!current)continue;
      const claim=await env.MEDIA_DB.prepare(claimNoticeSql).bind(row.tenant_id,row.user_id,channel,notice.kind,notice.cycle,notice.level).run();
      if(!claim.meta.changes)continue;
      sent++;
      const outcome=await deliver(env,channel,destination,notice);
      await env.MEDIA_DB.prepare("UPDATE media_customer_notices SET status=?,updated_at=datetime('now') WHERE tenant_id=? AND user_id=? AND channel=? AND kind=? AND cycle=? AND level=? AND status='sending'").bind(outcome,row.tenant_id,row.user_id,channel,notice.kind,notice.cycle,notice.level).run();
    }
  }
}
