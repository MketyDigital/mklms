import test from "node:test";
import assert from "node:assert/strict";
import {resolveGracePolicy,decideGrace} from "./fixtures/grace-policy-reference.mjs";
const GiB=1024**3, hour=3600000, end=Date.parse("2027-01-31T23:00:00Z");
const policy=resolveGracePolicy({quotaGraceEnabled:true});
const episode=(id,start,requests=0,bytes=0)=>({id,start,requests,bytes});
const base={now:end-1,accountStatus:"active",subscriptionStatus:"active",periodEnd:end,operation:"deliver",existingPublic:true,provider:"r2-global",normalQuotaAvailable:true,plan:{bytes:100*GiB,requests:1000000},requestedBytes:1024,policy,renewalEpisode:episode("renewal",end),quotaEpisode:episode("quota",end-hour)};
const check=over=>decideGrace({...base,...over});
test("paid delivery is unchanged; ordinary write limits remain instant",()=>{
 assert.equal(check({existingPublic:false,provider:"external"}).reason,"paid");
 for(const operation of ["upload","bucket","seat"]){
   assert.equal(check({operation,operationWithinLimit:true}).allowed,true);
   assert.equal(check({operation,operationWithinLimit:false}).allowed,false);
   assert.equal(check({operation,operationWithinLimit:true,now:end}).allowed,false);
 }
});
test("renewal grace is bounded by original expiry even across a new month",()=>{
 const result=check({now:end+hour*2,subscriptionStatus:"past_due"});
 assert.equal(result.allowed,true);assert.equal(result.deadline,end+72*hour);
 assert.equal(result.maxRequests,50000);assert.equal(result.maxBytes,5*GiB);
 assert.deepEqual(result.debit,["renewal"]);
 assert.equal(check({now:end+72*hour}).allowed,false);
 assert.equal(check({now:end+hour,renewalEpisode:episode("reset",end+hour)}).allowed,false);
});
test("quota grace is separately opt-in and does not reset at each request",()=>{
 assert.equal(check({normalQuotaAvailable:false,policy:resolveGracePolicy()}).allowed,false);
 const result=check({normalQuotaAvailable:false});
 assert.equal(result.allowed,true);assert.equal(result.reserveNormal,false);
 assert.equal(result.deadline,end-hour+24*hour);
 assert.equal(check({normalQuotaAvailable:false,quotaEpisode:episode("quota",end-24*hour-1)}).allowed,false);
 assert.equal(check({normalQuotaAvailable:false,quotaEpisode:undefined}).allowed,false);
});
test("overlapping overdue and quota reasons debit both immutable episodes and take earliest deadline",()=>{
 const result=check({now:end+hour,normalQuotaAvailable:false});
 assert.deepEqual(result.debit,["renewal","quota"]);
 assert.equal(result.deadline,end+23*hour);
 assert.equal(check({now:end+23*hour,normalQuotaAvailable:false}).allowed,false);
});
test("request and byte budgets, per-customer overrides, and zero grace are enforced",()=>{
 assert.equal(check({now:end,renewalEpisode:episode("renewal",end,50000)}).allowed,false);
 assert.equal(check({now:end,renewalEpisode:episode("renewal",end,49999,5*GiB-1024)}).allowed,true);
 assert.equal(check({now:end,renewalEpisode:episode("renewal",end,49999,5*GiB-1023)}).allowed,false);
 assert.equal(check({now:end,plan:{bytes:10*GiB,requests:1000}}).maxRequests,50);
 assert.equal(check({now:end,policy:resolveGracePolicy({}, {renewalHours:0})}).allowed,false);
 assert.equal(resolveGracePolicy({renewalHours:48},{renewalHours:12}).renewalHours,12);
 assert.throws(()=>resolveGracePolicy({renewalHours:Infinity}));
 assert.throws(()=>resolveGracePolicy({percent:101}));
});
test("no grace for private/new assets, external storage, suspension or invalid metering",()=>{
 for(const over of [{existingPublic:false},{provider:"external"},{securityHold:true},{accountStatus:"suspended"},{subscriptionStatus:"pending"},{requestedBytes:NaN},{requestedBytes:-1},{normalQuotaAvailable:undefined}]){
   assert.equal(check({now:end,...over}).allowed,false);
 }
});
