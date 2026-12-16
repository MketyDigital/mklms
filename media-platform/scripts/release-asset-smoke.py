"""Read-only, bounded HEAD smoke checks; never log object keys or download bodies."""
import json
import sys
import urllib.parse
import urllib.request

source, baseline_path, phase = sys.argv[1:]
with open(source, encoding="utf-8") as file:
    objects = json.load(file)
if len(objects) > 3:
    raise SystemExit("Asset smoke sample exceeds maximum")
results = []
for row in objects:
    components = [row["tenant_slug"], row["bucket_slug"], row["object_key"]]
    url = "https://assets.mkety.app/" + "/".join(urllib.parse.quote(str(part), safe="") for part in components)
    try:
        request = urllib.request.Request(url, method="HEAD")
        with urllib.request.urlopen(request, timeout=15) as response:
            status = response.status
            size = int(response.headers.get("Content-Length", "-1"))
    except Exception:
        raise SystemExit("Existing public asset HEAD failed (identifiers omitted)") from None
    if status != 200 or size != int(row["size_bytes"]):
        raise SystemExit("Existing asset HEAD status/size mismatch (identifiers omitted)")
    results.append({"status": status, "size": size})
if phase == "before":
    with open(baseline_path, "w", encoding="utf-8") as file:
        json.dump(results, file)
elif phase == "after":
    with open(baseline_path, encoding="utf-8") as file:
        if results != json.load(file):
            raise SystemExit("Post-release asset response changed")
else:
    raise SystemExit("Invalid phase")
print(f"{phase}: verified {len(results)} existing public asset HEAD responses")
