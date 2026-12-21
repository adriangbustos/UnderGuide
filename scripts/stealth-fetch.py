#!/usr/bin/env python3
"""Stealth fetch worker for UnderGuide live-status checks.

Protocol: one JSON object per line on stdin/stdout.
  {"id": "...", "op": "http"|"workday_api"|"page"|"status", "url": "...", ...}
Response:
  {"id": "...", "ok": true, "status": 200, "url": "...", "contentType": "...", "body": "...", "via": "proxy"}
  {"id": "...", "ok": false, "error": "..."}

HTTP requests use curl_cffi Chrome TLS impersonation with rotating proxies.
JavaScript/challenge pages fall back to patchright (stealth Playwright) + Chrome.
Optional 2Captcha solving is used only when TWOCAPTCHA_API_KEY is set.
"""
import json
import os
import random
import sys
import threading
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TEMP = ROOT / ".agents" / "temp"
DEFAULT_PROXY_FILE = TEMP / "proxies.txt"
PROXY_TEST_URL = os.environ.get(
    "STEALTH_PROXY_TEST_URL",
    "https://tepa.wd108.myworkdayjobs.com/wday/cxs/tepa/tepa/job/"
    "Denver-CO/Environmental-Data-Analyst-Intern---Summer-2027_R-00274",
)
PROXY_TTL_SECONDS = max(60, int(float(os.environ.get("STEALTH_PROXY_TTL_MINUTES", "20")) * 60))
MAX_PROXY_ATTEMPTS = max(1, int(os.environ.get("STEALTH_PROXY_ATTEMPTS", "6")))
BROWSER_TIMEOUT_MS = max(5000, int(float(os.environ.get("STEALTH_BROWSER_TIMEOUT_SECONDS", "30")) * 1000))
DEFAULT_HEADERS = {
    "accept": "application/json, text/html;q=0.9, */*;q=0.8",
    "accept-language": "en-US,en;q=0.9",
    "cache-control": "no-cache",
    "pragma": "no-cache",
    "sec-ch-ua": '"Chromium";v="142", "Google Chrome";v="142", "Not-A.Brand";v="99"',
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"Windows"',
    "sec-fetch-dest": "empty",
    "sec-fetch-mode": "cors",
    "sec-fetch-site": "same-origin",
    "upgrade-insecure-requests": "1",
}
OUT_LOCK = threading.Lock()

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stdin, "reconfigure"):
    sys.stdin.reconfigure(encoding="utf-8")


def log(message):
    print(f"[stealth] {message}", file=sys.stderr, flush=True)


def normalize_proxy(value):
    value = str(value).strip()
    if not value:
        return None
    if "://" not in value:
        value = f"http://{value}"
    parsed = urllib.parse.urlparse(value)
    if not parsed.hostname or not parsed.port:
        return None
    return value


def load_configured_proxies():
    proxies = []
    raw_env = os.environ.get("LIVE_STATUS_PROXIES", "")
    if raw_env.strip():
        proxies.extend(chunk for chunk in raw_env.split(",") if chunk.strip())
    proxy_file = Path(os.environ.get("LIVE_STATUS_PROXY_FILE", str(DEFAULT_PROXY_FILE)))
    if proxy_file.exists():
        try:
            proxies.extend(
                line.split("#", 1)[0]
                for line in proxy_file.read_text(encoding="utf-8").splitlines()
            )
        except OSError as error:
            log(f"could not read proxy file {proxy_file}: {error}")
    normalized = []
    for item in proxies:
        proxy = normalize_proxy(item)
        if proxy and proxy not in normalized:
            normalized.append(proxy)
    return normalized


