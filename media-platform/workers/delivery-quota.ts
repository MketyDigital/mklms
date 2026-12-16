// Delivery quotas are opt-in, from a fresh UTC month only.
// The atomic ledger reserves response bytes before the Worker releases a body.
// Batch mode conservatively charges all reserved credits, including unused credits
// after isolate eviction. It is deliberately NOT the default or exact accounting.
export type QuotaEnv={
  MEDIA_DB?:D1Database;
  MEDIA_DELIVERY_QUOTA_START_MONTH?:string;
  MEDIA_DELIVERY_QUOTA_TENANTS?:string;
  MEDIA_DELIVERY_QUOTA_BATCH?:string;
  MEDIA_DELIVERY_QUOTA_SHADOW_FROM?:string;
  MEDIA_DELIVERY_QUOTA_SHADOW_UNTIL?:string;
  MEDIA_DELIVERY_QUOTA_SHADOW_TENANTS?:string;
};
type Verdict="allowed"|"limit"|"unavailable";
type Lease={month:string;until:number;bytes:number;requests:number};
const leases=new Map<string,Lease>();
const lastSeen=new Map<string,number>();
const maxEntries=128;

export function utcMonth(now=Date.now()){
  return new Date(now).toISOString().slice(0,7)+"-01";
}
export function quotaEnabled(env:QuotaEnv,tenant:string,now=Date.now()){
  const start=env.MEDIA_DELIVERY_QUOTA_START_MONTH||"";
  const tenants=(env.MEDIA_DELIVERY_QUOTA_TENANTS||"").split(",").map(s=>s.trim());
  return /^\d{4}-(0[1-9]|1[0-2])-01$/.test(start)&&utcMonth(now)>=start&&(tenants.includes(tenant)||tenants.includes("*"));
}

// One atomic statement, with both dimensions checked against live plan and add-on
// allowances. No read-then-write race; no secondary index on mutable counters.
export const reserveSql=`WITH effective AS (
  SELECT t.id,
    COALESCE(c.delivery_bytes,p.delivery_bytes)+COALESCE(SUM(a.delivery_bytes),0) AS byte_limit,
    COALESCE(c.delivery_requests,p.delivery_requests)+COALESCE(SUM(a.delivery_requests),0) AS request_limit,
    COALESCE(MIN(CAST((julianday(a.ends_at)-2440587.5)*86400000 AS INTEGER)),9007199254740991) AS addon_until
  FROM media_tenants t JOIN media_plans p ON p.code=t.plan_code
  LEFT JOIN media_tenant_commercial_terms c ON c.tenant_id=t.id
  LEFT JOIN media_tenant_addons a ON a.tenant_id=t.id AND datetime(a.starts_at)<=datetime('now') AND datetime(a.ends_at)>datetime('now')
  WHERE t.id=?1 AND t.status='active' AND COALESCE(c.overage_mode,p.overage_mode)='hard-cap'
  GROUP BY t.id
)
INSERT INTO media_delivery_quota_monthly(tenant_id,usage_month,reserved_bytes,reserved_requests)
SELECT id,?2,?3,?4 FROM effective
WHERE ?2=date('now','start of month') AND ?3>=0 AND ?4>0 AND ?3<=byte_limit AND ?4<=request_limit
ON CONFLICT(tenant_id,usage_month) DO UPDATE SET
  reserved_bytes=media_delivery_quota_monthly.reserved_bytes+excluded.reserved_bytes,
  reserved_requests=media_delivery_quota_monthly.reserved_requests+excluded.reserved_requests
WHERE media_delivery_quota_monthly.reserved_bytes+excluded.reserved_bytes<=(SELECT byte_limit FROM effective)
  AND media_delivery_quota_monthly.reserved_requests+excluded.reserved_requests<=(SELECT request_limit FROM effective)
RETURNING (SELECT addon_until FROM effective) AS addon_until`;

function remember<T>(map:Map<string,T>,key:string,value:T){
  map.delete(key);
  map.set(key,value);
  if(map.size>maxEntries){const first=map.keys().next().value;if(first!==undefined)map.delete(first);}
}
function useLease(tenant:string,month:string,bytes:number,now:number){
  const lease=leases.get(tenant);
  if(!lease||lease.month!==month||lease.until<=now){leases.delete(tenant);return false;}
  if(lease.requests<1||lease.bytes<bytes)return false;
  lease.requests--;lease.bytes-=bytes;return true;
}

