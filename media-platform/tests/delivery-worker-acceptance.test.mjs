import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";
import ts from "typescript";

const read=path=>readFileSync(new URL("../"+path,import.meta.url),"utf8");
const transpile=path=>ts.transpileModule(read(path),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
const url=code=>"data:text/javascript;base64,"+Buffer.from(code).toString("base64");
const quotaUrl=url(transpile("workers/delivery-quota.ts"));
const providerUrl=url('export function createProvider(){return {async createDownloadUrl(){return "https://fixture-provider.invalid/object"}}}');
const code=transpile("workers/delivery.ts")
 .replace(/from ["']\.\.\/src\/providers\/factory["']/, 'from "'+providerUrl+'"')
 .replace(/from ["']\.\/delivery-quota["']/, 'from "'+quotaUrl+'"');
const worker=(await import(url(code))).default;
const month=new Date().toISOString().slice(0,7)+"-01";

function database(){
 const db=new DatabaseSync(":memory:");
 db.exec(read("schema.d1.sql"));
 db.exec(read("migrations/20261216-safe-enforcement.sql"));
 db.exec("INSERT INTO media_tenants(id,slug,name,status,plan_code) VALUES ('old','old','Old fixture','active','starter'),('new','new','New fixture','active','starter'); INSERT INTO media_subscriptions(tenant_id,status,current_period_end) VALUES ('old','active','2099-01-01'),('new','active','2099-01-01'); INSERT INTO media_tenant_commercial_terms(tenant_id,base_plan_code,delivery_bytes,delivery_requests) VALUES ('old','starter',20,6),('new','starter',20,6);");
 const binding={prepare(sql){return {bind(...values){const stmt=db.prepare(sql);const args=Object.fromEntries(values.map((v,i)=>["?"+(i+1),v]));return {async first(){return stmt.get(args)??null},async run(){return {meta:{changes:stmt.run(args).changes}}}}}}}};
 return {db,binding};
}

test("actual delivery Worker meters R2 cache, HEAD, ranges, custom domains and external responses",async()=>{
 const {db,binding}=database();
 const cached=new Map();
 const previousCaches=globalThis.caches,previousFetch=globalThis.fetch;
 const pending=[], points=[];
 let reads=0;
 const routes={
  "old/files":{tenantId:"old",bucketId:"b1",poolKey:"r2-global",prefix:"old/"},
  "new/files":{tenantId:"new",bucketId:"b2",poolKey:"r2-global",prefix:"new/"},
  "old/external":{tenantId:"old",bucketId:"b3",poolKey:"fixture-external",prefix:"ext/"},
  "domain/fixture.invalid":{tenantSlug:"old"}
 };
 globalThis.caches={default:{
   async match(req){const item=cached.get(req.url);return item?new Response(item.body,{headers:item.headers,status:item.status}):undefined},
   async put(req,res){cached.set(req.url,{body:new Uint8Array(await res.arrayBuffer()),headers:new Headers(res.headers),status:res.status})}
 }};
 globalThis.fetch=async(req,init)=>{
   assert.equal(String(req),"https://fixture-provider.invalid/object");
   const known=externalKnown;
   return new Response(init.method==="HEAD"?null:new Uint8Array([1,2]),{headers:{"content-type":"image/png",...(known?{"content-length":"2"}:{})}});
 };
 let externalKnown=true;
 const env={MEDIA_DB:binding,MEDIA_DELIVERY_QUOTA_START_MONTH:month,MEDIA_DELIVERY_QUOTA_TENANTS:"old",
  BUCKET_DIRECTORY:{async get(key){return routes[key]??null}},
  MEDIA_R2_BUCKET:{async get(key,opts){reads++; if(!key.endsWith("file"))return null;const range=opts?.range; const n=range?Math.min(range.length??4-range.offset,4-range.offset):4;return {size:4,httpEtag:'"fixture"',...(range?{range:{offset:range.offset,length:n}}:{}),body:new Uint8Array(n),writeHttpMetadata(headers){headers.set("content-type","image/png")}}}},
  MEDIA_USAGE_ANALYTICS:{writeDataPoint(p){points.push(p)}}
 };
 const ctx={waitUntil(p){pending.push(p)}};
 async function request(path,method="GET",headers={}){
   const response=await worker.fetch(new Request(path.startsWith("https:")?path:"https://assets.mkety.app/"+path,{method,headers}),env,ctx);
   await response.arrayBuffer();
   await Promise.all(pending.splice(0));
   return response;
 }
 function ledger(id){return db.prepare("SELECT reserved_bytes,reserved_requests FROM media_delivery_quota_monthly WHERE tenant_id=?").get(id)}
 try{
   assert.equal((await request("old/files/file")).status,200);
   assert.equal(reads,1);
   assert.equal((await request("old/files/file")).headers.get("X-Mkety-Cache"),"HIT");
   assert.equal(reads,1);
   assert.equal((await request("old/files/file","HEAD")).status,200);
   assert.equal((await request("old/files/file","GET",{range:"bytes=1-2"})).status,206);
   assert.equal((await request("https://fixture.invalid/files/file")).status,200);
   assert.equal((await request("old/external/file")).status,200);
   assert.deepEqual({...ledger("old")},{reserved_bytes:16,reserved_requests:6});
   assert.equal((await request("old/files/file")).status,429);
   assert.equal(points.length,6);
   routes["old/files"].deliveryBlocked=true;
   assert.equal((await request("old/files/file")).status,404);
   routes["old/files"].deliveryBlocked=false;
   assert.equal((await request("new/files/file")).status,200);
   assert.equal(ledger("new"),undefined); // known current opt-in gap; future enrollment not implemented
   env.MEDIA_DELIVERY_QUOTA_TENANTS="old,new";
   assert.equal((await request("new/files/file")).status,200);
   assert.deepEqual({...ledger("new")},{reserved_bytes:4,reserved_requests:1});
   db.exec("UPDATE media_tenant_commercial_terms SET delivery_requests=10 WHERE tenant_id='old'");
   externalKnown=false;
   assert.equal((await request("old/external/file?uncached=1")).status,503);
   assert.deepEqual({...ledger("old")},{reserved_bytes:16,reserved_requests:6});
   db.exec("UPDATE media_tenants SET status='suspended' WHERE id='old'");
   assert.equal((await request("old/files/file")).status,429);
   assert.deepEqual({...ledger("old")},{reserved_bytes:16,reserved_requests:6});
 }finally{globalThis.caches=previousCaches;globalThis.fetch=previousFetch;db.close()}
});
