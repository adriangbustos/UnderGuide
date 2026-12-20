import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import { promisify } from "node:util";
import { classifyRetrievedPage as classifyPage } from "./live-status-evidence.mjs";
import { selectBatch } from "./live-status-queue.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const DATA = path.join(ROOT, "data");
const ALL = process.argv.includes("--all");
const limitArg = process.argv.findIndex((arg) => arg === "--limit");
const REQUESTED_LIMIT = ALL
  ? Number.POSITIVE_INFINITY
  : limitArg >= 0
    ? Math.max(1, Number.parseInt(process.argv[limitArg + 1] ?? "500", 10) || 500)
    : 500;
const CONCURRENCY = 4;
const TIMEOUT_MS = 25_000;
const USER_AGENT = "Mozilla/5.0 (compatible; UnderGuideStatusChecker/0.1)";
const hostNextRequest = new Map();
const hostQueues = new Map();
const execFileAsync = promisify(execFile);

const now = () => new Date().toISOString();
const sleep = (ms) => delay(ms);

async function withHostLimit(host, action) {
  const previous = hostQueues.get(host) ?? Promise.resolve();
  let unlock;
  const current = new Promise((resolve) => { unlock = resolve; });
  hostQueues.set(host, previous.then(() => current));
  await previous;
  try {
    const scheduled = hostNextRequest.get(host) ?? 0;
    if (scheduled > Date.now()) await sleep(scheduled - Date.now());
    const interval = host.endsWith("myworkdayjobs.com") ? 2500 + Math.random() * 500 : 500;
    hostNextRequest.set(host, Date.now() + interval);
    return await action();
  } finally {
    unlock();
  }
}

function readJson(name) {
  return JSON.parse(readFileSync(path.join(DATA, name), "utf8"));
}