class ProxyPool:
    def __init__(self):
        self.lock = threading.Lock()
        self.refresh_lock = threading.Lock()
        self.proxies = []
        self.health = {}
        self.cursor = 0
        self.last_refresh = 0.0
        self.last_refresh_found = 0
        self.include_direct = True

    def refresh(self, force=False):
        with self.refresh_lock:
            now = time.time()
            if not force and self.last_refresh and now - self.last_refresh < 120:
                return
            configured = load_configured_proxies()
            currently_healthy = [
                p
                for p in self.proxies
                if self.health.get(p, {}).get("fails", 0) == 0
                and now - self.health.get(p, {}).get("last_ok", 0) < 600
            ]
            working = list(dict.fromkeys(configured + currently_healthy))
            with self.lock:
                self.proxies = working
                self.cursor = 0
                self.last_refresh = time.time()
                self.last_refresh_found = len(working)
                self.health = {p: self.health.get(p, {"fails": 0, "cooldown_until": 0, "last_ok": 0}) for p in working}
            log(f"proxy pool ready: {len(working)} configured proxies")

    def acquire(self, timeout=20):
        return self.pick()

    def ensure(self):
        with self.lock:
            ready = bool(self.proxies)
        if not ready:
            self.refresh(force=False)

    def maybe_refresh(self):
        return

    def pick(self):
        now = time.time()
        with self.lock:
            if not self.proxies:
                return None
            total = len(self.proxies)
            for offset in range(total):
                idx = (self.cursor + offset) % total
                proxy = self.proxies[idx]
                health = self.health.setdefault(proxy, {"fails": 0, "cooldown_until": 0})
                if health["cooldown_until"] <= now:
                    self.cursor = (idx + 1) % total
                    return proxy
            # Everything is cooling down: pick the least-recently failed one.
            proxy = min(self.proxies, key=lambda p: self.health.get(p, {}).get("cooldown_until", 0))
            if self.health.get(proxy, {}).get("cooldown_until", 0) <= now + 5:
                return proxy
            return None

    def mark_failed(self, proxy, permanent=False):
        if not proxy:
            return
        with self.lock:
            health = self.health.setdefault(proxy, {"fails": 0, "cooldown_until": 0})
            health["fails"] += 1
            cooldown = 300 if permanent or health["fails"] >= 4 else 15 * (2 ** (health["fails"] - 1))
            health["cooldown_until"] = time.time() + cooldown

    def mark_ok(self, proxy):
        if not proxy:
            return
        with self.lock:
            self.health[proxy] = {"fails": 0, "cooldown_until": 0, "last_ok": time.time()}

    def size(self):
        with self.lock:
            return len(self.proxies)

    def status(self):
        now = time.time()
        with self.lock:
            available = sum(1 for p in self.proxies if self.health.get(p, {}).get("cooldown_until", 0) <= now)
            return {
                "proxies": len(self.proxies),
                "available": available,
                "free_proxies_enabled": False,
            }


POOL = ProxyPool()


def using_proxy(proxy):
    return {"http": proxy, "https": proxy}


def http_fetch(url, headers=None, method="GET", data=None, op="http"):
    from curl_cffi import requests as creq

    merged_headers = dict(DEFAULT_HEADERS)
    merged_headers.update(headers or {})
    is_workday = "myworkdayjobs.com" in urllib.parse.urlparse(url).hostname.lower()
    if is_workday:
        POOL.ensure()
    last = {"ok": False, "status": None, "error": "no attempt made", "url": url}

    def parse_body(response):
        body = response.text
        content_type = response.headers.get("content-type", "")
        status = response.status_code
        challenged = (
            status in (401, 403, 429, 451, 503)
            or (
                "html" in content_type.lower()
                and ("challenge" in body[:2000].lower() or "captcha" in body[:2000].lower())
            )
        )
        if op == "workday_api" and status == 200:
            try:
                json.loads(body)
            except json.JSONDecodeError:
                challenged = True
        return {
            "ok": True,
            "status": status,
            "url": response.url,
            "contentType": content_type,
            "body": body[:400_000],
            "challenged": challenged,
        }

    # Most tenants answer direct; spend proxies only on blocked tenants.
    direct_result = None
    if is_workday:
        try:
            direct = parse_body(
                creq.request(
                    method,
                    url,
                    headers=merged_headers,
                    data=data,
                    impersonate="chrome",
                    timeout=6,
                    allow_redirects=True,
                )
            )
            challenged = direct.pop("challenged")
            direct["via"] = "direct"
            if not challenged or direct["status"] in (404, 410):
                return direct
            direct_result = direct
            last = direct
        except Exception as error:  # noqa: BLE001
            last = {"ok": False, "error": f"direct failed: {type(error).__name__}: {error}", "url": url}

    attempts = MAX_PROXY_ATTEMPTS if is_workday else min(3, MAX_PROXY_ATTEMPTS)
    for _ in range(attempts):
        proxy = POOL.acquire() if is_workday else None
        if is_workday and proxy is None:
            break
        try:
            result = parse_body(
                creq.request(
                    method,
                    url,
                    headers=merged_headers,
                    data=data,
                    proxies=using_proxy(proxy) if proxy else None,
                    impersonate="chrome",
                    timeout=4,
                    allow_redirects=True,
                )
            )
            challenged = result.pop("challenged")
            result["via"] = "proxy" if proxy else "direct"
            if proxy:
                if challenged or result["status"] >= 500:
                    POOL.mark_failed(proxy)
                else:
                    POOL.mark_ok(proxy)
            if op == "workday_api" and result["status"] == 200 and challenged:
                if proxy:
                    POOL.mark_failed(proxy, permanent=True)
            if not challenged or result["status"] in (404, 410):
                return result
            last = result
        except Exception as error:  # noqa: BLE001
            if proxy:
                POOL.mark_failed(proxy)
            last = {"ok": False, "error": f"{type(error).__name__}: {error}", "url": url}
    if direct_result and not last.get("ok"):
        return direct_result
    return last


