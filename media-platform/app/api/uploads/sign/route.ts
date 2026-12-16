import { NextResponse } from "next/server";
import { getCurrentUser } from "../../../../src/lib/current-user";
import { getTenantState } from "../../../../src/lib/tenant-state";
import { getMediaDb, getMediaEnv } from "../../../../src/lib/postgres";
import { getProviderEnv } from "../../../../src/lib/provider-env";
import { createProvider } from "../../../../src/providers/factory";
import { allowMutation } from "../../../../src/lib/rate-limit";
import { allowRequest } from "../../../../src/auth/rate-limit";

function safeName(name:string){
  return name.replace(/[^A-Za-z0-9._-]+/g,"-").replace(/^-+|-+$/g,"").slice(-180) || "file";
}

export async function POST(request:Request){
  if(!(await allowRequest(request,"MEDIA_MUTATION_RATE_LIMITER","upload-sign"))) return NextResponse.json({error:"Too many requests"},{status:429});
  const user=await getCurrentUser();
  if(!user) return NextResponse.json({error:"Unauthorized"},{status:401});
  if(!(await allowMutation(user.userId))) return NextResponse.json({error:"Too many requests"},{status:429});
  if(user.role==="billing") return NextResponse.json({error:"Forbidden"},{status:403});

  const state=await getTenantState(user.tenantId);
  if(state.status!=="active" || state.subscriptionStatus!=="active" || !state.renewalAt || !(Date.parse(state.renewalAt)>Date.now())) return NextResponse.json({error:"Account inactive or payment due"},{status:403});

  const body=await request.json().catch(()=>null) as any;
  const bucketId=String(body?.bucketId||"");
  const name=String(body?.name||"");
  const contentType=String(body?.contentType||"application/octet-stream");
  const size=Math.floor(Number(body?.size||0));

  if(!bucketId || !name || !Number.isFinite(size) || size<=0) return NextResponse.json({error:"Invalid upload"},{status:400});
  if(size>state.maxObjectBytes) return NextResponse.json({error:"File exceeds maximum object size"},{status:413});

  const db=getMediaDb();
  const bucket=await db.prepare("SELECT id,slug,prefix,pool_key FROM media_buckets WHERE id=? AND tenant_id=? LIMIT 1").bind(bucketId,user.tenantId).first<any>();
  if(!bucket) return NextResponse.json({error:"Bucket not found"},{status:404});

  const reservations=await db.prepare("SELECT COALESCE(SUM(reserved_bytes),0) AS bytes FROM media_quota_reservations WHERE tenant_id=? AND committed_at IS NULL AND datetime(expires_at)>datetime('now')").bind(user.tenantId).first<any>();
  const reserved=Number(reservations?.bytes||0);
  if(state.storageUsedBytes+reserved+size>state.storageLimitBytes){
    return NextResponse.json({error:"Storage limit reached"},{status:409});
  }

  const objectId=crypto.randomUUID();
  const objectKey=objectId+"-"+safeName(name);
  const storageKey=String(bucket.prefix)+objectKey;
  const reservationId=crypto.randomUUID();
  const expiresAt=new Date(Date.now()+30*60*1000).toISOString();
  const publicUrl="https://assets.mkety.app/"+encodeURIComponent(user.tenantSlug)+"/"+encodeURIComponent(String(bucket.slug))+"/"+objectKey;

  try{
    // The conditional INSERT and pending object creation execute in one D1 batch.
    // Re-read current commercial limits inside the write, not from a stale snapshot.
    const allocation=await db.batch([
      db.prepare("INSERT INTO media_quota_reservations (id,tenant_id,bucket_id,reservation_key,reserved_bytes,expires_at,storage_key) SELECT ?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM media_tenants t JOIN media_plans p ON p.code=t.plan_code LEFT JOIN media_tenant_commercial_terms c ON c.tenant_id=t.id JOIN media_subscriptions s ON s.tenant_id=t.id WHERE t.id=? AND t.status='active' AND s.status='active' AND datetime(s.current_period_end)>datetime('now') AND ?<=COALESCE(c.max_object_bytes,p.max_object_bytes) AND ?+(SELECT COALESCE(SUM(o.size_bytes),0) FROM media_objects o JOIN media_buckets b ON b.id=o.bucket_id WHERE b.tenant_id=t.id AND o.status='ready')+(SELECT COALESCE(SUM(r.reserved_bytes),0) FROM media_quota_reservations r WHERE r.tenant_id=t.id AND r.committed_at IS NULL AND datetime(r.expires_at)>datetime('now'))<=COALESCE(c.storage_bytes,p.storage_bytes)+(SELECT COALESCE(SUM(a.storage_bytes),0) FROM media_tenant_addons a WHERE a.tenant_id=t.id AND datetime(a.starts_at)<=datetime('now') AND datetime(a.ends_at)>datetime('now')))").bind(reservationId,user.tenantId,bucketId,objectId,size,expiresAt,storageKey,user.tenantId,size,size),
      db.prepare("INSERT INTO media_objects (id,bucket_id,object_key,content_type,size_bytes,status) SELECT ?,?,?,?,?,'pending' WHERE EXISTS (SELECT 1 FROM media_quota_reservations WHERE id=?)").bind(objectId,bucketId,objectKey,contentType,size,reservationId),
    ]);
    if(!allocation[0].meta.changes) return NextResponse.json({error:"Storage limit reached or account inactive"},{status:409});
    if(String(bucket.pool_key)==="r2-global" && getMediaEnv().MEDIA_R2_BUCKET){
      const multipart=await getMediaEnv().MEDIA_R2_BUCKET!.createMultipartUpload(storageKey,{httpMetadata:{contentType}});
      try {
        await db.prepare("UPDATE media_quota_reservations SET provider_upload_id=? WHERE id=?").bind(multipart.uploadId,reservationId).run();
      } catch(error) {
        await multipart.abort().catch(()=>undefined);
        throw error;
      }
      return NextResponse.json({uploadMode:"r2-multipart",reservationId,objectId,objectKey,publicUrl,chunkSize:20*1024*1024});
    }

    const provider=createProvider(String(bucket.pool_key),getProviderEnv());
    const uploadUrl=await provider.createUploadUrl({key:storageKey,contentType,expiresInSeconds:900});
    const uploadHeaders=String(bucket.pool_key)==="azure-blob" ? {"x-ms-blob-type":"BlockBlob","content-type":contentType} : {"content-type":contentType};
    return NextResponse.json({uploadMode:"presigned",uploadUrl,uploadHeaders,reservationId,objectId,objectKey,publicUrl});
  }catch(error){
    await db.batch([
      db.prepare("DELETE FROM media_quota_reservations WHERE id=?").bind(reservationId),
      db.prepare("DELETE FROM media_objects WHERE id=?").bind(objectId),
    ]);
    console.error(error);
    return NextResponse.json({error:"Upload provider is not ready"},{status:503});
  }
}