function writeJson(name, value) {
  writeFileSync(path.join(DATA, name), `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function fingerprint(record) {
  return createHash("sha1")
    .update([record.source, record.name, record.location, record.dates_approx, record.description].join("|"))
    .digest("hex");
}

function sourceStatusKind(status) {
  if (/closed/i.test(status)) return "closed";
  if (/open|rolling|until|waitlist/i.test(status)) return "open";
  return "unknown";
}

function buildUrlMap() {
  const opportunities = readJson("opportunities.json");
  const recovery = readJson("url_recovery_overlay.json");
  const safeByIndex = new Map();

  for (const item of recovery.safe) {
    if (!Number.isInteger(item.opportunity_index) || item.opportunity_index < 0 || item.opportunity_index >= opportunities.length) {
      throw new Error(`Recovery overlay has an invalid opportunity_index: ${item.opportunity_index}`);
    }
    if (safeByIndex.has(item.opportunity_index)) {
      throw new Error(`Recovery overlay maps opportunity_index twice: ${item.opportunity_index}`);
    }
    const target = opportunities[item.opportunity_index];
    if (target.name !== item.name || target.source !== item.source) {
      throw new Error(`Recovery overlay mismatch at opportunity_index ${item.opportunity_index}`);
    }
    if (!/^https?:\/\//i.test(item.url ?? "")) {
      throw new Error(`Recovery overlay URL is invalid at opportunity_index ${item.opportunity_index}`);
    }
    safeByIndex.set(item.opportunity_index, item);
  }

  const entries = [];
  let sourceUrls = 0;
  let recoveredUrls = 0;
  for (let index = 0; index < opportunities.length; index += 1) {
    const record = opportunities[index];
    const recovered = safeByIndex.get(index);
    const provided = /^https?:\/\//i.test(record.source_url ?? "");
    if (!provided && !recovered) continue;
    if (provided) sourceUrls += 1;
    else recoveredUrls += 1;
    entries.push({
      opportunity_index: index,
      fingerprint: fingerprint(record),
      name: record.name,
      source: record.source,
      location: record.location,
      status: record.status,
      statusKind: sourceStatusKind(record.status),
      url: provided ? record.source_url : recovered.url,
      url_origin: provided ? "source" : "recovered",
      listings_id: recovered?.listings_id ?? null,
      match: provided ? "source_url" : recovered.match,
    });
  }

  const output = {
    generated_at: now(),
    total_opportunities: opportunities.length,
    with_url: entries.length,
    without_url: opportunities.length - entries.length,
    by_origin: { source: sourceUrls, recovered: recoveredUrls },
    entries,
  };
  writeJson("url_map.json", output);
  console.log(
    `URL map: ${output.with_url}/${output.total_opportunities} opportunities have a URL (${sourceUrls} source, ${recoveredUrls} recovered); ${output.without_url} remain without one.`,
  );
  return entries;
}

function platformFor(url) {
  let host;
  try {
    host = new URL(url).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return "generic";
  }
  if (host === "job-boards.greenhouse.io" || host === "boards.greenhouse.io") return "greenhouse";
  if (host === "jobs.lever.co") return "lever";
  if (host === "jobs.ashbyhq.com") return "ashby";
  if (host === "apply.workable.com") return "workable";
  if (host === "jobs.smartrecruiters.com" || host === "careers.smartrecruiters.com") return "smartrecruiters";
  if (host.endsWith("myworkdayjobs.com")) return "workday";
  if (host === "amazon.jobs") return "amazon";
  if (host.endsWith("careers.microsoft.com")) return "microsoft";
  if (host.endsWith("icims.com")) return "icims";
  if (host.endsWith("taleo.net")) return "taleo";
  if (host.endsWith("successfactors.com") || host.endsWith("sapsf.com")) return "successfactors";
  return "generic";
}

async function request(url, options = {}) {
  const headers = { "user-agent": USER_AGENT, accept: options.accept ?? "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8" };
  const host = new URL(url).hostname.toLowerCase();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await withHostLimit(host, () =>
        fetch(url, {
          redirect: options.redirect ?? "manual",
          headers,
          signal: AbortSignal.timeout(TIMEOUT_MS),
        }),
      );
      const challenged = response.headers.get("cf-mitigated") === "challenge";
      const retryable = response.status === 429 || response.status >= 500;
      if (retryable && !challenged && attempt < 2) {
        const retryAfterHeader = response.headers.get("retry-after");
        const retryAfterSeconds = Number(retryAfterHeader);
        const retryAfterDate = Date.parse(retryAfterHeader ?? "");
        const retryAfter = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
          ? retryAfterSeconds * 1000
          : Number.isFinite(retryAfterDate)
            ? Math.max(0, retryAfterDate - Date.now())
            : 0;
        const backoff = retryAfter
          ? Math.min(retryAfter, 60_000)
          : 1000 * (attempt + 1) + Math.random() * 500;
        await response.body?.cancel();
        await sleep(backoff);
        continue;
      }
      return response;
    } catch (error) {
      if (attempt < 2) {
        await sleep(1000 * (attempt + 1));
        continue;
      }
      throw error;
    }
  }
  throw new Error("request failed after retries");
}

async function resolveUrl(url) {
  let current = url;
  const chain = [];
  for (let hop = 0; hop < 8; hop += 1) {
    const response = await request(current);
    const location = response.headers.get("location");
    chain.push({ url: current, status: response.status, location: location ?? null });
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel();
      current = new URL(location, current).href;
      continue;
    }
    return { finalUrl: current, response, chain };
  }
  return { finalUrl: current, response: null, chain, error: "more than 8 redirects" };
}

async function fetchJson(url) {
  const response = await request(url, { redirect: "follow", accept: "application/json" });
  let data = null;
  if (response.ok) {
    try {
      data = await response.json();
    } catch {
      // response.json() has already consumed or locked the body on parse failure.
    }
  } else {
    await response.body?.cancel();
  }
  return { status: response.status, ok: response.ok, data, finalUrl: response.url, contentType: response.headers.get("content-type") };
}

function result(entry, finalUrl, platform, classification, confidence, evidence, extra = {}) {
  return {
    opportunity_index: entry.opportunity_index,
    fingerprint: entry.fingerprint,
    name: entry.name,
    source: entry.source,
    source_status: entry.status,
    url: entry.url,
    url_origin: entry.url_origin,
    final_url: finalUrl,
    platform,
    classification,
    confidence,
    evidence,
    checked_at: now(),
    error: null,
    ...extra,
  };
}

async function adapterCheck(entry, finalUrl, platform) {
  const url = new URL(finalUrl);
  const pathName = url.pathname.replace(/\/+$/, "");

  if (platform === "workday") {
    const hostMatch = url.hostname.match(/^([^.]+)\.wd\d+\.myworkdayjobs\.com$/i);
    const segments = url.pathname.split("/").filter(Boolean);
    const jobSegment = segments.findIndex((segment) => segment.toLowerCase() === "job");
    if (!hostMatch || jobSegment < 1) return null;

    const tenant = hostMatch[1];
    const site = segments[jobSegment - 1];
    const externalPath = `/${segments.slice(jobSegment).join("/")}`;
    const api = `${url.origin}/wday/cxs/${encodeURIComponent(tenant)}/${encodeURIComponent(site)}${externalPath}`;
    const { status, ok, data, finalUrl: apiFinalUrl, contentType } = await fetchJson(api);
    const info = data?.jobPostingInfo;
    const postingId = info?.jobReqId;
    const expectedId = segments.at(-1)?.split("_").at(-1);
    const normalizeId = (value) => String(value ?? "").replace(/[^a-z0-9]/gi, "").toLowerCase();
    if (!ok || !info || !postingId || !expectedId || normalizeId(postingId) !== normalizeId(expectedId)) {
      const challenged = status === 429;
      return result(
        entry,
        finalUrl,
        platform,
        "unknown",
        "low",
        challenged
          ? "Workday detail API returned HTTP 429; access challenge or rate limit, not a closure signal."
          : apiFinalUrl && new URL(apiFinalUrl).hostname !== url.hostname
            ? `Workday detail API redirected to ${new URL(apiFinalUrl).hostname}; likely maintenance or an interstitial, not a closure signal.`
            : `Workday detail API returned HTTP ${status} (${contentType ?? "unknown content type"}); posting identity or application state could not be confirmed.`,
        { adapter: "workday", api_url: api, api_final_url: apiFinalUrl, http_status: status },
      );
    }
    if (info.canApply === true) {
      return result(entry, finalUrl, platform, "open", "high", `Workday detail API confirms posting ${postingId} and canApply=true.`, {
        adapter: "workday",
        api_url: api,
        http_status: status,
      });
    }
    if (info.canApply === false) {
      return result(entry, finalUrl, platform, "closed", "high", `Workday detail API confirms posting ${postingId} and canApply=false.`, {
        adapter: "workday",
        api_url: api,
        http_status: status,
      });
    }
    return result(entry, finalUrl, platform, "unknown", "low", `Workday detail API confirms posting ${postingId} but does not state canApply.`, {
      adapter: "workday",
      api_url: api,
      http_status: status,
    });
  }

  if (platform === "greenhouse") {
    const match = pathName.match(/^\/([^/]+)\/jobs\/(\d+)/);
    if (!match) return null;
    const [, board, jobId] = match;
    const api = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(board)}/jobs/${jobId}`;
    const { status, ok, data } = await fetchJson(api);
    if (ok && data?.id) {
      return result(entry, finalUrl, platform, "open", "high", `Greenhouse API returned active job ${data.id}.`, {
        adapter: "greenhouse",
        api_url: api,
        http_status: status,
      });
    }
    if (status === 404 || status === 410) {
      return result(entry, finalUrl, platform, "closed", "high", `Greenhouse API returned ${status} for job ${jobId}; posting not found.`, {
        adapter: "greenhouse",
        api_url: api,
        http_status: status,
      });
    }
    return result(entry, finalUrl, platform, "unknown", "low", `Greenhouse API returned ${status}; could not confirm posting state.`, {
      adapter: "greenhouse",
      api_url: api,
      http_status: status,
    });
  }

  if (platform === "lever") {
    const match = pathName.match(/^\/([^/]+)\/([^/]+)/);
    if (!match) return null;
    const [, company, postingId] = match;
    const api = `https://api.lever.co/v0/postings/${encodeURIComponent(company)}/${encodeURIComponent(postingId)}`;
    const { status, ok, data } = await fetchJson(api);
    if (ok && data) {
      return result(entry, finalUrl, platform, "open", "high", `Lever API returned posting ${postingId}.`, {
        adapter: "lever",
        api_url: api,
        http_status: status,
      });
    }
    if (status === 404 || status === 410) {
      return result(entry, finalUrl, platform, "closed", "high", `Lever API returned ${status} for posting ${postingId}; posting not found.`, {
        adapter: "lever",
        api_url: api,
        http_status: status,
      });
    }
    return result(entry, finalUrl, platform, "unknown", "low", `Lever API returned ${status}; could not confirm posting state.`, {
      adapter: "lever",
      api_url: api,
      http_status: status,
    });
  }

  if (platform === "ashby") {
    const match = pathName.match(/^\/([^/]+)\/([^/]+)/);
    if (!match) return null;
    const [, org, jobId] = match;
    const api = `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(org)}`;
    const { status, ok, data } = await fetchJson(api);
    if (ok && Array.isArray(data?.jobs)) {
      const job = data.jobs.find((candidate) => candidate.id === jobId);
      if (job && job.isListed !== false) {
        return result(entry, finalUrl, platform, "open", "high", `Ashby board API lists job ${jobId} (isListed=${job.isListed ?? "not stated"}).`, {
          adapter: "ashby",
          api_url: api,
          http_status: status,
        });
      }
      return result(entry, finalUrl, platform, "closed", "high", `Ashby board API does not list job ${jobId} as active.`, {
        adapter: "ashby",
        api_url: api,
        http_status: status,
      });
    }
    return result(entry, finalUrl, platform, "unknown", "low", `Ashby board API returned ${status}; could not confirm posting state.`, {
      adapter: "ashby",
      api_url: api,
      http_status: status,
    });
  }

  if (platform === "workable") {
    const match = pathName.match(/^\/([^/]+)\/j\/([^/]+)/);
    if (!match) return null;
    const [, account, shortcode] = match;
    const api = `https://apply.workable.com/api/v1/accounts/${encodeURIComponent(account)}/jobs/${encodeURIComponent(shortcode)}`;
    const { status, ok, data } = await fetchJson(api);
    if (ok && data?.shortcode) {
      if (data.state === "published") {
        return result(entry, finalUrl, platform, "open", "high", `Workable API returned job ${data.shortcode} with state=published.`, {
          adapter: "workable",
          api_url: api,
          http_status: status,
        });
      }
      if (data.state) {
        return result(entry, finalUrl, platform, "closed", "high", `Workable API returned job ${data.shortcode} with state=${data.state}.`, {
          adapter: "workable",
          api_url: api,
          http_status: status,
        });
      }
    }
    if (status === 404 || status === 410) {
      return result(entry, finalUrl, platform, "closed", "high", `Workable API returned ${status} for job ${shortcode}; posting not found.`, {
        adapter: "workable",
        api_url: api,
        http_status: status,
      });
    }
    return result(entry, finalUrl, platform, "unknown", "low", `Workable API returned ${status}; could not confirm posting state.`, {
      adapter: "workable",
      api_url: api,
      http_status: status,
    });
  }

  if (platform === "smartrecruiters") {
    const match = pathName.match(/^\/([^/]+)\/([^/]+)/);
    if (!match) return null;
    const [, company, postingId] = match;
    const api = `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(company)}/postings/${encodeURIComponent(postingId)}`;
    const { status, ok, data } = await fetchJson(api);
    if (ok && data) {
      if (data.active === true) {
        return result(entry, finalUrl, platform, "open", "high", `SmartRecruiters API returned posting ${postingId} with active=true.`, {
          adapter: "smartrecruiters",
          api_url: api,
          http_status: status,
        });
      }
      if (data.active === false) {
        return result(entry, finalUrl, platform, "closed", "high", `SmartRecruiters API returned posting ${postingId} with active=false.`, {
          adapter: "smartrecruiters",
          api_url: api,
          http_status: status,
        });
      }
      return result(entry, finalUrl, platform, "unknown", "low", `SmartRecruiters API returned posting ${postingId} without an active flag.`, {
        adapter: "smartrecruiters",
        api_url: api,
        http_status: status,
      });
    }
    if (status === 404 || status === 410) {
      return result(entry, finalUrl, platform, "closed", "high", `SmartRecruiters API returned ${status} for posting ${postingId}; posting not found.`, {
        adapter: "smartrecruiters",
        api_url: api,
        http_status: status,
      });
    }
    return result(entry, finalUrl, platform, "unknown", "low", `SmartRecruiters API returned ${status}; could not confirm posting state.`, {
      adapter: "smartrecruiters",
      api_url: api,
      http_status: status,
    });
  }

  return null;
}

