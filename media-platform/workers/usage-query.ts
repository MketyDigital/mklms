// Keep the indexed, weighted query. Calculate the lower bound in UTC instead
// of relying on unsupported nested greatest()/INTERVAL expressions in AE SQL.
export function buildUsageQuery(now:Date):string{
  const monthStart=Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),1);
  const dayStart=Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),now.getUTCDate());
  const fullMonth=now.getUTCHours()===0&&now.getUTCMinutes()<15;
  const start=new Date(fullMonth?monthStart:Math.max(monthStart,dayStart-2*86400000));
  const lowerBound=start.toISOString().slice(0,10)+" 00:00:00";
  return [
    "SELECT index1 AS tenantId, toDate(timestamp) AS day,",
    "SUM(double1 * _sample_interval) AS requests,",
    "SUM(double2 * _sample_interval) AS bytes",
    "FROM mkety_media_usage",
    "WHERE timestamp >= toDateTime('"+lowerBound+"')",
    "GROUP BY tenantId, day",
    "ORDER BY day ASC"
  ].join(" ");
}
