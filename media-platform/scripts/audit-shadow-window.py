"""Read-only, private-in-memory comparison of the verified Media shadow window."""
import datetime as dt
from decimal import Decimal
import json
import os
import sys
import urllib.request

UTC = dt.timezone.utc
FROM = "2026-12-18"
UNTIL = "2026-12-25"  # exclusive
EXPECTED_COHORT = 2


def days_between(start, end):
    start, end = dt.date.fromisoformat(start), dt.date.fromisoformat(end)
    return [(start + dt.timedelta(days=i)).isoformat() for i in range((end-start).days)]


def compare(tenants, dates, shadow, analytics, daily):
    """Input maps stay private; output only aggregate results per date."""
    result = []
    for day in dates:
        row = dict(day=day, cohort=len(tenants), shadow_requests=0, shadow_bytes=0,
                   analytics_requests=0, analytics_bytes=0, daily_requests=0,
                   daily_bytes=0, unknown_lengths=0, capped_tenant_days=0,
                   no_observation_both=0, missing_shadow=0, missing_analytics=0,
                   missing_daily=0, mismatched_request_days=0, mismatched_byte_days=0,
                   max_sample_interval=0)
        for tenant in tenants:
            key = (tenant, day)
            s, a, d = shadow.get(key), analytics.get(key), daily.get(key)
            sr, sb, unknown = s or (0, 0, 0)
            ar, ab, sample = a or (0, 0, 0)
            dr, db = d or (0, 0)
            row["shadow_requests"] += sr
            row["shadow_bytes"] += sb
            row["analytics_requests"] += ar
            row["analytics_bytes"] += ab
            row["daily_requests"] += dr
            row["daily_bytes"] += db
            row["unknown_lengths"] += unknown
            row["max_sample_interval"] = max(row["max_sample_interval"], sample)
            row["capped_tenant_days"] += int(sr >= 10000)
            row["no_observation_both"] += int(s is None and a is None)
            row["missing_shadow"] += int(s is None and (a is not None or d is not None))
            row["missing_analytics"] += int(a is None and (s is not None or d is not None))
            row["missing_daily"] += int(d is None and (s is not None or a is not None))
            row["mismatched_request_days"] += int(sr != ar)
            row["mismatched_byte_days"] += int(sb != ab)
        result.append(row)
    return result


def quote(value):
    return "'" + str(value).replace("'", "''") + "'"


def keyed(rows, tenant, day, columns):
    result = {}
    for row in rows:
        key = (str(row[tenant]), str(row[day]))
        if key in result:
            raise ValueError("duplicate group")
        measured = tuple(Decimal(str(row[c])) for c in columns)
        if any(not v.is_finite() or v < 0 or v != v.to_integral_value() for v in measured):
            raise ValueError("non-integral or invalid measurement")
        values = tuple(int(v) for v in measured)
        result[key] = values
    return result