const CLOSED_PHRASES = [
  "no longer accepting applications",
  "position has been filled",
  "this job is no longer available",
  "job posting is closed",
  "applications are closed",
  "this position has been closed",
  "job not found",
  "posting not found",
];

function visibleText(html) {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function classifyRetrievedPage(entry, finalUrl, platform, html, source, httpStatus) {
  const decision = classifyPage(html, entry.name, httpStatus);
  return result(entry, finalUrl, platform, decision.classification, decision.confidence, `${source}: ${decision.evidence}`, {
    adapter: source.toLowerCase(),
    http_status: httpStatus,
  });
}

async function obscuraCheck(entry, finalUrl, platform, httpStatus) {
  const command = process.env.OBSCURA_PATH ?? "obscura";
  try {
    const { stdout } = await withHostLimit(new URL(finalUrl).hostname.toLowerCase(), () =>
      execFileAsync(command, [
        "fetch", finalUrl, "--dump", "html", "--timeout", "20", "--wait-until", "domcontentloaded",
      ], { timeout: 30_000, maxBuffer: 2_000_000, windowsHide: true }),
    );
    return classifyRetrievedPage(entry, finalUrl, platform, stdout, "Obscura", httpStatus);
  } catch (error) {
    return result(entry, finalUrl, platform, "unknown", "low", `Obscura failed: ${error.message}`, {
      adapter: "obscura",
      http_status: httpStatus,
      error: error.code === "ENOENT" ? "obscura_unavailable" : "obscura_error",
    });
  }
}

async function scraplingCheck(entry, finalUrl, platform) {
  const command = process.env.SCRAPLING_PYTHON ?? "python";
  const helper = path.join(ROOT, "scripts", "scrapling-fetch.py");
  try {
    const { stdout } = await withHostLimit(new URL(finalUrl).hostname.toLowerCase(), () =>
      execFileAsync(command, [helper, finalUrl], {
        timeout: 30_000,
        maxBuffer: 2_000_000,
        windowsHide: true,
      }),
    );
    const fetched = JSON.parse(stdout);
    if (fetched.error) throw new Error(fetched.error);
    return classifyRetrievedPage(entry, fetched.url || finalUrl, platform, fetched.html, "Scrapling", fetched.status);
  } catch (error) {
    return result(entry, finalUrl, platform, "unknown", "low", `Scrapling failed: ${error.message}`, {
      adapter: "scrapling",
      error: error.code === "ENOENT" ? "scrapling_unavailable" : "scrapling_error",
    });
  }
}

async function genericCheck(entry, finalUrl, platform, resolved) {
  let response = resolved.response;
  if (!response) {
    return result(entry, finalUrl, platform, "unknown", "low", resolved.error ?? "No response from final URL.", {
      adapter: null,
      error: resolved.error ?? "no_response",
    });
  }
  const status = response.status;
  const contentType = response.headers.get("content-type") ?? "";
  let body = "";
  if (contentType.includes("text/") || contentType.includes("json")) {
    try {
      body = (await response.text()).slice(0, 400_000);
    } catch (error) {
      return result(entry, finalUrl, platform, "unknown", "low", `Could not read final page: ${error.message}`, {
        adapter: null,
        http_status: status,
      });
    }
  } else {
    await response.body?.cancel();
  }

  if (status === 401 || status === 403 || status === 429) {
    const challenged = response.headers.get("cf-mitigated") === "challenge";
    return result(entry, finalUrl, platform, "unknown", "low", challenged
      ? `Final URL returned HTTP ${status} with a Cloudflare challenge; no challenge bypass attempted.`
      : `Final URL returned HTTP ${status}; access blocked or rate limited.`, {
      adapter: null,
      http_status: status,
    });
  }

  const text = visibleText(body);
  const matched = CLOSED_PHRASES.find((phrase) => text.includes(phrase));
  if (matched) {
    return result(entry, finalUrl, platform, "closed", "medium", `Page text contains "${matched}".`, {
      adapter: null,
      http_status: status,
    });
  }

  if (status === 404 || status === 410) {
    return result(entry, finalUrl, platform, "unknown", "low", `Final URL returned HTTP ${status} without explicit closure text; not enough to call closed.`, {
      adapter: null,
      http_status: status,
    });
  }

  return result(entry, finalUrl, platform, "unknown", "low", `No reliable structured signal on final page (HTTP ${status}); not enough to call open or closed.`, {
    adapter: null,
    http_status: status,
    tryRendered: status === 200 && (text.length < 500 || /enable javascript|<noscript|__next|id=["']root["']/i.test(body)),
  });
}

async function checkEntry(entry) {
  let resolved;
  try {
    resolved = await resolveUrl(entry.url);
  } catch (error) {
    const failed = result(entry, entry.url, platformFor(entry.url), "unknown", "low", `Request failed: ${error.name}: ${error.message}`, {
      adapter: null,
      error: error.name === "TimeoutError" ? "timeout" : "network_error",
    });
    if (failed.error === "timeout" || failed.error === "network_error") {
      const scrapling = await scraplingCheck(entry, entry.url, failed.platform);
      if (!scrapling.error) return scrapling;
    }
    return failed;
  }

  const { finalUrl } = resolved;
  const platform = platformFor(finalUrl);
  try {
    const adapter = await adapterCheck(entry, finalUrl, platform);
    if (adapter) {
      resolved.response?.body?.cancel().catch(() => {});
      return adapter;
    }
  } catch (error) {
    resolved.response?.body?.cancel().catch(() => {});
    return result(entry, finalUrl, platform, "unknown", "low", `Adapter request failed: ${error.name}: ${error.message}`, {
      adapter: platform,
      error: error.name === "TimeoutError" ? "timeout" : "network_error",
    });
  }
  const generic = await genericCheck(entry, finalUrl, platform, resolved);
  if (generic.classification !== "unknown" || !generic.tryRendered) return generic;

  const rendered = await obscuraCheck(entry, finalUrl, platform, generic.http_status);
  if (!rendered.error) return rendered;
  if (/http (?:401|403|429)|challenge/i.test(rendered.evidence)) return rendered;
  const scrapling = await scraplingCheck(entry, finalUrl, platform);
  return scrapling.error ? (rendered.error === "obscura_unavailable" ? generic : rendered) : scrapling;
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const current = next;
      next += 1;
      if (current >= items.length) return;
      results[current] = await worker(items[current], current);
    }
  });
  await Promise.all(runners);
  return results;
}

