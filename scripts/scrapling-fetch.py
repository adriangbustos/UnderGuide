import json
import sys

from scrapling.fetchers import Fetcher

try:
    response = Fetcher.get(
        sys.argv[1],
        timeout=20,
        retries=0,
        follow_redirects="safe",
        stealthy_headers=False,
        impersonate=None,
    )
    html = response.body[:400_000].decode(response.encoding or "utf-8", errors="replace")
    print(json.dumps({"url": response.url, "status": response.status, "html": html}))
except Exception as error:
    print(json.dumps({"error": f"{type(error).__name__}: {error}"}))
    sys.exit(1)
