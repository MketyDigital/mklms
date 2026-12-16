import { NextResponse } from "next/server";
import { getCurrentUser } from "../../../../../src/lib/current-user";
import { getMediaDb,getMediaEnv } from "../../../../../src/lib/postgres";

export async function PUT(request:Request){
  const user=await getCurrentUser();
  if(!user) return NextResponse.json({error:"Unauthorized"},{status:401});
  if(user.role==="billing") return NextResponse.json({error:"Forbidden"},{status:403});

  const url=new URL(request.url);
  const reservationId=url.searchParams.get("reservationId")||"";
  const partNumber=Number(url.searchParams.get("partNumber")||0);
  if(!reservationId||!Number.isInteger(partNumber)||partNumber<1||partNumber>10000){
    return NextResponse.json({error:"Invalid part"},{status:400});
  }

  const db=getMediaDb();
  const reservation=await db.prepare(
    "SELECT r.provider_upload_id,r.storage_key,r.reserved_bytes FROM media_quota_reservations r WHERE r.id=? AND r.tenant_id=? AND r.committed_at IS NULL AND datetime(r.expires_at)>datetime('now') AND EXISTS (SELECT 1 FROM media_tenants t JOIN media_subscriptions s ON s.tenant_id=t.id WHERE t.id=r.tenant_id AND t.status='active' AND s.status='active' AND datetime(s.current_period_end)>datetime('now')) LIMIT 1"
  ).bind(reservationId,user.tenantId).first<any>();
  if(!reservation?.provider_upload_id||!reservation?.storage_key) return NextResponse.json({error:"Upload expired"},{status:409});

  const bucket=getMediaEnv().MEDIA_R2_BUCKET;
  if(!bucket) return NextResponse.json({error:"R2 unavailable"},{status:503});

  const expectedSize=Number(reservation.reserved_bytes);
  if(!Number.isSafeInteger(expectedSize)||expectedSize<=0||partNumber>Math.ceil(expectedSize/(5*1024*1024))) return NextResponse.json({error:"Part exceeds reservation"},{status:413});
  const body=await request.arrayBuffer();
  if(body.byteLength<=0 || body.byteLength>25*1024*1024 || body.byteLength>expectedSize) return NextResponse.json({error:"Invalid chunk size"},{status:413});

  // Record the first size of each part atomically. Same-size retries remain valid.
  const allocation=await db.prepare("INSERT INTO media_upload_parts (reservation_id,part_number,size_bytes) SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM media_quota_reservations r WHERE r.id=? AND r.tenant_id=? AND r.committed_at IS NULL AND datetime(r.expires_at)>datetime('now') AND EXISTS (SELECT 1 FROM media_tenants t JOIN media_subscriptions s ON s.tenant_id=t.id WHERE t.id=r.tenant_id AND t.status='active' AND s.status='active' AND datetime(s.current_period_end)>datetime('now')) AND ?+(SELECT COALESCE(SUM(p.size_bytes),0) FROM media_upload_parts p WHERE p.reservation_id=r.id AND p.part_number<>?)<=r.reserved_bytes) ON CONFLICT(reservation_id,part_number) DO UPDATE SET size_bytes=excluded.size_bytes WHERE media_upload_parts.size_bytes=excluded.size_bytes").bind(reservationId,partNumber,body.byteLength,reservationId,user.tenantId,body.byteLength,partNumber).run();
  if(!allocation.meta.changes) return NextResponse.json({error:"Part exceeds reservation or retry size changed"},{status:409});
  const multipart=bucket.resumeMultipartUpload(String(reservation.storage_key),String(reservation.provider_upload_id));
  const uploaded=await multipart.uploadPart(partNumber,body);
  return NextResponse.json({partNumber:uploaded.partNumber,etag:uploaded.etag});
}
