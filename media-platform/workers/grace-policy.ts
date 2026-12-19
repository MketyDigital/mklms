// Runtime foundation only: not wired to public delivery or the release migration.
// Trusted callers must prove existing public publication, provider eligibility,
// complete accounting and authoritative exhausted (not unavailable) normal quota.
// Never call this independently of the eventual normal-ledger transaction when
// a response must also reserve normal quota.
export type GracePolicy = { renewalHours:number; quotaHours:number; percent:number; maxRequests:number; maxBytes:number; quotaGraceEnabled:boolean };
const GiB=1024**3;
export const graceDefaults:GracePolicy={renewalHours:72,quotaHours:24,percent:5,maxRequests:50000,maxBytes:5*GiB,quotaGraceEnabled:false};
export function resolveGracePolicy(global:Partial<GracePolicy>={},override:Partial<GracePolicy>={}):GracePolicy{
  const bounds={renewalHours:168,quotaHours:72,percent:10,maxRequests:100000,maxBytes:10*GiB} as const;
  const result={...graceDefaults};
  for(const key of Object.keys(bounds) as (keyof typeof bounds)[]){
    const value=override[key]??global[key]??graceDefaults[key];
    if(!Number.isSafeInteger(value)||value<0||value>bounds[key])throw new RangeError("Invalid grace policy: "+key);
    result[key]=value;
  }
  const enabled=override.quotaGraceEnabled??global.quotaGraceEnabled??graceDefaults.quotaGraceEnabled;
  if(typeof enabled!=="boolean")throw new TypeError("Invalid quota grace flag");
  result.quotaGraceEnabled=enabled;
  return result;
}
export function graceBudget(policy:GracePolicy,bytes:number,requests:number){
  if(!Number.isSafeInteger(bytes)||bytes<0||!Number.isSafeInteger(requests)||requests<0)throw new RangeError("Invalid allowance");
  return {bytes:Math.min(policy.maxBytes,Math.floor(bytes/100*policy.percent)),requests:Math.min(policy.maxRequests,Math.floor(requests/100*policy.percent))};
}

// Required keys are supplied by a trusted policy resolver, not client input.
// One SQLite statement must reserve every required episode or none. MATERIALIZED
// freezes eligibility before any mutation of the counters, including overlaps.
export const reserveGraceSql=`WITH eligible AS MATERIALIZED (
  SELECT e.kind,e.cycle
  FROM media_delivery_grace_episodes e
  JOIN media_tenants t ON t.id=e.tenant_id AND t.status='active'
  JOIN media_subscriptions s ON s.tenant_id=t.id
  WHERE e.tenant_id=?1 AND unixepoch('now')>=e.anchor_at AND unixepoch('now')<e.deadline_at
    AND e.used_requests<e.limit_requests AND ?4>=0 AND ?4<=e.limit_bytes-e.used_bytes
    AND (
      (e.kind='renewal' AND ?2<>'' AND e.cycle=?2
       AND s.status IN ('active','past_due') AND unixepoch(s.current_period_end)=e.anchor_at)
      OR (e.kind='quota' AND ?3<>'' AND e.cycle=?3
       AND ((?2<>'' AND s.status IN ('active','past_due') AND unixepoch(s.current_period_end)<=unixepoch('now'))
        OR (?2='' AND s.status='active' AND unixepoch(s.current_period_end)>unixepoch('now') AND e.cycle=date('now','start of month'))))
    )
), approved AS MATERIALIZED (
  SELECT kind,cycle FROM eligible
  WHERE (SELECT COUNT(*) FROM eligible)=((?2<>'')+(?3<>''))
    AND ((?2<>'')+(?3<>''))>0
)
UPDATE media_delivery_grace_episodes
SET used_requests=used_requests+1,used_bytes=used_bytes+?4
WHERE tenant_id=?1 AND (kind,cycle) IN (SELECT kind,cycle FROM approved)
RETURNING kind,cycle,used_requests,used_bytes,deadline_at`;