function summarize(results) {
  const summary = { checked: results.length, open: 0, closed: 0, unknown: 0, errors: 0, by_platform: {}, by_origin: {}, by_adapter: {} };
  for (const item of results) {
    summary[item.classification] += 1;
    if (item.error) summary.errors += 1;
    const adapterKey = item.adapter ?? "http";
    summary.by_adapter[adapterKey] = (summary.by_adapter[adapterKey] ?? 0) + 1;
    const platformKey = platformFor(item.final_url) === "generic" ? new URL(item.final_url).hostname.replace(/^www\./i, "") : item.platform;
    summary.by_platform[platformKey] ??= { open: 0, closed: 0, unknown: 0 };
    summary.by_platform[platformKey][item.classification] += 1;
    summary.by_origin[item.url_origin] ??= { open: 0, closed: 0, unknown: 0 };
    summary.by_origin[item.url_origin][item.classification] += 1;
  }
  return summary;
}

function platformInventory(results) {
  const groups = new Map();
  for (const item of results) {
    let host;
    try {
      host = new URL(item.final_url).hostname.replace(/^www\./i, "").toLowerCase();
    } catch {
      host = "invalid";
    }
    const platform = item.platform === "generic" ? host : item.platform;
    if (!groups.has(platform)) groups.set(platform, { platform, hosts: {}, open: 0, closed: 0, unknown: 0, count: 0 });
    const group = groups.get(platform);
    group.count += 1;
    group.hosts[host] = (group.hosts[host] ?? 0) + 1;
    group[item.classification] += 1;
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || a.platform.localeCompare(b.platform));
}

