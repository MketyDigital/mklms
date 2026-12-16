import { NextResponse } from "next/server";
import { getCurrentUser } from "../../../../../src/lib/current-user";
import { getMediaDb,getMediaEnv } from "../../../../../src/lib/postgres";

export async function POST(request:Request){
  const user=await getCurrentUser();
  if(!user) return NextResponse.json({error:"Unauthorized"},{status:401});
  if(user.role==="billing") return NextResponse.json({error:"Forbidden"},{status:403});

  const body=await request.json().catch(()=>null) as any;
  const reservationId=String(body?.reservationId||"");
  const objectId=String(body?.objectId||"");
  const parts=Array.isArray(body?.parts)?body.parts:[];
  if(!reservationId||!objectId||!parts.length) return NextResponse.json({error:"Invalid completion"},{status:400});

  const db=getMediaDb();
  const reservation=await db.prepare(
    "SELECT r.provider_upload_id,r.storage_key,r.bucket_id,r.reserved_bytes,r.committed_at,o.status AS object_status FROM media_quota_reservations r JOIN media_objects o ON o.id=? AND o.id=r.reservation_key AND o.bucket_id=r.bucket_id WHERE r.id=? AND r.tenant_id=? AND ((r.committed_at IS NOT NULL AND o.status='ready') OR (r.committed_at IS NULL AND o.status='pending' AND datetime(r.expires_at)>datetime('now'))) LIMIT 1"
  ).bind(objectId,reservationId,user.tenantId).first<any>();
  if(reservation?.committed_at && reservation.object_status==="ready") return NextResponse.json({ok:true});
  if(!reservation?.provider_upload_id||!reservation?.storage_key) return NextResponse.json({error:"Upload expired"},{status:409});

  if(parts.length>Math.ceil(Number(reservation.reserved_bytes)/(5*1024*1024))) return NextResponse.json({error:"Part count does not match reservation"},{status:400});
  if(parts.length>10000) return NextResponse.json({error:"Too many parts"},{status:400});
  const normalized=parts.map((part:any)=>({partNumber:Number(part.partNumber),etag:String(part.etag||"")})).filter((p:any)=>Number.isInteger(p.partNumber)&&p.partNumber>0&&p.partNumber<=10000&&p.etag);
  if(normalized.some((p:any,i:number)=>p.partNumber!==i+1)) return NextResponse.json({error:"Parts must be ordered and contiguous"},{status:400});
  if(normalized.length!==parts.length) return NextResponse.json({error:"Invalid parts"},{status:400});

  const bucket=getMediaEnv().MEDIA_R2_BUCKET;
  if(!bucket) return NextResponse.json({error:"R2 unavailable"},{status:503});

  const multipart=bucket.resumeMultipartUpload(String(reservation.storage_key),String(reservation.provider_upload_id));
  let stored:R2Object|null=null;
  try { stored=await multipart.complete(normalized); }
  catch(error) {
    // A completed multipart upload may have succeeded before a response or DB commit failed.
    stored=await bucket.head(String(reservation.storage_key));
    if(!stored) throw error;
  }
  if(!stored || stored.size!==Number(reservation.reserved_bytes)){
    // Never mark an unverified object READY or commit quota on a size mismatch.
    // Keep the reservation for operator reconciliation rather than deleting customer data.
    console.error("Media R2 completed upload size verification failed");
    return NextResponse.json({error:"Uploaded file could not be verified. Please contact support."},{status:409});
  }

  await db.batch([
    db.prepare("INSERT INTO media_usage_daily (tenant_id,usage_date,uploads) SELECT ?,date('now'),1 WHERE EXISTS (SELECT 1 FROM media_quota_reservations r JOIN media_objects o ON o.id=r.reservation_key WHERE r.id=? AND r.committed_at IS NULL AND o.status='pending') ON CONFLICT(tenant_id,usage_date) DO UPDATE SET uploads=uploads+1").bind(user.tenantId,reservationId),
    db.prepare("UPDATE media_objects SET status='ready',size_bytes=?,etag=? WHERE id=? AND status='pending' AND EXISTS (SELECT 1 FROM media_quota_reservations r WHERE r.id=? AND r.reservation_key=media_objects.id AND r.committed_at IS NULL)").bind(stored.size,stored.etag||null,objectId,reservationId),
    db.prepare("UPDATE media_quota_reservations SET committed_at=datetime('now') WHERE id=? AND committed_at IS NULL AND EXISTS (SELECT 1 FROM media_objects WHERE id=media_quota_reservations.reservation_key AND status='ready')").bind(reservationId),
  ]);

  return NextResponse.json({ok:true});
}
