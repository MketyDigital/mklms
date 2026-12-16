import { NextResponse } from "next/server";
import { getCurrentUser } from "../../../src/lib/current-user";
import { getTenantState } from "../../../src/lib/tenant-state";
import { getMediaDb, getMediaEnv } from "../../../src/lib/postgres";
import { configuredProviders } from "../../../src/config/providers";
import { getProviderEnv } from "../../../src/lib/provider-env";
import { allowMutation } from "../../../src/lib/rate-limit";
import { allowRequest } from "../../../src/auth/rate-limit";

function slugify(input:string){
  return input.toLowerCase().trim().replace(/[^a-z0-9]+/g,"-").replace(/^-+|-+$/g,"").slice(0,50);
}

export async function POST(request:Request){
  if(!(await allowRequest(request,"MEDIA_MUTATION_RATE_LIMITER","bucket-create"))) return new Response("Too many requests",{status:429});
  const user=await getCurrentUser();
  if(!user) return NextResponse.redirect(new URL("/login",request.url),303);
  if(!(await allowMutation(user.userId))) return NextResponse.redirect(new URL("/buckets?error=rate",request.url),303);
  if(user.role==="billing") return new Response("Forbidden",{status:403});

  const state=await getTenantState(user.tenantId);
  if(state.status!=="active" || state.subscriptionStatus!=="active" || !state.renewalAt || !(Date.parse(state.renewalAt)>Date.now())) return NextResponse.redirect(new URL("/billing",request.url),303);
  if(state.bucketsUsed>=state.bucketLimit) return NextResponse.redirect(new URL("/buckets?error=limit",request.url),303);

  const form=await request.formData();
  const name=String(form.get("name")||"");
  const slug=slugify(name);
  if(!slug) return NextResponse.redirect(new URL("/buckets?error=name",request.url),303);

  const db=getMediaDb();
  const id=crypto.randomUUID();
  let poolKey="r2-global";
  if(state.enterpriseFeatures && state.preferredPoolKey){
    const requested=String(state.preferredPoolKey);
    const pool=await db.prepare("SELECT available_to_customers FROM media_provider_pools WHERE pool_key=? LIMIT 1").bind(requested).first<any>();
    const provider=configuredProviders(getProviderEnv()).find((item)=>item.id===requested);
    if(pool?.available_to_customers && provider?.status==="active") poolKey=requested;
  }
  const prefix="tenants/"+user.tenantId+"/buckets/"+id+"/";
  const cacheControl="public, max-age=86400, s-maxage=86400, stale-while-revalidate=3600";

  try{
    const inserted=await db.prepare("INSERT INTO media_buckets (id,tenant_id,slug,pool_key,prefix,cache_control) SELECT ?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM media_buckets WHERE tenant_id=?) < (SELECT COALESCE(c.logical_buckets,p.logical_buckets) FROM media_tenants t JOIN media_plans p ON p.code=t.plan_code LEFT JOIN media_tenant_commercial_terms c ON c.tenant_id=t.id JOIN media_subscriptions s ON s.tenant_id=t.id WHERE t.id=? AND t.status='active' AND s.status='active' AND datetime(s.current_period_end)>datetime('now'))")
      .bind(id,user.tenantId,slug,poolKey,prefix,cacheControl,user.tenantId,user.tenantId).run();
    if(!inserted.meta.changes) return NextResponse.redirect(new URL("/buckets?error=limit",request.url),303);

    const directory=getMediaEnv().BUCKET_DIRECTORY;
    if(directory){
      await directory.put(user.tenantSlug+"/"+slug,JSON.stringify({
        tenantId:user.tenantId,
        bucketId:id,
        poolKey,
        prefix,
        cacheControl,
        deliveryBlocked:state.deliveryUsedBytes>=state.deliveryLimitBytes || state.requestsUsed>=state.requestLimit,
      }));
    }

    await db.prepare("DELETE FROM media_route_sync_state WHERE tenant_id=?").bind(user.tenantId).run();
    await db.prepare("INSERT INTO media_audit_log (id,tenant_id,actor_type,actor_id,action,target_type,target_id) VALUES (?,?,'customer',?,'bucket.created','bucket',?)")
      .bind(crypto.randomUUID(),user.tenantId,user.userId,id).run();

    return NextResponse.redirect(new URL("/buckets/"+id,request.url),303);
  }catch{
    return NextResponse.redirect(new URL("/buckets?error=exists",request.url),303);
  }
}
