import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";
import ts from "typescript";
const read=p=>readFileSync(new URL("../"+p,import.meta.url),"utf8");
const compiled=ts.transpileModule(read("workers/grace-policy.ts"),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
const {resolveGracePolicy,graceBudget,reserveGraceEpisodes,reserveGraceSql,issueRenewalGrace}=await import("data:text/javascript;base64,"+Buffer.from(compiled).toString("base64"));
function fixture(){
 const db=new DatabaseSync(":memory:");
 db.exec(read("schema.d1.sql"));
 db.exec(read("migrations/20261219-grace-foundation.sql"));
 db.exec(read("migrations/20261219-grace-foundation.sql"));
 const now=db.prepare("SELECT unixepoch('now') AS n").get().n;
 const end=now-10;
 const cycle=new Date(end*1000).toISOString().replace(".000Z","Z");
 const month=new Date(now*1000).toISOString().slice(0,7)+"-01";
 const monthStart=Date.parse(month)/1000;
 db.exec("INSERT INTO media_tenants(id,slug,name,status,plan_code) VALUES ('t','fixture','Fixture','active','starter'),('other','other','Other','active','starter')");
 db.prepare("INSERT INTO media_subscriptions(tenant_id,status,current_period_end) VALUES ('t','past_due',?)").run(cycle);
 db.prepare("INSERT INTO media_subscriptions(tenant_id,status,current_period_end) VALUES ('other','active',?)").run(new Date((now+86400)*1000).toISOString());
 const insert=db.prepare("INSERT INTO media_delivery_grace_episodes(tenant_id,kind,cycle,anchor_at,deadline_at,policy_version,limit_bytes,limit_requests) VALUES (?,?,?,?,?,'test-v1',100,3)");
 insert.run("t","renewal",cycle,end,end+86400);
 const quotaAnchor=Math.max(now-5,monthStart);
 insert.run("t","quota",month,quotaAnchor,quotaAnchor+3600);
 insert.run("other","quota",month,quotaAnchor,quotaAnchor+3600);
 const reserve=(tenant,renewal,quota,bytes)=>db.prepare(reserveGraceSql).all({"?1":tenant,"?2":renewal??"","?3":quota??"","?4":bytes});
 const counters=(tenant="t")=>db.prepare("SELECT kind,used_bytes,used_requests FROM media_delivery_grace_episodes WHERE tenant_id=? ORDER BY kind").all(tenant).map(r=>({...r}));
 const binding={prepare(sql){return {bind(...values){return {async all(){return {success:true,results:db.prepare(sql).all(Object.fromEntries(values.map((v,i)=>["?"+(i+1),v])))}}}}}}};
 return {db,now,cycle,month,reserve,counters,binding};
}
test("policy defaults and zero overrides; reject invalid or unlimited settings",()=>{
 assert.deepEqual(graceBudget(resolveGracePolicy(),100*1024**3,1000000),{bytes:5*1024**3,requests:50000});
 assert.equal(resolveGracePolicy({renewalHours:72},{renewalHours:0}).renewalHours,0);
 assert.equal(resolveGracePolicy().quotaGraceEnabled,false);
 for(const v of [-1,169,Infinity,1.5])assert.throws(()=>resolveGracePolicy({renewalHours:v}));
 assert.throws(()=>graceBudget(resolveGracePolicy(),NaN,1));
});
test("atomic overlapping reservations enforce both ceilings without partial debit",()=>{
 const f=fixture();
 try{
  assert.equal(f.reserve("t",f.cycle,f.month,60).length,2);
  assert.equal(f.reserve("t",f.cycle,f.month,41).length,0);
  assert.deepEqual(f.counters(),[{kind:"quota",used_bytes:60,used_requests:1},{kind:"renewal",used_bytes:60,used_requests:1}]);
  assert.equal(f.reserve("t",f.cycle,f.month,40).length,2);
  assert.equal(f.reserve("t",f.cycle,f.month,0).length,2);
  assert.equal(f.reserve("t",f.cycle,f.month,0).length,0);
  assert.deepEqual(f.counters(),[{kind:"quota",used_bytes:100,used_requests:3},{kind:"renewal",used_bytes:100,used_requests:3}]);
  assert.equal(f.counters("other")[0].used_requests,0);
 }finally{f.db.close()}
});
test("missing or exhausted second episode cannot partially debit first",()=>{
 const f=fixture();
 try{
  assert.equal(f.reserve("t",f.cycle,"2000-01-01",10).length,0);
  assert.equal(f.counters()[1].used_requests,0);
  assert.equal(f.reserve("t",f.cycle,null,100).length,1);
  assert.equal(f.reserve("t",f.cycle,f.month,1).length,0);
  assert.equal(f.counters()[0].used_requests,0);
 }finally{f.db.close()}
});
test("episode boundaries, subscription identity and suspension cannot be bypassed",()=>{
 const f=fixture();
 try{
  assert.equal(f.reserve("t",null,f.month,1).length,0);
  assert.equal(f.reserve("other",null,f.month,1).length,1);
  f.db.exec("UPDATE media_tenants SET status='suspended' WHERE id='t'");
  assert.equal(f.reserve("t",f.cycle,f.month,1).length,0);
  f.db.exec("UPDATE media_tenants SET status='active' WHERE id='t'");
  f.db.prepare("UPDATE media_subscriptions SET status='active',current_period_end=? WHERE tenant_id='t'").run(new Date((f.now+86400)*1000).toISOString());
  assert.equal(f.reserve("t",f.cycle,f.month,1).length,0);
  assert.throws(()=>f.db.exec("UPDATE media_delivery_grace_episodes SET deadline_at=deadline_at+1 WHERE tenant_id='t'"));
  assert.equal(f.reserve("t",null,f.month,1).length,1);
  assert.throws(()=>f.db.exec("UPDATE media_delivery_grace_episodes SET used_requests=0 WHERE tenant_id='t' AND kind='quota'"));
 }finally{f.db.close()}
});
test("expired episodes and invalid budget creation are refused",()=>{
 const f=fixture();
 try{
  const anchor=f.now-1000000,cycle=new Date(anchor*1000).toISOString().replace(".000Z","Z");
  f.db.prepare("INSERT INTO media_delivery_grace_episodes(tenant_id,kind,cycle,anchor_at,deadline_at,policy_version,limit_bytes,limit_requests) VALUES ('t','renewal',?,?,?,'test',1,1)").run(cycle,anchor,anchor+1);
  f.db.prepare("UPDATE media_subscriptions SET current_period_end=? WHERE tenant_id='t'").run(cycle);
  assert.equal(f.reserve("t",cycle,null,0).length,0);
  assert.throws(()=>f.db.prepare("INSERT INTO media_delivery_grace_episodes(tenant_id,kind,cycle,anchor_at,deadline_at,policy_version,limit_bytes,limit_requests) VALUES ('other','renewal',?,?,?,'test',1,100001)").run(cycle,anchor,anchor+1));
 }finally{f.db.close()}
});
test("wrapper rejects unavailable accounting and uses real atomic SQL",async()=>{
 const f=fixture();
 try{
  assert.equal(await reserveGraceEpisodes(f.binding,"t",f.cycle,f.month,NaN),"unavailable");
  assert.equal(await reserveGraceEpisodes(f.binding,"t",null,null,1),"unavailable");
  assert.equal(await reserveGraceEpisodes(f.binding,"t",f.cycle,f.month,2),"allowed");
  assert.equal(await reserveGraceEpisodes(f.binding,"t",f.cycle,f.month,100),"limit");
  assert.equal(await reserveGraceEpisodes({prepare(){throw Error("offline")}},"t",f.cycle,f.month,1),"unavailable");
 }finally{f.db.close()}
});

test("renewal issuance derives actual expiry and effective limits and never replaces consumed counters",async()=>{
 const f=fixture();
 try{
  assert.equal(await issueRenewalGrace(f.binding,"t",resolveGracePolicy(),"v2"),"unchanged");
  assert.equal(f.reserve("t",f.cycle,null,20).length,1);
  assert.equal(await issueRenewalGrace(f.binding,"t",resolveGracePolicy(),"v3"),"unchanged");
  f.db.prepare("INSERT OR REPLACE INTO media_delivery_grace_episodes(tenant_id,kind,cycle,anchor_at,deadline_at,policy_version,limit_bytes,limit_requests) SELECT tenant_id,kind,cycle,anchor_at,deadline_at,'reset',limit_bytes,limit_requests FROM media_delivery_grace_episodes WHERE tenant_id='t' AND kind='renewal'").run();
  assert.equal(f.counters()[1].used_bytes,20);
  assert.equal(f.counters()[1].used_requests,1);
  const anchor=f.now-5,cycle=new Date(anchor*1000).toISOString().replace(".000Z","Z");
  f.db.prepare("UPDATE media_subscriptions SET status='past_due',current_period_end=? WHERE tenant_id='other'").run(cycle);
  f.db.exec("INSERT INTO media_tenant_commercial_terms(tenant_id,base_plan_code,delivery_bytes,delivery_requests) VALUES ('other','starter',1000,200)");
  assert.equal(await issueRenewalGrace(f.binding,"other",resolveGracePolicy({renewalHours:0}),"v1"),"unchanged");
  assert.equal(await issueRenewalGrace(f.binding,"other",resolveGracePolicy(),"v1"),"created");
  const row=f.db.prepare("SELECT cycle,anchor_at,deadline_at,limit_bytes,limit_requests FROM media_delivery_grace_episodes WHERE tenant_id='other' AND kind='renewal'").get();
  assert.deepEqual({...row},{cycle,anchor_at:anchor,deadline_at:anchor+72*3600,limit_bytes:50,limit_requests:10});
  assert.equal(await issueRenewalGrace(f.binding,"other",resolveGracePolicy({renewalHours:24}),"v2"),"unchanged");
  assert.equal(f.db.prepare("SELECT deadline_at FROM media_delivery_grace_episodes WHERE tenant_id='other' AND kind='renewal'").get().deadline_at,anchor+72*3600);
  assert.throws(()=>f.db.exec("INSERT INTO media_delivery_grace_episodes(tenant_id,kind,cycle,anchor_at,deadline_at,policy_version,limit_bytes,limit_requests) VALUES ('other','quota','invalid',999999999999999,1000000000000000,'test',1,1)"));
 }finally{f.db.close()}
});