def main(now=None):
    now = now or dt.datetime.now(UTC)
    # Allow an extra UTC day for ingestion and reconciliation. No API calls early.
    if now < dt.datetime.fromisoformat(UNTIL).replace(tzinfo=UTC) + dt.timedelta(days=1):
        print("Shadow acceptance deferred: full window plus reconciliation day has not elapsed.")
        return
    account = os.environ["CLOUDFLARE_ACCOUNT_ID"]
    token = os.environ["CLOUDFLARE_API_TOKEN"]
    if not account or not token:
        raise ValueError("missing audit credentials")
    base = "https://api.cloudflare.com/client/v4/accounts/" + account

    def api(path, body=None, sql=False):
        headers = {"Authorization": "Bearer " + token}
        if body is not None:
            headers["Content-Type"] = "text/plain" if sql else "application/json"
        data = None if body is None else body.encode() if sql else json.dumps(body).encode()
        request = urllib.request.Request(base + path, data=data, headers=headers)
        with urllib.request.urlopen(request, timeout=25) as response:
            payload = json.load(response)
        if sql:
            if not isinstance(payload.get("data"), list):
                raise ValueError("invalid analytics response")
            return payload["data"]
        if not payload.get("success"):
            raise ValueError("API failure")
        return payload["result"]

    deployments = api("/workers/scripts/mkety-media-assets/deployments?per_page=1")["deployments"]
    versions = deployments[0]["versions"]
    if len(versions) != 1 or versions[0]["percentage"] != 100:
        raise ValueError("non-single active version")
    v = api("/workers/scripts/mkety-media-assets/versions/" + versions[0]["version_id"])
    bindings = {b["name"]: b["text"] for b in v["resources"]["bindings"] if b["type"] == "plain_text"}
    if (bindings.get("MEDIA_DELIVERY_QUOTA_SHADOW_FROM") != FROM
            or bindings.get("MEDIA_DELIVERY_QUOTA_SHADOW_UNTIL") != UNTIL
            or bindings.get("MEDIA_DELIVERY_QUOTA_START_MONTH")
            or bindings.get("MEDIA_DELIVERY_QUOTA_TENANTS")):
        raise ValueError("live window or exact configuration changed; manual review required")
    tenants = [x.strip() for x in bindings.get("MEDIA_DELIVERY_QUOTA_SHADOW_TENANTS", "").split(",") if x.strip()]
    if len(tenants) != EXPECTED_COHORT or len(set(tenants)) != EXPECTED_COHORT or "*" in tenants:
        raise ValueError("unexpected cohort; manual review required")
    dbs = [d for d in api("/d1/database?per_page=100") if d["name"] == "mkety-media"]
    if len(dbs) != 1:
        raise ValueError("ambiguous database")
    db = dbs[0].get("uuid") or dbs[0]["id"]
    ids = ",".join(quote(t) for t in tenants)
    where = f"tenant_id IN ({ids}) AND usage_date >= '{FROM}' AND usage_date < '{UNTIL}'"
    def query(sql):
        return api("/d1/database/" + db + "/query", {"sql": sql})[0]["results"]
    shadow = keyed(query("SELECT tenant_id,usage_date,observed_requests,observed_bytes,unknown_length_requests FROM media_delivery_quota_shadow WHERE " + where),
                   "tenant_id", "usage_date", ("observed_requests","observed_bytes","unknown_length_requests"))
    daily = keyed(query("SELECT tenant_id,usage_date,delivery_requests,delivered_bytes FROM media_usage_daily WHERE " + where),
                  "tenant_id", "usage_date", ("delivery_requests","delivered_bytes"))
    sql = ("SELECT index1 AS tenantId, toDate(timestamp) AS day, "
           "SUM(double1 * _sample_interval) AS requests, SUM(double2 * _sample_interval) AS bytes, "
           "MAX(_sample_interval) AS max_sample_interval FROM mkety_media_usage "
           f"WHERE timestamp >= toDateTime('{FROM} 00:00:00') AND timestamp < toDateTime('{UNTIL} 00:00:00') "
           f"AND index1 IN ({ids}) GROUP BY tenantId, day ORDER BY day ASC")
    analytics = keyed(api("/analytics_engine/sql", sql, sql=True),
                      "tenantId","day",("requests","bytes","max_sample_interval"))
    dates = days_between(FROM, UNTIL)
    expected = {(t,d) for t in tenants for d in dates}
    if any(set(data) - expected for data in (shadow, daily, analytics)):
        raise ValueError("out-of-window or out-of-cohort result")
    report = compare(tenants, dates, shadow, analytics, daily)
    print(json.dumps({"window_start": FROM, "window_end_exclusive": UNTIL,
                      "cohort_count": len(tenants), "complete_dates": len(dates),
                      "daily_aggregates": report, "automatic_activation": False}, indent=2))
    print("Review missing observations, caps, unknown lengths, sampling, usage differences, costs and controlled delivery tests before any exact-mode decision.")


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        # Never print error messages, URLs, database/tenant identifiers or response bodies.
        print("Shadow audit failed: " + type(error).__name__, file=sys.stderr)
        sys.exit(1)
