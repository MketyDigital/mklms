import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const read=(p)=>readFileSync(new URL("../"+p,import.meta.url),"utf8");
const sql=(p,needle)=>{const source=read(p);const match=[...source.matchAll(/db\.prepare\("([^"\n]+)"\)/g)].find(m=>m[1].includes(needle));assert.ok(match,needle);return match[1];};
function fixture(){
  const db=new DatabaseSync(":memory:");
  db.exec(read("schema.d1.sql"));
  db.exec("INSERT INTO media_tenants(id,slug,name,status,plan_code) VALUES ('t','test','Test','active','starter'); INSERT INTO media_subscriptions(tenant_id,status,current_period_end) VALUES ('t','active','2099-01-01T00:00:00Z'); INSERT INTO media_tenant_commercial_terms(tenant_id,base_plan_code,storage_bytes,max_object_bytes,logical_buckets,team_seats) VALUES ('t','starter',100,100,1,1);");
  return db;
}
test("existing schema can be reapplied without changing existing account settings",()=>{
 const db=fixture();db.exec(read("schema.d1.sql"));
 assert.equal(db.prepare("SELECT storage_bytes FROM media_tenant_commercial_terms WHERE tenant_id='t'").get().storage_bytes,100);
});
test("bucket allocation checks cap and subscription inside INSERT",()=>{
 const db=fixture();const q=db.prepare(sql("app/api/buckets/route.ts","INSERT INTO media_buckets"));
 assert.equal(q.run("b","t","first","r2-global","p/","public","t","t").changes,1);
 assert.equal(q.run("b2","t","second","r2-global","p2/","public","t","t").changes,0);
 db.exec("UPDATE media_subscriptions SET current_period_end='2000-01-01' WHERE tenant_id='t'; DELETE FROM media_buckets;");
 assert.equal(q.run("b3","t","third","r2-global","p3/","public","t","t").changes,0);
});
test("storage reservation cannot exceed allowance with outstanding reservations",()=>{
 const db=fixture();db.exec("INSERT INTO media_buckets(id,tenant_id,slug,pool_key,prefix) VALUES ('b','t','files','r2-global','p/');");
 const q=db.prepare(sql("app/api/uploads/sign/route.ts","INSERT INTO media_quota_reservations"));
 const allocate=(id,n)=>q.run(id,"t","b",id+"obj",n,"2099-01-01","p/"+id,"t",n,n).changes;
 assert.equal(allocate("r1",70),1);
 assert.equal(allocate("r2",31),0);
 assert.equal(allocate("r3",30),1);
 assert.equal(allocate("r4",1),0);
});
test("multipart reservation counts each part once and rejects excessive bytes",()=>{
 const db=fixture();db.exec("INSERT INTO media_buckets(id,tenant_id,slug,pool_key,prefix) VALUES ('b','t','files','r2-global','p/'); INSERT INTO media_quota_reservations(id,tenant_id,bucket_id,reservation_key,reserved_bytes,expires_at) VALUES ('r','t','b','o',100,'2099-01-01');");
 const q=db.prepare(sql("app/api/uploads/r2/part/route.ts","INSERT INTO media_upload_parts"));
 const part=(i,n)=>q.run("r",i,n,"r","t",n,i).changes;
 assert.equal(part(1,60),1);
 assert.equal(part(1,60),1);
 assert.equal(part(1,50),0);
 assert.equal(part(2,41),0);
 assert.equal(part(2,40),1);
});
test("seat allocation honors effective allowance within transactional write",()=>{
 const db=fixture();const q=db.prepare(sql("app/api/team/route.ts","INSERT INTO media_users"));
 assert.equal(q.run("u","first","hash","t","t").changes,1);
 db.exec("INSERT INTO media_memberships(tenant_id,user_id,role) VALUES ('t','u','owner')");
 assert.equal(q.run("u2","second","hash","t","t").changes,0);
});


test("payment replay and simultaneous settlement attempts cannot grant entitlements twice",()=>{
 const db=fixture();
 db.exec("INSERT INTO media_invoices(id,tenant_id,reference,amount_usd,payment_method) VALUES ('i1','t','ref1',5,'invoice'),('i2','t','ref2',5,'invoice');");
 const claim=db.prepare(sql("src/billing/settle.ts","INSERT INTO media_audit_log"));
 const settle=db.prepare(sql("src/billing/settle.ts","UPDATE media_invoices SET status='paid'"));
 const extend=db.prepare(sql("src/billing/settle.ts","current_period_end=(WITH renewal"));
 const time="2026-12-16T12:00:00Z";
 const attempt=(id,nonce,payment="pay1")=>{
   db.exec("BEGIN");
   try{
     const claimed=claim.run(nonce,"kora",id,"{}",id,"kora",payment).changes;
     const paid=settle.run("invoice","kora",payment,time,null,time,id,"kora",payment,nonce).changes;
     const granted=extend.run("invoice","kora",time,time,1,time,"t",id,payment,nonce).changes;
     db.exec("COMMIT");
     return [claimed,paid,granted];
   }catch(e){db.exec("ROLLBACK");throw e;}
 };
 assert.deepEqual(attempt("i1","claim1"),[1,1,1]);
 assert.deepEqual(attempt("i1","claim2"),[0,0,0]);
 assert.deepEqual(attempt("i2","claim3"),[0,0,0]);
 assert.equal(db.prepare("SELECT current_period_end FROM media_subscriptions WHERE tenant_id='t'").get().current_period_end,"2099-02-01T00:00:00.000Z");
 // A different payment for a second invoice must extend the already updated end.
 assert.deepEqual(attempt("i2","claim4","pay2"),[1,1,1]);
 assert.equal(db.prepare("SELECT current_period_end FROM media_subscriptions WHERE tenant_id='t'").get().current_period_end,"2099-03-01T00:00:00.000Z");
 assert.equal(db.prepare("SELECT COUNT(*) AS n FROM media_audit_log WHERE action='invoice.settled'").get().n,2);
});

test("a paid renewal cannot reactivate an administrative suspension or closed account",()=>{
 const db=fixture();
 db.exec("INSERT INTO media_invoices(id,tenant_id,reference,amount_usd,payment_method,status,provider_payment_id) VALUES ('i','t','ref',5,'invoice','paid','payment'); INSERT INTO media_audit_log(id,tenant_id,actor_type,actor_id,action,target_type,target_id) VALUES ('claim','t','payment','kora','invoice.settled','invoice','i'); UPDATE media_subscriptions SET status='past_due' WHERE tenant_id='t';");
 const activate=db.prepare(sql("src/billing/settle.ts","UPDATE media_tenants SET status='active'"));
 for(const status of ["suspended","closed","pending","active"]){
   db.prepare("UPDATE media_tenants SET status=? WHERE id='t'").run(status);
   activate.run("t","i","payment","claim");
   assert.equal(db.prepare("SELECT status FROM media_tenants WHERE id='t'").get().status, status==="pending"?"active":status);
 }
});

test("renewal extension clamps end-of-month dates and preserves UTC time",()=>{
 const db=fixture();
 db.exec("INSERT INTO media_invoices(id,tenant_id,reference,amount_usd,payment_method,status,provider_payment_id) VALUES ('i','t','ref',5,'invoice','paid','pay'); INSERT INTO media_audit_log(id,tenant_id,actor_type,actor_id,action,target_type,target_id) VALUES ('claim','t','payment','kora','invoice.settled','invoice','i'); UPDATE media_subscriptions SET current_period_end='2028-01-31T13:14:15.123Z' WHERE tenant_id='t';");
 const extend=db.prepare(sql("src/billing/settle.ts","current_period_end=(WITH renewal"));
 const time="2026-12-16T12:00:00Z";
 assert.equal(extend.run("invoice","kora",time,time,1,time,"t","i","pay","claim").changes,1);
 assert.equal(db.prepare("SELECT current_period_end FROM media_subscriptions WHERE tenant_id='t'").get().current_period_end,"2028-02-29T13:14:15.123Z");
});

test("delivery ledger atomically caps both dimensions and honors custom and add-on allowances",()=>{
 const db=fixture();
 const source=read("workers/delivery-quota.ts");
 const match=source.match(/export const reserveSql=\x60([\s\S]*?)\x60;/);
 assert.ok(match);
 const reserve=db.prepare(match[1]);
 const month=db.prepare("SELECT date('now','start of month') AS m").get().m;
 db.exec("UPDATE media_tenant_commercial_terms SET delivery_bytes=100,delivery_requests=3 WHERE tenant_id='t'");
 const grant=(bytes,requests)=>reserve.get({"?1":"t","?2":month,"?3":bytes,"?4":requests});
 assert.ok(grant(60,1));
 assert.equal(grant(41,1),undefined);
 assert.ok(grant(40,1));
 assert.equal(grant(1,1),undefined);
 assert.ok(grant(0,1)); // HEAD counts as a request, not bandwidth.
 assert.equal(grant(0,1),undefined);
 assert.equal(reserve.get({"?1":"t","?2":"2000-01-01","?3":1,"?4":1}),undefined);
 db.exec("UPDATE media_tenant_commercial_terms SET delivery_bytes=110,delivery_requests=4 WHERE tenant_id='t'");
 assert.ok(grant(10,1));
 db.exec("UPDATE media_tenants SET status='suspended' WHERE id='t'");
 assert.equal(grant(0,1),undefined);
 const totals=db.prepare("SELECT reserved_bytes,reserved_requests FROM media_delivery_quota_monthly WHERE tenant_id='t'").get();
 assert.equal(totals.reserved_bytes,110);
 assert.equal(totals.reserved_requests,4);
});

test("multipart part allocation stops when tenant is suspended or subscription expires",()=>{
 const db=fixture();
 db.exec("INSERT INTO media_buckets(id,tenant_id,slug,pool_key,prefix) VALUES ('b','t','files','r2-global','p/'); INSERT INTO media_quota_reservations(id,tenant_id,bucket_id,reservation_key,reserved_bytes,expires_at) VALUES ('r','t','b','o',100,'2099-01-01');");
 const q=db.prepare(sql("app/api/uploads/r2/part/route.ts","INSERT INTO media_upload_parts"));
 const allocate=()=>q.run("r",1,50,"r","t",50,1).changes;
 db.exec("UPDATE media_tenants SET status='suspended' WHERE id='t'");
 assert.equal(allocate(),0);
 db.exec("UPDATE media_tenants SET status='active' WHERE id='t'; UPDATE media_subscriptions SET current_period_end='2000-01-01' WHERE tenant_id='t'");
 assert.equal(allocate(),0);
 db.exec("UPDATE media_subscriptions SET current_period_end='2099-01-01' WHERE tenant_id='t'");
 assert.equal(allocate(),1);
});

test("presigned finalization retry never increments upload usage twice",()=>{
 const db=fixture();
 db.exec("INSERT INTO media_buckets(id,tenant_id,slug,pool_key,prefix) VALUES ('b','t','files','r2-global','p/'); INSERT INTO media_objects(id,bucket_id,object_key,content_type,size_bytes,status) VALUES ('o','b','obj','image/png',100,'pending'); INSERT INTO media_quota_reservations(id,tenant_id,bucket_id,reservation_key,reserved_bytes,expires_at) VALUES ('r','t','b','o',100,'2099-01-01');");
 const path="app/api/uploads/finalize/route.ts";
 const count=db.prepare(sql(path,"INSERT INTO media_usage_daily"));
 const ready=db.prepare(sql(path,"UPDATE media_objects SET status='ready'"));
 const commit=db.prepare(sql(path,"UPDATE media_quota_reservations SET committed_at"));
 function finish(){
  db.exec("BEGIN");
  const result=[count.run("t","r").changes,ready.run(100,"etag","o","r").changes,commit.run("r").changes];
  db.exec("COMMIT");
  return result;
 }
 assert.deepEqual(finish(),[1,1,1]);
 assert.deepEqual(finish(),[0,0,0]);
 assert.equal(db.prepare("SELECT uploads FROM media_usage_daily WHERE tenant_id='t'").get().uploads,1);
 assert.equal(db.prepare("SELECT status FROM media_objects WHERE id='o'").get().status,"ready");
 assert.ok(!read(path).includes("provider.deleteObject("));
});

test("abort database cleanup preserves a ready object and its reservation",()=>{
 const db=fixture();
 db.exec("INSERT INTO media_buckets(id,tenant_id,slug,pool_key,prefix) VALUES ('b','t','files','r2-global','p/'); INSERT INTO media_objects(id,bucket_id,object_key,content_type,size_bytes,status) VALUES ('o','b','obj','image/png',100,'ready'); INSERT INTO media_quota_reservations(id,tenant_id,bucket_id,reservation_key,reserved_bytes,expires_at) VALUES ('r','t','b','o',100,'2099-01-01');");
 const path="app/api/uploads/r2/abort/route.ts";
 const removeObject=db.prepare(sql(path,"DELETE FROM media_objects"));
 const removeReservation=db.prepare(sql(path,"DELETE FROM media_quota_reservations"));
 assert.equal(removeObject.run("o","r").changes,0);
 assert.equal(removeReservation.run("r").changes,0);
 db.exec("UPDATE media_objects SET status='pending' WHERE id='o'");
 assert.equal(removeObject.run("o","r").changes,1);
 assert.equal(removeReservation.run("r").changes,1);
});

test("customer notice claims deduplicate each recipient/channel/cycle and supersede earlier stages",()=>{
 const db=fixture();
 db.exec("INSERT INTO media_users(id,username,password_hash,status) VALUES ('u','owner','hash','active'); INSERT INTO media_memberships(tenant_id,user_id,role) VALUES ('t','u','owner')");
 const match=read("workers/notifications.ts").match(/export const claimNoticeSql=\x60([\s\S]*?)\x60;/);
 assert.ok(match);
 const q=db.prepare(match[1]);
 const claim=(channel,level,cycle="2026-12-01")=>q.run({"?1":"t","?2":"u","?3":channel,"?4":"usage","?5":cycle,"?6":level}).changes;
 assert.equal(claim("email",85),1);
 assert.equal(claim("email",85),0);
 assert.equal(claim("email",70),0);
 assert.equal(claim("telegram",85),1);
 assert.equal(claim("email",95),1);
 assert.equal(claim("email",85,"2027-01-01"),1);
 db.exec("UPDATE media_customer_notices SET status='retry',updated_at='2000-01-01' WHERE channel='email' AND level=95");
 assert.equal(claim("email",95),1);
 assert.equal(claim("email",95),0);
 db.exec("UPDATE media_users SET status='disabled' WHERE id='u'");
 assert.equal(claim("email",100),0);
});

test("shadow delivery observations are independent, bounded and reject suspended tenants",()=>{
 const db=fixture();
 const match=read("workers/delivery-quota.ts").match(/export const observeSql=\x60([\s\S]*?)\x60;/);
 assert.ok(match);
 const stmt=db.prepare(match[1]);
 const observe=(bytes,unknown)=>stmt.run({"?1":"t","?2":"2026-12-17","?3":bytes,"?4":unknown}).changes;
 assert.equal(observe(50,0),1);
 assert.equal(observe(0,1),1);
 const row=db.prepare("SELECT observed_bytes,observed_requests,unknown_length_requests FROM media_delivery_quota_shadow").get();
 assert.equal(row.observed_bytes,50);
 assert.equal(row.observed_requests,2);
 assert.equal(row.unknown_length_requests,1);
 assert.equal(db.prepare("SELECT COUNT(*) n FROM media_delivery_quota_monthly").get().n,0);
 db.exec("UPDATE media_delivery_quota_shadow SET observed_requests=10000");
 assert.equal(observe(1,0),0);
 db.exec("UPDATE media_tenants SET status='suspended'; DELETE FROM media_delivery_quota_shadow");
 assert.equal(observe(1,0),0);
});

test("shadow window cannot block delivery and exact mode uses a fresh monthly ledger",async()=>{
 const ts=(await import("typescript")).default;
 const source=ts.transpileModule(read("workers/delivery-quota.ts"),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
 const q=await import("data:text/javascript;base64,"+Buffer.from(source).toString("base64"));
 const env={MEDIA_DELIVERY_QUOTA_SHADOW_FROM:"2026-12-17",MEDIA_DELIVERY_QUOTA_SHADOW_UNTIL:"2026-12-24",MEDIA_DELIVERY_QUOTA_SHADOW_TENANTS:"t",MEDIA_DELIVERY_QUOTA_START_MONTH:"2027-01-01",MEDIA_DELIVERY_QUOTA_TENANTS:"t"};
 assert.equal(q.quotaShadowEnabled(env,"t",Date.parse("2026-12-18")),true);
 assert.equal(q.quotaShadowEnabled(env,"other",Date.parse("2026-12-18")),false);
 assert.equal(q.quotaShadowEnabled(env,"t",Date.parse("2026-12-24")),false);
 assert.equal(q.quotaShadowEnabled({...env,MEDIA_DELIVERY_QUOTA_SHADOW_UNTIL:"2027-01-01"},"t",Date.parse("2026-12-18")),false);
 assert.equal(q.quotaEnabled(env,"t",Date.parse("2026-12-31")),false);
 assert.equal(q.quotaEnabled(env,"t",Date.parse("2027-01-01")),true);
 // Observational DB failure never propagates to the delivery response.
 await q.observeDelivery({...env,MEDIA_DB:{prepare(){throw Error("unavailable")}}},"t",50,Date.parse("2026-12-18"));
});

test("notice policy respects stages and does not backfill stale renewals",async()=>{
 const ts=(await import("typescript")).default;
 const transpile=(path)=>ts.transpileModule(read(path),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
 const url="data:text/javascript;base64,"+Buffer.from(transpile("workers/delivery-quota.ts")).toString("base64");
 const source=transpile("workers/notifications.ts").replace(/from ["']\.\/delivery-quota["']/, 'from "'+url+'"');
 const notices=await import("data:text/javascript;base64,"+Buffer.from(source).toString("base64"));
 const now=Date.parse("2026-12-16T12:00:00Z");
 const end=days=>new Date(now+days*86400000).toISOString();
 assert.equal(notices.renewalNotice(end(8),now),null);
 assert.equal(notices.renewalNotice(end(7),now).level,1);
 assert.equal(notices.renewalNotice(end(3),now).level,2);
 assert.equal(notices.renewalNotice(end(1),now).level,3);
 assert.equal(notices.renewalNotice(end(0),now).level,4);
 assert.equal(notices.renewalNotice(end(-15),now),null);
 const usage=(used,policy={})=>notices.usageNotice([{name:"Storage",used,limit:100}],"2026-12-01",policy);
 assert.equal(usage(69),null);
 assert.equal(usage(70).level,70);
 assert.equal(usage(88).level,85);
 assert.equal(usage(96).level,95);
 assert.equal(usage(100).level,100);
 assert.equal(usage(96,{warning95:false}).level,85);
 // No live provider calls with notices disabled or absent credentials.
 await notices.notifyCustomers({MEDIA_CUSTOMER_NOTICES:"false"},true,{});
 await notices.notifyCustomers({MEDIA_CUSTOMER_NOTICES:"true",MEDIA_MKETY_MAIL_API_KEY:"test",MEDIA_CUSTOMER_EMAIL_NOTICES:"false"},true,{});
});

test("maintenance analytics query uses verified literal UTC bounds, including month edges",async()=>{
 const ts=(await import("typescript")).default;
 const source=ts.transpileModule(read("workers/usage-query.ts"),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
 const {buildUsageQuery}=await import("data:text/javascript;base64,"+Buffer.from(source).toString("base64"));
 const cases=[
   ["2026-12-17T15:00:00Z","2026-12-15"],
   ["2026-12-17T00:10:00Z","2026-12-01"],
   ["2026-12-17T00:15:00Z","2026-12-15"],
   ["2027-01-01T16:00:00Z","2027-01-01"],
   ["2027-01-02T16:00:00Z","2027-01-01"],
   ["2028-03-01T00:00:00Z","2028-03-01"],
   ["2026-12-17T01:00:00+05:00","2026-12-14"]
 ];
 for(const [date,bound] of cases){
   const sql=buildUsageQuery(new Date(date));
   assert.equal(sql,"SELECT index1 AS tenantId, toDate(timestamp) AS day, SUM(double1 * _sample_interval) AS requests, SUM(double2 * _sample_interval) AS bytes FROM mkety_media_usage WHERE timestamp >= toDateTime('"+bound+" 00:00:00') GROUP BY tenantId, day ORDER BY day ASC");
 }
 assert.match(read("workers/maintenance.ts"),/const sql=buildUsageQuery\(new Date\(\)\)/);
});