function observation(item) {
  return {
    opportunity_index: item.opportunity_index,
    fingerprint: item.fingerprint,
    name: item.name,
    source: item.source,
    source_status: item.source_status,
    url: item.url,
    url_origin: item.url_origin,
    classification: item.classification,
    confidence: item.confidence,
    evidence: item.evidence,
    checked_at: item.checked_at,
    final_url: item.final_url,
    platform: item.platform,
    adapter: item.adapter ?? null,
    api_url: item.api_url ?? null,
    http_status: item.http_status ?? null,
    error: item.error ?? null,
  };
}

function isFailedAttempt(item) {
  if (item.error) return true;
  const status = item.http_status;
  return status === 401 || status === 403 || status === 429 || status === 303 || (typeof status === "number" && status >= 500);
}

// A definitive API/page result beats a failed or unknown attempt, and a clean unknown beats a failed attempt.
function observationRank(item) {
  if (isFailedAttempt(item)) return 1;
  if (item.classification === "open" || item.classification === "closed") return 3;
  return 2;
}

function attemptSummary(item) {
  return {
    checked_at: item.checked_at,
    classification: item.classification,
    confidence: item.confidence,
    evidence: item.evidence,
    http_status: item.http_status ?? null,
    error: item.error ?? null,
  };
}

