import { NextResponse } from "next/server";
import { getCurrentUser } from "../../../../../src/lib/current-user";
import { getMediaDb,getMediaEnv } from "../../../../../src/lib/postgres";

export async function POST(request:Request){
  const user=await getCurrentUser();
  if(!user) return NextResponse.json({error:"Unauthorized"},{status:401});

  if(user.role==="billing") return NextResponse.json({error:"Forbidden"},{status:403});
  const body=await request.json().catch(()=>null) as any;
  const reservationId=String(body?.reservationId||"");
  if(!reservationId) return NextResponse.json({ok:true});

  const db=getMediaDb();
  const reservation=await db.prepare(
    "SELECT provider_upload_id,storage_key,reservation_key FROM media_quota_reservations WHERE id=? AND tenant_id=? AND committed_at IS NULL LIMIT 1"
  ).bind(reservationId,user.tenantId).first<any>();

  if(!reservation) return NextResponse.json({ok:true});
  const bucket=getMediaEnv().MEDIA_R2_BUCKET;
  if(!reservation.provider_upload_id||!reservation.storage_key||!bucket){
    // Do not remove the only record of an upload whose provider state is unknown.
    return NextResponse.json({error:"Upload cannot be safely aborted; retry or contact support."},{status:409});
  }
  try{
    // A prior completion might have succeeded before the database was updated.
    // Preserve its reservation for finalization or reconciliation.
    if(await bucket.head(String(reservation.storage_key))){
      return NextResponse.json({error:"Upload has already completed; finalize it instead."},{status:409});
    }
    await bucket.resumeMultipartUpload(String(reservation.storage_key),String(reservation.provider_upload_id)).abort();
  }catch{
    return NextResponse.json({error:"Upload abort could not be verified; retry or contact support."},{status:409});
  }

  await db.batch([
    db.prepare("DELETE FROM media_objects WHERE id=? AND status='pending' AND EXISTS (SELECT 1 FROM media_quota_reservations r WHERE r.id=? AND r.reservation_key=media_objects.id AND r.committed_at IS NULL)").bind(String(reservation.reservation_key),reservationId),
    db.prepare("DELETE FROM media_quota_reservations WHERE id=? AND committed_at IS NULL AND NOT EXISTS (SELECT 1 FROM media_objects o WHERE o.id=media_quota_reservations.reservation_key AND o.status='ready')").bind(reservationId),
  ]);
  return NextResponse.json({ok:true});
}
