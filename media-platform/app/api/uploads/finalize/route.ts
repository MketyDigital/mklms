import { NextResponse } from "next/server";
import { getCurrentUser } from "../../../../src/lib/current-user";
import { getMediaDb } from "../../../../src/lib/postgres";
import { allowRequest } from "../../../../src/auth/rate-limit";
import { createProvider } from "../../../../src/providers/factory";
import { getProviderEnv } from "../../../../src/lib/provider-env";

export async function POST(request:Request){
  if(!(await allowRequest(request,"MEDIA_MUTATION_RATE_LIMITER","upload-finalize"))) return NextResponse.json({error:"Too many requests"},{status:429});
  const user=await getCurrentUser();
  if(!user) return NextResponse.json({error:"Unauthorized"},{status:401});
  if(user.role==="billing") return NextResponse.json({error:"Forbidden"},{status:403});

  const body=await request.json().catch(()=>null) as any;
  const reservationId=String(body?.reservationId||"");
  const objectId=String(body?.objectId||"");
  if(!reservationId||!objectId) return NextResponse.json({error:"Invalid request"},{status:400});

  const db=getMediaDb();
  const row=await db.prepare(
    "SELECT r.id,r.reserved_bytes,r.committed_at,o.status AS object_status,o.object_key,b.prefix,b.pool_key FROM media_quota_reservations r JOIN media_buckets b ON b.id=r.bucket_id JOIN media_objects o ON o.id=? AND o.id=r.reservation_key AND o.bucket_id=b.id WHERE r.id=? AND r.tenant_id=? AND ((r.committed_at IS NOT NULL AND o.status='ready') OR (r.committed_at IS NULL AND o.status='pending' AND datetime(r.expires_at)>datetime('now'))) LIMIT 1"
  ).bind(objectId,reservationId,user.tenantId).first<any>();
  if(!row) return NextResponse.json({error:"Upload reservation expired"},{status:409});
  if(row.committed_at && row.object_status==="ready") return NextResponse.json({ok:true});

  const provider=createProvider(String(row.pool_key),getProviderEnv());
  const head=await provider.headObject(String(row.prefix)+String(row.object_key));
  if(!head) return NextResponse.json({error:"Uploaded object was not found"},{status:409});
  if(Number(head.size)!==Number(row.reserved_bytes)){
    // Keep the physical object and reservation for reconciliation. A concurrent
    // finalization or interrupted provider request must never delete customer data.
    console.error("Media presigned upload size verification failed");
    return NextResponse.json({error:"Uploaded size did not match reservation"},{status:409});
  }

  await db.batch([
    db.prepare("INSERT INTO media_usage_daily (tenant_id,usage_date,uploads) SELECT ?,date('now'),1 WHERE EXISTS (SELECT 1 FROM media_quota_reservations r JOIN media_objects o ON o.id=r.reservation_key WHERE r.id=? AND r.committed_at IS NULL AND o.status='pending') ON CONFLICT(tenant_id,usage_date) DO UPDATE SET uploads=uploads+1").bind(user.tenantId,reservationId),
    db.prepare("UPDATE media_objects SET status='ready',size_bytes=?,etag=? WHERE id=? AND status='pending' AND EXISTS (SELECT 1 FROM media_quota_reservations r WHERE r.id=? AND r.reservation_key=media_objects.id AND r.committed_at IS NULL)").bind(Number(head.size),head.etag||null,objectId,reservationId),
    db.prepare("UPDATE media_quota_reservations SET committed_at=datetime('now') WHERE id=? AND committed_at IS NULL AND EXISTS (SELECT 1 FROM media_objects WHERE id=media_quota_reservations.reservation_key AND status='ready')").bind(reservationId),
  ]);
  const committed=await db.prepare("SELECT r.committed_at FROM media_quota_reservations r JOIN media_objects o ON o.id=r.reservation_key AND o.bucket_id=r.bucket_id WHERE r.id=? AND r.tenant_id=? AND o.id=? AND o.status='ready' AND r.committed_at IS NOT NULL LIMIT 1").bind(reservationId,user.tenantId,objectId).first();
  if(!committed) return NextResponse.json({error:"Upload reservation changed during finalization"},{status:409});
  return NextResponse.json({ok:true});
}