# --- Stealth browser (patchright + installed Chrome) ---

_browser_holder = {}


def parse_proxy_for_browser(proxy):
    if not proxy:
        return None
    parsed = urllib.parse.urlparse(proxy)
    if not parsed.hostname or not parsed.port:
        return None
    config = {"server": f"{parsed.scheme or 'http'}://{parsed.hostname}:{parsed.port}"}
    if parsed.username:
        config["username"] = urllib.parse.unquote(parsed.username)
    if parsed.password:
        config["password"] = urllib.parse.unquote(parsed.password)
    return config


def ensure_browser():
    if _browser_holder.get("browser"):
        return _browser_holder["browser"]
    from patchright.sync_api import sync_playwright

    playwright = sync_playwright().start()
    channel = os.environ.get("STEALTH_BROWSER_CHANNEL", "chrome")
    browser = playwright.chromium.launch(
        channel=channel,
        headless=os.environ.get("STEALTH_BROWSER_HEADLESS", "1") != "0",
        args=[
            "--disable-blink-features=AutomationControlled",
            "--disable-features=IsolateOrigins,site-per-process",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-popup-blocking",
            "--disable-notifications",
        ],
    )
    default_context = browser.new_context()
    default_page = default_context.new_page()
    user_agent = default_page.evaluate("navigator.userAgent").replace("HeadlessChrome", "Chrome")
    default_context.close()
    _browser_holder.update({"playwright": playwright, "browser": browser, "user_agent": user_agent})
    return browser


def two_captcha_call(path, params):
    encoded = urllib.parse.urlencode(params).encode("utf-8")
    request = urllib.request.Request(f"https://2captcha.com/{path}", data=encoded)
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.loads(response.read().decode("utf-8"))