function mergeOverlay(results) {
  let overlay = { entries: {} };
  try {
    overlay = readJson("live_status_overlay.json");
  } catch {
    // First run has no overlay yet.
  }
  const entries = { ...(overlay.entries ?? {}) };
  let preserved = 0;
  for (const item of results) {
    const key = String(item.opportunity_index);
    const previous = entries[key];
    const next = observation(item);
    if (!previous || previous.fingerprint !== item.fingerprint || previous.url !== item.url) {
      entries[key] = next;
      continue;
    }
    if (observationRank(item) >= observationRank(previous)) {
      entries[key] = next;
    } else {
      entries[key] = { ...previous, last_attempt: attemptSummary(item) };
      preserved += 1;
    }
  }
  const values = Object.values(entries);
  const counts = { open: 0, closed: 0, unknown: 0 };
  for (const entry of values) counts[entry.classification] = (counts[entry.classification] ?? 0) + 1;
  const summary = {
    entries: values.length,
    ...counts,
    last_run_checked: results.length,
    last_run_preserved: preserved,
  };
  writeJson("live_status_overlay.json", {
    generated_at: now(),
    note: "Point-in-time public page/ATS observations keyed by opportunity_index. A failed or unknown attempt does not overwrite a stronger prior observation; prior evidence is kept and the attempt is stored as last_attempt.",
    method: "Resolve redirects; official ATS APIs classify open/closed; generic HTML only classifies closed on explicit closure text.",
    summary,
    entries,
  });
  return summary;
}