export async function reserveGraceEpisodes(db:D1Database,tenantId:string,renewalCycle:string|null,quotaCycle:string|null,bytes:number):Promise<"allowed"|"limit"|"unavailable">{
  if(!Number.isSafeInteger(bytes)||bytes<0||!tenantId||(!renewalCycle&&!quotaCycle))return "unavailable";
  if(renewalCycle&&!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(renewalCycle))return "unavailable";
  if(quotaCycle&&!/^\d{4}-(0[1-9]|1[0-2])-01$/.test(quotaCycle))return "unavailable";
  try{
    const result=await db.prepare(reserveGraceSql).bind(tenantId,renewalCycle??"",quotaCycle??"",bytes).all();
    if(!result.success||!Array.isArray(result.results))return "unavailable";
    const expected=Number(Boolean(renewalCycle))+Number(Boolean(quotaCycle));
    return result.results.length===expected?"allowed":result.results.length===0?"limit":"unavailable";
  }catch{return "unavailable";}
}


// The trusted scheduler/control plane supplies an already validated policy and
// its version. The database, not the caller, derives the original renewal
// deadline and effective plan/add-on limits. A retry never replaces a row.
// This does not issue quota-breach episodes or enable grace in delivery.
export const issueRenewalGraceSql=`WITH entitlement AS (
  SELECT t.id AS tenant_id,unixepoch(s.current_period_end) AS anchor_at,
    COALESCE(c.delivery_bytes,p.delivery_bytes)+COALESCE(SUM(a.delivery_bytes),0) AS normal_bytes,
    COALESCE(c.delivery_requests,p.delivery_requests)+COALESCE(SUM(a.delivery_requests),0) AS normal_requests
  FROM media_tenants t JOIN media_plans p ON p.code=t.plan_code
  JOIN media_subscriptions s ON s.tenant_id=t.id
  LEFT JOIN media_tenant_commercial_terms c ON c.tenant_id=t.id
  LEFT JOIN media_tenant_addons a ON a.tenant_id=t.id
    AND datetime(a.starts_at)<=datetime('now') AND datetime(a.ends_at)>datetime('now')
  WHERE t.id=?1 AND t.status='active' AND s.status IN ('active','past_due')
    AND unixepoch(s.current_period_end)<=unixepoch('now')
    AND COALESCE(c.overage_mode,p.overage_mode)='hard-cap'
  GROUP BY t.id
), bounded AS (
  SELECT tenant_id,anchor_at,anchor_at+?2*3600 AS deadline_at,
    MIN(?4,CAST(normal_bytes/100.0*?3 AS INTEGER)) AS budget_bytes,
    MIN(?5,CAST(normal_requests/100.0*?3 AS INTEGER)) AS budget_requests
  FROM entitlement
)
INSERT INTO media_delivery_grace_episodes(tenant_id,kind,cycle,anchor_at,deadline_at,policy_version,limit_bytes,limit_requests)
SELECT tenant_id,'renewal',strftime('%Y-%m-%dT%H:%M:%SZ',anchor_at,'unixepoch'),anchor_at,deadline_at,?6,budget_bytes,budget_requests
FROM bounded
WHERE anchor_at>=0 AND deadline_at>unixepoch('now') AND budget_bytes>0 AND budget_requests>0
ON CONFLICT(tenant_id,kind,cycle) DO NOTHING
RETURNING cycle`;

export async function issueRenewalGrace(db:D1Database,tenantId:string,policy:GracePolicy,policyVersion:string):Promise<"created"|"unchanged"|"unavailable">{
  try{
    if(!tenantId||!policyVersion||policyVersion.length>128)return "unavailable";
    const p=resolveGracePolicy(policy);
    if(p.renewalHours===0||p.percent===0||p.maxBytes===0||p.maxRequests===0)return "unchanged";
    const result=await db.prepare(issueRenewalGraceSql).bind(tenantId,p.renewalHours,p.percent,p.maxBytes,p.maxRequests,policyVersion).all();
    if(!result.success||!Array.isArray(result.results)||result.results.length>1)return "unavailable";
    return result.results.length===1?"created":"unchanged";
  }catch{return "unavailable";}
}