def solve_captcha(page):
    key = os.environ.get("TWOCAPTCHA_API_KEY") or os.environ.get("CAPTCHA_API_KEY")
    if not key:
        return False
    try:
        detected = page.evaluate(
            """() => {
              const sitekey = (selector) => document.querySelector(selector)?.getAttribute('data-sitekey') || null;
              let recaptcha = sitekey('.g-recaptcha');
              let hcaptcha = sitekey('.h-captcha');
              let turnstile = sitekey('.cf-turnstile');
              for (const frame of document.querySelectorAll('iframe')) {
                try {
                  const url = new URL(frame.src);
                  if (!recaptcha && url.hostname.includes('recaptcha')) recaptcha = url.searchParams.get('k');
                  if (!hcaptcha && url.hostname.includes('hcaptcha')) hcaptcha = url.searchParams.get('sitekey');
                  if (!turnstile && url.hostname.includes('challenges.cloudflare.com')) turnstile = url.searchParams.get('k');
                } catch {}
              }
              return { recaptcha, hcaptcha, turnstile };
            }"""
        )
        if not any(detected.values()):
            return False
        if detected.get("recaptcha"):
            method, sitekey_field, sitekey, kind = "userrecaptcha", "googlekey", detected["recaptcha"], "recaptcha"
        elif detected.get("hcaptcha"):
            method, sitekey_field, sitekey, kind = "hcaptcha", "sitekey", detected["hcaptcha"], "hcaptcha"
        else:
            method, sitekey_field, sitekey, kind = "turnstile", "sitekey", detected["turnstile"], "turnstile"
        log(f"captcha detected ({kind}); requesting 2Captcha solution")
        created = two_captcha_call(
            "in.php",
            {
                "key": key,
                "method": method,
                sitekey_field: sitekey,
                "pageurl": page.url,
                "json": 1,
            },
        )
        if created.get("status") != 1:
            log(f"2Captcha create failed: {created.get('request')}")
            return False
        request_id = created.get("request")
        deadline = time.time() + 120
        token = None
        while time.time() < deadline:
            time.sleep(5)
            polled = two_captcha_call(
                "res.php?key=" + urllib.parse.quote(key)
                + "&action=get&id=" + urllib.parse.quote(str(request_id)) + "&json=1",
                {},
            )
            if polled.get("status") == 1:
                token = polled.get("request")
                break
        if not token:
            return False
        page.evaluate(
            """({ kind, token }) => {
              const setField = (name) => {
                for (const element of document.querySelectorAll(`textarea[name="${name}"], input[name="${name}"]`)) {
                  element.value = token;
                  element.dispatchEvent(new Event('input', { bubbles: true }));
                  element.dispatchEvent(new Event('change', { bubbles: true }));
                }
              };
              if (kind === 'recaptcha') {
                const textarea = document.getElementById('g-recaptcha-response');
                if (textarea) textarea.value = token;
                setField('g-recaptcha-response');
                const callback = document.querySelector('.g-recaptcha')?.getAttribute('data-callback');
                if (callback && typeof window[callback] === 'function') window[callback](token);
              } else if (kind === 'hcaptcha') {
                setField('h-captcha-response');
                setField('g-recaptcha-response');
                const callback = document.querySelector('.h-captcha')?.getAttribute('data-callback');
                if (callback && typeof window[callback] === 'function') window[callback](token);
              } else {
                setField('cf-turnstile-response');
                const callback = document.querySelector('.cf-turnstile')?.getAttribute('data-callback')
                  || document.querySelector('.cf-turnstile')?.getAttribute('data-success-callback');
                if (callback && typeof window[callback] === 'function') window[callback](token);
              }
            }""",
            {"kind": kind, "token": token},
        )
        page.wait_for_timeout(1500)
        return True
    except Exception as error:  # noqa: BLE001
        log(f"captcha solving failed: {type(error).__name__}: {error}")
        return False


def browser_fetch_once(url, proxy=None, wait_ms=2500):
    browser = ensure_browser()
    proxy_config = parse_proxy_for_browser(proxy)
    context_args = {
        "viewport": {"width": 1366, "height": 768},
        "locale": "en-US",
        "timezone_id": "America/New_York",
        "user_agent": _browser_holder["user_agent"],
        "extra_http_headers": {
            "accept-language": "en-US,en;q=0.9",
            "sec-ch-ua-platform": '"Windows"',
        },
    }
    if proxy_config:
        context_args["proxy"] = proxy_config
    context = browser.new_context(**context_args)
    try:
        page = context.new_page()
        page.add_init_script(
            """Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
               Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
               Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });"""
        )
        response = page.goto(url, wait_until="domcontentloaded", timeout=BROWSER_TIMEOUT_MS)
        page.wait_for_timeout(wait_ms)
        try:
            page.wait_for_load_state("networkidle", timeout=5000)
        except Exception:  # noqa: BLE001
            pass
        body = page.content()
        challenged = ("Just a moment" in page.title()) or ("cf-chl" in body[:5000]) or ("captcha" in body[:5000].lower())
        if challenged:
            solved = solve_captcha(page)
            if solved:
                page.wait_for_timeout(2500)
                body = page.content()
        status = response.status if response else None
        return {
            "status": status,
            "url": page.url,
            "contentType": response.headers.get("content-type", "text/html") if response else "text/html",
            "body": body[:400_000],
        }
    finally:
        context.close()