export async function authorizeDelivery(env:QuotaEnv,tenant:string,bytes:number):Promise<Verdict>{
  const now=Date.now();
  if(!quotaEnabled(env,tenant,now))return "allowed";
  if(!env.MEDIA_DB||!Number.isSafeInteger(bytes)||bytes<0)return "unavailable";
  const month=utcMonth(now);
  const batch=env.MEDIA_DELIVERY_QUOTA_BATCH==="true";
  if(batch&&useLease(tenant,month,bytes,now))return "allowed";
  const previous=lastSeen.get(tenant);
  if(batch)remember(lastSeen,tenant,now);
  // Only batch for a warm tenant/isolate, with bounded lifetime and credit size.
  // Near the cap, retry once for exactly the current response, not the full batch.
  const warm=batch&&previous!==undefined&&now-previous<=2000;
  const grantBytes=warm?Math.max(bytes,Math.min(64*1024*1024,bytes*16)):bytes;
  const grantRequests=warm?16:1;
  const claim=async(b:number,r:number)=>env.MEDIA_DB!.prepare(reserveSql).bind(tenant,month,b,r).first<{addon_until:number}>();
  try{
    let b=grantBytes,r=grantRequests;
    let granted=await claim(b,r);
    if(!granted&&(b!==bytes||r!==1)){b=bytes;r=1;granted=await claim(b,r);}
    if(!granted)return "limit";
    // A grant spanning a calendar rollover or expired add-on is never released.
    const completed=Date.now();
    const end=Date.UTC(new Date(now).getUTCFullYear(),new Date(now).getUTCMonth()+1,1);
    const until=Math.min(now+15000,end,Number(granted.addon_until)-1000);
    if(utcMonth(completed)!==month||completed>=Number(granted.addon_until))return "unavailable";
    if(batch&&r>1&&completed<until){
      remember(leases,tenant,{month,until,bytes:b-bytes,requests:r-1});
    }
    return "allowed";
  }catch{
    // Fail closed for explicitly opted-in accounts only. Legacy traffic never calls D1.
    return "unavailable";
  }
}

const shadowStopped=new Map<string,string>();
export function quotaShadowEnabled(env:QuotaEnv,tenant:string,now=Date.now()){
  const from=Date.parse(env.MEDIA_DELIVERY_QUOTA_SHADOW_FROM||"");
  const until=Date.parse(env.MEDIA_DELIVERY_QUOTA_SHADOW_UNTIL||"");
  const tenants=(env.MEDIA_DELIVERY_QUOTA_SHADOW_TENANTS||"").split(",").map(s=>s.trim());
  return Number.isFinite(from)&&Number.isFinite(until)&&until>from&&until-from<=7*86400000&&now>=from&&now<until&&tenants.includes(tenant)&&!quotaEnabled(env,tenant,now);
}

// A bounded observational pilot: independent daily counters, no allowance
// reservations or delivery blocking. Cap writes at 10,000 observations per
// tenant/day. No mutable secondary index.
export const observeSql=`INSERT INTO media_delivery_quota_shadow(tenant_id,usage_date,observed_bytes,observed_requests,unknown_length_requests)
SELECT t.id,?2,?3,1,?4 FROM media_tenants t JOIN media_plans p ON p.code=t.plan_code
LEFT JOIN media_tenant_commercial_terms c ON c.tenant_id=t.id
WHERE t.id=?1 AND t.status='active' AND COALESCE(c.overage_mode,p.overage_mode)='hard-cap' AND ?3>=0 AND ?4 IN (0,1)
ON CONFLICT(tenant_id,usage_date) DO UPDATE SET
 observed_bytes=media_delivery_quota_shadow.observed_bytes+excluded.observed_bytes,
 observed_requests=media_delivery_quota_shadow.observed_requests+1,
 unknown_length_requests=media_delivery_quota_shadow.unknown_length_requests+excluded.unknown_length_requests
WHERE media_delivery_quota_shadow.observed_requests<10000`;

export async function observeDelivery(env:QuotaEnv,tenant:string,bytes:number,now=Date.now()){
  if(!env.MEDIA_DB||!quotaShadowEnabled(env,tenant,now))return;
  const day=new Date(now).toISOString().slice(0,10);
  if(shadowStopped.get(tenant)===day)return;
  const known=Number.isSafeInteger(bytes)&&bytes>=0;
  try{
    const result=await env.MEDIA_DB.prepare(observeSql).bind(tenant,day,known?bytes:0,known?0:1).run();
    if(!result.meta.changes)remember(shadowStopped,tenant,day);
  }catch{
    // Observational failure must never change availability. Reconciliation
    // compares this independent counter with existing indexed analytics.
  }
}