async function main() {
  const entries = buildUrlMap();
  const overlay = readJson("live_status_overlay.json");
  const selected = selectBatch(entries, overlay.entries ?? {}, REQUESTED_LIMIT, Date.now(), ALL);
  console.log(`Checking ${selected.length} URL${selected.length === 1 ? "" : "s"} with concurrency ${CONCURRENCY}...`);
  const results = await mapLimit(selected, CONCURRENCY, async (entry, index) => {
    const item = await checkEntry(entry);
    if ((index + 1) % 10 === 0 || index + 1 === selected.length) {
      console.log(`  ${index + 1}/${selected.length}: ${item.classification} ${item.final_url}`);
    }
    return item;
  });

  const summary = summarize(results);
  const inventory = {
    generated_at: now(),
    sample_size: results.length,
    note: "Final destination hosts observed in this run; not a judgment of whether a listing is open.",
    platforms: platformInventory(results),
  };
  const isPilot = !ALL && results.length < entries.length;
  const outputName = isPilot ? "live-status-pilot.json" : "live-status.json";
  writeJson("platform-inventory.json", inventory);
  writeJson(outputName, {
    generated_at: now(),
    mode: isPilot ? "pilot" : "full",
    sample_size: results.length,
    total_with_url: entries.length,
    method: "Resolve redirects; official ATS APIs classify open/closed; generic HTML only classifies closed on explicit closure text.",
    summary,
    results,
  });
  const overlaySummary = mergeOverlay(results);
  console.log(`Wrote ${outputName}: ${JSON.stringify(summary)}`);
  console.log(`Overlay: ${JSON.stringify(overlaySummary)}`);
  console.log(`Platforms: ${inventory.platforms.map((p) => `${p.platform}=${p.count}`).join(", ")}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
