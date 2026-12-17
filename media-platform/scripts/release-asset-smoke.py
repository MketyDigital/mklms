"""Bounded public HEAD checks; never print object URLs or download bodies."""
import json
import re
import subprocess
import sys
import urllib.parse


def head(url):
    # The existing public edge rejects Python urllib's default client.
    # Use the real curl client, as in the portal/negative-asset checks.
    # No redirects, custom credentials, security exceptions or body downloads.
    try:
        result = subprocess.run(
            ["curl", "--disable", "--head", "--silent", "--show-error",
             "--max-time", "15", "--output", "/dev/null",
             "--write-out", "%{http_code}\\t%header{content-length}", "--", url],
            capture_output=True, text=True, timeout=20, check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        raise SystemExit("Existing public asset HEAD client failed (identifiers omitted)") from None
    if result.returncode:
        raise SystemExit(f"Existing public asset HEAD transport failed: curl exit={result.returncode} (identifiers omitted)")
    match = re.fullmatch(r"([0-9]{3})\t([0-9]*)", result.stdout.strip("\r\n"))
    if not match:
        raise SystemExit("Existing public asset HEAD invalid response metadata (identifiers omitted)")
    return int(match[1]), int(match[2]) if match[2] else -1


def verify(objects):
    if len(objects) > 3:
        raise SystemExit("Asset smoke sample exceeds maximum")
    results = []
    for i, row in enumerate(objects, 1):
        components = [row["tenant_slug"], row["bucket_slug"], row["object_key"]]
        url = "https://assets.mkety.app/" + "/".join(urllib.parse.quote(str(part), safe="") for part in components)
        status, size = head(url)
        expected = int(row["size_bytes"])
        if status != 200 or size != expected:
            raise SystemExit(f"Existing asset HEAD mismatch: sample={i} status={status} length={size} expected={expected} (identifiers omitted)")
        results.append({"status": status, "size": size})
    return results


def main(source, baseline_path, phase):
    if phase not in ("before", "after"):
        raise SystemExit("Invalid phase")
    with open(source, encoding="utf-8") as file:
        objects = json.load(file)
    results = verify(objects)
    if phase == "before":
        with open(baseline_path, "w", encoding="utf-8") as file:
            json.dump(results, file)
    else:
        with open(baseline_path, encoding="utf-8") as file:
            if results != json.load(file):
                raise SystemExit("Post-release asset response changed")
    print(f"{phase}: verified {len(results)} existing public asset HEAD responses")


if __name__ == "__main__":
    main(*sys.argv[1:])
