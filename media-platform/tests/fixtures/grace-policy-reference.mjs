// Isolated policy reference model. NOT imported by production Workers.
// A live implementation must atomically reserve normal and grace counters and
// persist immutable episode anchors before allowing a response.
const GiB=1024**3;
export const proposedDefaults=Object.freeze({renewalHours:72,quotaHours:24,percent:5,maxRequests:50000,maxBytes:5*GiB,quotaGraceEnabled:false});
const ranges={renewalHours:[0,168],quotaHours:[0,72],percent:[0,10],maxRequests:[0,100000],maxBytes:[0,10*GiB]};
export function resolveGracePolicy(global={},override={}){
 const result={};
 for(const [key,[min,max]] of Object.entries(ranges)){
   const value=override[key]??global[key]??proposedDefaults[key];
   if(!Number.isSafeInteger(value)||value<min||value>max)throw new RangeError(key);
   result[key]=value;
 }
 const enabled=override.quotaGraceEnabled??global.quotaGraceEnabled??proposedDefaults.quotaGraceEnabled;
 if(typeof enabled!=="boolean")throw new TypeError("quotaGraceEnabled");
 result.quotaGraceEnabled=enabled;
 return result;
}
const valid=n=>Number.isSafeInteger(n)&&n>=0;
const denied=reason=>({allowed:false,reason,reserveNormal:false,debit:[]});
const normal=()=>({allowed:true,reason:"paid",reserveNormal:true,debit:[]});
export function decideGrace(input){
 const {now,accountStatus,subscriptionStatus,periodEnd,operation,existingPublic,provider,normalQuotaAvailable,plan,requestedBytes,policy,renewalEpisode,quotaEpisode}=input;
 if(!valid(now)||!valid(periodEnd)||!valid(requestedBytes)||!valid(plan?.bytes)||!valid(plan?.requests))return denied("invalid-state");
 if(accountStatus!=="active"||input.securityHold)return denied("account-restricted");
 const current=subscriptionStatus==="active"&&now<periodEnd;
 const overdue=["active","past_due"].includes(subscriptionStatus)&&now>=periodEnd;
 if(!current&&!overdue)return denied("payment-ineligible");
 if(operation!=="deliver"){
   // Each write operation must also pass its own atomic storage/bucket/seat/file-size check.
   return current&&input.operationWithinLimit===true?{allowed:true,reason:"paid-operation",reserveNormal:false,debit:[]}:denied("write-restricted");
 }
 if(typeof normalQuotaAvailable!=="boolean")return denied("quota-state-unavailable");
 if(current&&normalQuotaAvailable===true)return normal();
 if(provider!=="r2-global"||existingPublic!==true)return denied("grace-ineligible");
 const policyResolved=resolveGracePolicy(policy);
 const maxBytes=Math.min(policyResolved.maxBytes,Math.floor(plan.bytes*policyResolved.percent/100));
 const maxRequests=Math.min(policyResolved.maxRequests,Math.floor(plan.requests*policyResolved.percent/100));
 if(maxBytes===0||maxRequests===0)return denied("grace-disabled");
 const episodes=[];
 if(overdue){
   if(!renewalEpisode||renewalEpisode.start!==periodEnd)return denied("missing-renewal-episode");
   episodes.push({id:renewalEpisode.id,episode:renewalEpisode,start:periodEnd,hours:policyResolved.renewalHours});
 }
 if(normalQuotaAvailable!==true){
   if(!policyResolved.quotaGraceEnabled||!quotaEpisode||!valid(quotaEpisode.start))return denied("quota-exhausted");
   episodes.push({id:quotaEpisode.id,episode:quotaEpisode,start:quotaEpisode.start,hours:policyResolved.quotaHours});
 }
 for(const {id,episode,start,hours} of episodes){
   if(typeof id!=="string"||!id||!valid(episode.bytes)||!valid(episode.requests)||now<start||now>=start+hours*3600000)return denied("grace-expired");
   if(episode.requests>=maxRequests||requestedBytes>maxBytes-episode.bytes)return denied("grace-budget-exhausted");
 }
 // Overlapping grace reasons debit every applicable immutable episode, not
 // a fresh combined pool. D1 transaction/atomic statement required in runtime.
 return {allowed:true,reason:overdue?"renewal-grace":"quota-grace",reserveNormal:normalQuotaAvailable===true,
         debit:[...new Set(episodes.map(e=>e.id))],maxBytes,maxRequests,deadline:Math.min(...episodes.map(e=>e.start+e.hours*3600000))};
}
