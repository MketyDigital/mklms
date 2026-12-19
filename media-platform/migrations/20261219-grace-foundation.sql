-- Proposed additive foundation. Not in the production release migration list.
-- An episode is issued by trusted control-plane code, never a public request.
-- UTC seconds, immutable start/deadline/budget. Counters are monotonic.
CREATE TABLE IF NOT EXISTS media_delivery_grace_episodes (
  tenant_id TEXT NOT NULL REFERENCES media_tenants(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('renewal','quota')),
  cycle TEXT NOT NULL,
  anchor_at INTEGER NOT NULL CHECK(typeof(anchor_at)='integer' AND anchor_at>=0),
  deadline_at INTEGER NOT NULL CHECK(typeof(deadline_at)='integer' AND deadline_at>anchor_at),
  policy_version TEXT NOT NULL CHECK(length(policy_version)>0),
  limit_bytes INTEGER NOT NULL CHECK(typeof(limit_bytes)='integer' AND limit_bytes BETWEEN 1 AND 10737418240),
  limit_requests INTEGER NOT NULL CHECK(typeof(limit_requests)='integer' AND limit_requests BETWEEN 1 AND 100000),
  used_bytes INTEGER NOT NULL DEFAULT 0 CHECK(typeof(used_bytes)='integer' AND used_bytes BETWEEN 0 AND limit_bytes),
  used_requests INTEGER NOT NULL DEFAULT 0 CHECK(typeof(used_requests)='integer' AND used_requests BETWEEN 0 AND limit_requests),
  PRIMARY KEY(tenant_id,kind,cycle),
  CHECK((kind='renewal' AND cycle IS strftime('%Y-%m-%dT%H:%M:%SZ',anchor_at,'unixepoch') AND deadline_at-anchor_at<=604800)
     OR (kind='quota' AND cycle IS date(anchor_at,'unixepoch','start of month') AND deadline_at-anchor_at<=259200))
);

CREATE TRIGGER IF NOT EXISTS media_delivery_grace_immutable
BEFORE UPDATE ON media_delivery_grace_episodes
WHEN NEW.tenant_id<>OLD.tenant_id OR NEW.kind<>OLD.kind OR NEW.cycle<>OLD.cycle
  OR NEW.anchor_at<>OLD.anchor_at OR NEW.deadline_at<>OLD.deadline_at
  OR NEW.policy_version<>OLD.policy_version OR NEW.limit_bytes<>OLD.limit_bytes
  OR NEW.limit_requests<>OLD.limit_requests OR NEW.used_bytes<OLD.used_bytes
  OR NEW.used_requests<OLD.used_requests
BEGIN
  SELECT RAISE(ABORT,'immutable grace episode');
END;

-- Even an accidental INSERT OR REPLACE must not restart a consumed episode.
CREATE TRIGGER IF NOT EXISTS media_delivery_grace_no_replace
BEFORE INSERT ON media_delivery_grace_episodes
WHEN EXISTS (SELECT 1 FROM media_delivery_grace_episodes
  WHERE tenant_id=NEW.tenant_id AND kind=NEW.kind AND cycle=NEW.cycle)
BEGIN
  SELECT RAISE(IGNORE);
END;