def browser_op(url, wait_ms=2500, force_proxy=False, op="page"):
    is_workday = "myworkdayjobs.com" in urllib.parse.urlparse(url).hostname.lower()
    prefer_proxy = is_workday or force_proxy
    if prefer_proxy:
        POOL.ensure()
        POOL.maybe_refresh()
        order = [POOL.pick() for _ in range(3)]
        if not any(order):
            order = [None]
    else:
        order = [None]
    last = None
    index = 0
    added_proxy_fallback = False
    while index < len(order):
        proxy = order[index]
        index += 1
        try:
            result = browser_fetch_once(url, proxy, wait_ms)
            status = result.get("status")
            body = result.get("body", "")
            blocked = status in (401, 403, 429, 451, 503, None) or (
                "Just a moment" in body[:5000] or "cf-chl" in body[:5000]
            )
            if proxy:
                if blocked:
                    POOL.mark_failed(proxy)
                else:
                    POOL.mark_ok(proxy)
            result["via"] = "proxy" if proxy else "direct"
            if op == "workday_api":
                text = body
                try:
                    # When navigating directly to a JSON API URL Chrome wraps it in <pre>.
                    if "<pre" in text and "</pre>" in text:
                        start = text.index("<pre")
                        start = text.index(">", start) + 1
                        end = text.index("</pre>", start)
                        text = text[start:end]
                    json.loads(text)
                    return {"ok": True, **result, "body": text[:400_000]}
                except Exception:  # noqa: BLE001
                    last = {"ok": True, **result}
                    continue
            if not blocked:
                return {"ok": True, **result}
            last = {"ok": True, **result}
            if blocked and proxy is None and not added_proxy_fallback:
                added_proxy_fallback = True
                POOL.ensure()
                for _ in range(2):
                    fallback_proxy = POOL.pick()
                    if fallback_proxy:
                        order.append(fallback_proxy)
        except Exception as error:  # noqa: BLE001
            if proxy:
                POOL.mark_failed(proxy)
            last = {"ok": False, "error": f"{type(error).__name__}: {error}", "url": url}
    return last or {"ok": False, "error": "browser fetch failed", "url": url}


def handle_request(request):
    op = request.get("op", "http")
    if op == "status":
        return {"ok": True, **POOL.status()}
    url = request.get("url")
    if not url:
        return {"ok": False, "error": "url required"}
    if op == "workday_api":
        POOL.ensure()
        return http_fetch(
            url,
            headers=request.get("headers"),
            method=request.get("method", "GET"),
            data=request.get("data"),
            op="workday_api",
        )
    if op == "page":
        return browser_op(
            url,
            wait_ms=int(request.get("wait_ms", 2500)),
            force_proxy=bool(request.get("force_proxy")),
            op="page",
        )
    return http_fetch(
        url,
        headers=request.get("headers"),
        method=request.get("method", "GET"),
        data=request.get("data"),
        op="http",
    )


def emit(payload):
    with OUT_LOCK:
        sys.stdout.write(json.dumps(payload, ensure_ascii=True) + "\n")
        sys.stdout.flush()


def process_line(line):
    try:
        request = json.loads(line)
    except json.JSONDecodeError as error:
        emit({"id": None, "ok": False, "error": f"invalid JSON request: {error}"})
        return
    request_id = request.get("id")
    try:
        result = handle_request(request)
    except Exception as error:  # noqa: BLE001
        result = {"ok": False, "error": f"{type(error).__name__}: {error}"}
    result["id"] = request_id
    emit(result)


def run():
    http_executor = ThreadPoolExecutor(max_workers=8)
    browser_executor = ThreadPoolExecutor(max_workers=1)

    def dispatch(line):
        try:
            request = json.loads(line)
            op = request.get("op", "http")
        except json.JSONDecodeError as error:
            emit({"id": None, "ok": False, "error": f"invalid JSON request: {error}"})
            return
        executor = browser_executor if op == "page" else http_executor
        future = executor.submit(process_line, line)
        future.add_done_callback(lambda f: f.exception() if not f.cancelled() else None)

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        dispatch(line)
    http_executor.shutdown(wait=True)
    browser_executor.shutdown(wait=True)


if __name__ == "__main__":
    run()
