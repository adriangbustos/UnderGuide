import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  classifyRetrievedPage as classifyPage,
  httpStatusReason,
  visibleText as pageText,
} from "./live-status-evidence.mjs";
import { selectBatch } from "./live-status-queue.mjs";
import { StealthClient, resolveStealthPython } from "./live-status-stealth.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const DATA = path.join(ROOT, "data");
const ALL = process.argv.includes("--all");
const RESOLVE_URLS_ONLY = process.argv.includes("--resolve-urls-only");
const limitArg = process.argv.findIndex((arg) => arg === "--limit");
const REQUESTED_LIMIT = ALL
  ? Number.POSITIVE_INFINITY
  : limitArg >= 0
    ? Math.max(1, Number.parseInt(process.argv[limitArg + 1] ?? "500", 10) || 500)
    : 500;
const CONCURRENCY = 4;
const SHORT_LINK_CONCURRENCY = 8;
const TIMEOUT_MS = 25_000;
const configuredWorkdayDelay = Number.parseFloat(process.env.WORKDAY_DELAY_SECONDS ?? "10");
const WORKDAY_DELAY_MS = Number.isFinite(configuredWorkdayDelay) && configuredWorkdayDelay > 0
  ? Math.max(1, configuredWorkdayDelay) * 1000
  : 10_000;
const USER_AGENT = "Mozilla/5.0 (compatible; UnderGuideStatusChecker/0.1)";
const WORKDAY_HOST = "myworkdayjobs.com";
const WORKDAY_429_WINDOW_MS = 10 * 60 * 1000;
const WORKDAY_429_THRESHOLD = 5;
const recentWorkday429 = [];
const hostNextRequest = new Map();
const hostQueues = new Map();
const execFileAsync = promisify(execFile);
const CHECKPOINT_DIR = path.join(ROOT, ".agents", "temp");
const CHECKPOINT_PATH = path.join(CHECKPOINT_DIR, "live-status-checkpoint.json");
const LOCK_PATH = path.join(CHECKPOINT_DIR, "live-status.lock");
const BASELINE_OVERLAY_NAME = "live_status_overlay.json";
const OUTPUT_OVERLAY_NAME = "live_status_overlay_v2.json";
const CONTROL_CACHE_TTL_MS = 10 * 60 * 1000;
const controlCache = new Map();

export function resetControlCache() {
  controlCache.clear();
}

function readControlCache(key) {
  const item = controlCache.get(key);
  if (!item || Date.now() - item.at > CONTROL_CACHE_TTL_MS) {
    controlCache.delete(key);
    return null;
  }
  return item.value;
}

function writeControlCache(key, value) {
  controlCache.set(key, { at: Date.now(), value });
  return value;
}

const now = () => new Date().toISOString();
const sleep = (ms) => delay(ms);
const stealthClient = process.env.STEALTH_DISABLED === "1"
  ? null
  : new StealthClient({
      root: ROOT,
      python: resolveStealthPython(ROOT),
      script: path.join(ROOT, "scripts", "stealth-fetch.py"),
    });
let stealthWarningShown = false;

async function stealthRequest(payload) {
  if (!stealthClient) return null;
  try {
    return await stealthClient.request(payload);
  } catch (error) {
    if (!stealthWarningShown) {
      console.log(`Stealth worker unavailable; using direct requests: ${error.message}`);
      stealthWarningShown = true;
    }
    return null;
  }
}

function stealthResponse(fetched, fallbackUrl = "") {
  const bodyText = typeof fetched.body === "string" ? fetched.body : "";
  const contentType = fetched.contentType ?? "text/html";
  const headers = new Map([["content-type", contentType]]);
  return {
    status: fetched.status ?? 0,
    ok: Boolean(fetched.status >= 200 && fetched.status < 300),
    url: fetched.url || fallbackUrl,
    stealth: true,
    headers: { get: (name) => headers.get(String(name).toLowerCase()) ?? null },
    text: async () => bodyText,
    json: async () => JSON.parse(bodyText),
    body: { cancel: async () => {} },
  };
}

class CircuitOpenError extends Error {
  constructor() {
    super("Workday rate-limit circuit is open after repeated HTTP 429 responses.");
    this.name = "RateLimitCircuitOpenError";
    this.code = "workday_circuit_open";
  }
}

export function rateLimitKey(host) {
  const normalized = String(host).toLowerCase();
  return normalized === WORKDAY_HOST || normalized.endsWith(`.${WORKDAY_HOST}`) ? WORKDAY_HOST : normalized;
}

export function noteRateLimit(key) {
  if (key !== WORKDAY_HOST) return;
  const current = Date.now();
  recentWorkday429.push(current);
  while (recentWorkday429.length && current - recentWorkday429[0] > WORKDAY_429_WINDOW_MS) recentWorkday429.shift();
}

export function isRateLimitCircuitOpen(key) {
  if (key !== WORKDAY_HOST) return false;
  const cutoff = Date.now() - WORKDAY_429_WINDOW_MS;
  while (recentWorkday429.length && recentWorkday429[0] < cutoff) recentWorkday429.shift();
  return recentWorkday429.length >= WORKDAY_429_THRESHOLD;
}

export function resetRateLimitState() {
  recentWorkday429.length = 0;
}

function isCircuitError(error) {
  return error instanceof CircuitOpenError || error?.code === "workday_circuit_open";
}

async function withHostLimit(host, action) {
  const key = rateLimitKey(host);
  const previous = hostQueues.get(key) ?? Promise.resolve();
  let unlock;
  const current = new Promise((resolve) => { unlock = resolve; });
  hostQueues.set(key, previous.then(() => current));
  await previous;
  try {
    if (isRateLimitCircuitOpen(key)) throw new CircuitOpenError();
    const scheduled = hostNextRequest.get(key) ?? 0;
    if (scheduled > Date.now()) await sleep(scheduled - Date.now());
    if (isRateLimitCircuitOpen(key)) throw new CircuitOpenError();
    const interval = key === WORKDAY_HOST ? WORKDAY_DELAY_MS : 500;
    hostNextRequest.set(key, Date.now() + interval);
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

function shortLinkNeedsResolution(url) {
  if (!url) return false;
  try {
    return new URL(url).hostname.toLowerCase() === "go.vansh.nyc";
  } catch {
    return false;
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function hasCompleteOfferIdentifiers(url, platform = platformFor(url)) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const pathName = parsed.pathname.replace(/\/+$/, "");
  if (platform === "greenhouse") {
    if (/\/embed\/job_app$/i.test(pathName)) {
      return Boolean(parsed.searchParams.get("token") && parsed.searchParams.get("for"));
    }
    if (/\/embed\/job_board$/i.test(pathName)) return false;
    return /^\/[^/]+\/jobs\/\d+/i.test(pathName);
  }
  if (platform === "workable") return /^\/[^/]+\/j\/[^/]+/i.test(pathName);
  if (platform === "ashby") {
    const match = pathName.match(/^\/([^/]+)\/([^/]+)/);
    if (!match) return false;
    return !UUID_PATTERN.test(decodeSegment(match[1]));
  }
  if (platform === "smartrecruiters") {
    const match = pathName.match(/^\/([^/]+)\/([^/]+)/);
    return Boolean(match && /^\d+/.test(decodeSegment(match[2])));
  }
  if (platform === "lever") return /^\/[^/]+\/[^/]+/i.test(pathName);
  if (platform === "workday") {
    const segments = pathName.split("/").filter(Boolean);
    return segments.findIndex((segment) => segment.toLowerCase() === "job") >= 1;
  }
  return platform !== "generic";
}

function chainUrls(chain) {
  return (Array.isArray(chain) ? chain : [])
    .map((step) => (typeof step === "string" ? step : step?.url))
    .filter(Boolean);
}

export function pickRecoveredOfferUrl(urls, platform = null) {
  let recovered = null;
  for (const candidate of urls ?? []) {
    let parsed;
    try {
      parsed = new URL(candidate);
    } catch {
      continue;
    }
    const candidatePlatform = platformFor(parsed.href);
    if (candidatePlatform === "generic") continue;
    if (platform && platform !== "generic" && candidatePlatform !== platform) continue;
    if (hasCompleteOfferIdentifiers(parsed.href, candidatePlatform)) recovered = parsed.href;
  }
  return recovered;
}

function needsDestinationResolution(entry, finalUrl) {
  if (!finalUrl || shortLinkNeedsResolution(finalUrl)) return true;
  if (!shortLinkNeedsResolution(entry.url)) return false;
  const platform = entry.platform || platformFor(finalUrl);
  return platform !== "generic" && !hasCompleteOfferIdentifiers(finalUrl, platform);
}

async function resolveShortDestination(url) {
  const withSkip = (u) => {
    const parsed = new URL(u);
    if (parsed.hostname.toLowerCase() === "go.vansh.nyc" && !parsed.searchParams.has("s")) parsed.searchParams.set("s", "y");
    return parsed.href;
  };
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      let current = withSkip(url);
      const chain = [current];
      for (let hop = 0; hop < 8; hop += 1) {
        const response = await fetch(current, {
          redirect: "manual",
          headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8" },
          signal: AbortSignal.timeout(15_000),
        });
        const location = response.headers.get("location");
        await response.body?.cancel();
        if (response.status === 429 || response.status >= 500) throw new Error(`HTTP ${response.status}`);
        if (response.status >= 300 && response.status < 400 && location) {
          const next = new URL(location, current).href;
          chain.push(next);
          if (new URL(next).hostname.toLowerCase() === "go.vansh.nyc") {
            current = withSkip(next);
            continue;
          }
          const nextPlatform = platformFor(next);
          if (nextPlatform !== "generic" && !hasCompleteOfferIdentifiers(next, nextPlatform)) {
            current = next;
            continue;
          }
          return { finalUrl: next, chain };
        }
        return { finalUrl: current, chain };
      }
      throw new Error("more than 8 redirects");
    } catch (error) {
      lastError = error;
      if (attempt < 2) await sleep(1000 * (attempt + 1));
    }
  }
  throw lastError;
}

async function buildUrlMap() {
  const opportunities = readJson("opportunities.json");
  const recovery = readJson("url_recovery_overlay.json");
  let previousByKey = new Map();
  try {
    const previous = readJson("url_map.json");
    previousByKey = new Map(
      (previous.entries ?? [])
        .filter((entry) => entry.final_url)
        .map((entry) => [`${entry.fingerprint}\n${entry.url}`, {
          final_url: entry.final_url,
          platform: entry.platform ?? platformFor(entry.final_url),
          redirect_chain: entry.redirect_chain ?? [],
          candidate_url: entry.candidate_url ?? null,
        }]),
    );
  } catch {
    // First run has no prior URL map.
  }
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
    const entry = {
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
    };
    const previous = previousByKey.get(`${entry.fingerprint}\n${entry.url}`);
    if (previous && previous.final_url && !shortLinkNeedsResolution(previous.final_url)) {
      entry.final_url = previous.final_url;
      entry.platform = previous.platform;
      entry.redirect_chain = previous.redirect_chain ?? [];
      entry.candidate_url = previous.candidate_url ?? null;
    } else if (shortLinkNeedsResolution(entry.url)) {
      entry.final_url = null;
      entry.platform = null;
    } else {
      entry.final_url = entry.url;
      entry.platform = platformFor(entry.url);
    }
    entries.push(entry);
  }

  const unresolved = entries.filter((entry) => needsDestinationResolution(entry, entry.final_url));
  if (unresolved.length) {
    const uniqueUrls = [...new Set(unresolved.map((entry) => entry.url))];
    console.log(`Resolving ${unresolved.length} short links (${uniqueUrls.length} unique) to destinations...`);
    const resolvedByUrl = new Map();
    let done = 0;
    let failed = 0;
    await mapLimit(uniqueUrls, SHORT_LINK_CONCURRENCY, async (url) => {
      try {
        const resolved = await resolveShortDestination(url);
        resolvedByUrl.set(url, resolved);
      } catch {
        failed += 1;
      } finally {
        done += 1;
        if (done % 500 === 0 || done === uniqueUrls.length) {
          console.log(`  Resolved ${done}/${uniqueUrls.length} short links (${failed} failed)`);
        }
      }
    });
    for (const entry of unresolved) {
      const resolved = resolvedByUrl.get(entry.url);
      if (!resolved) continue;
      const { finalUrl, chain } = resolved;
      entry.final_url = finalUrl;
      entry.platform = platformFor(finalUrl);
      entry.redirect_chain = chain;
      entry.candidate_url = pickRecoveredOfferUrl(chain, entry.platform);
    }
  }

  const output = {
    generated_at: now(),
    total_opportunities: opportunities.length,
    with_url: entries.length,
    without_url: opportunities.length - entries.length,
    by_origin: { source: sourceUrls, recovered: recoveredUrls },
    resolved_destinations: entries.filter((entry) => entry.final_url).length,
    entries,
  };
  writeJson("url_map.json", output);
  console.log(
    `URL map: ${output.with_url}/${output.total_opportunities} opportunities have a URL (${sourceUrls} source, ${recoveredUrls} recovered); ${output.resolved_destinations} have resolved destinations; ${output.without_url} remain without one.`,
  );
  return entries;
}

function platformFor(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return "generic";
  }
  const host = parsed.hostname.replace(/^www\./i, "").toLowerCase();
  if (host === "job-boards.greenhouse.io" || host === "boards.greenhouse.io") return "greenhouse";
  if (host === "jobs.lever.co") return "lever";
  if (host === "jobs.ashbyhq.com") return "ashby";
  if (host === "apply.workable.com") return "workable";
  if (host === "jobs.smartrecruiters.com" || host === "careers.smartrecruiters.com") return "smartrecruiters";
  if (host.endsWith("myworkdayjobs.com")) return "workday";
  if (host === "amazon.jobs" || host === "atoz.amazon") return "amazon";
  if (host.endsWith(".oraclecloud.com") && parsed.pathname.includes("/hcmUI/CandidateExperience/")) return "oracle";
  if (host === "recruiting2.ultipro.com" || host.endsWith(".ultipro.com")) return "ultipro";
  if (host.endsWith("careers.microsoft.com")) return "microsoft";
  if (host.endsWith("icims.com")) return "icims";
  if (host.endsWith("taleo.net")) return "taleo";
  if (host.endsWith("successfactors.com") || host.endsWith("sapsf.com")) return "successfactors";
  return "generic";
}

async function request(url, options = {}) {
  const method = String(options.method ?? "GET").toUpperCase();
  const headers = {
    "user-agent": USER_AGENT,
    accept: options.accept ?? "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
    ...(options.headers ?? {}),
  };
  if (options.body != null && !Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) {
    headers["content-type"] = "application/json";
  }
  const host = rateLimitKey(new URL(url).hostname.toLowerCase());
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await withHostLimit(host, async () => {
        if (host === WORKDAY_HOST && stealthClient) {
          const fetched = await stealthRequest({
            op: String(headers.accept).includes("json") ? "workday_api" : "http",
            url,
            headers,
            method,
            data: options.body ?? undefined,
          });
          if (fetched && fetched.status != null) {
            const stealth = stealthResponse(fetched, url);
            if (stealth.status === 429) noteRateLimit(host);
            return stealth;
          }
          if (fetched && !fetched.ok && !stealthWarningShown) {
            console.log(`Stealth worker error for ${new URL(url).hostname}: ${fetched.error ?? "no response"}; falling back to direct request.`);
            stealthWarningShown = true;
          }
        }
        const current = await fetch(url, {
          method,
          redirect: options.redirect ?? "manual",
          headers,
          body: options.body,
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (current.status === 429) noteRateLimit(host);
        return current;
      });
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
      if (isCircuitError(error)) throw error;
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

async function fetchJson(url, options = {}) {
  const response = await request(url, { redirect: "follow", accept: "application/json", ...options });
  let text = "";
  try {
    text = await response.text();
  } catch {
    // Body may already be consumed or unreadable on a failed response.
  }
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  return {
    status: response.status,
    ok: response.ok,
    data: response.ok ? parsed : null,
    errorData: response.ok ? null : parsed,
    text: text.slice(0, 2000),
    finalUrl: response.url,
    contentType: response.headers.get("content-type"),
  };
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
    basis: null,
    route: extra.route ?? extra.adapter ?? null,
    attempts: extra.attempts ?? 1,
    evidence,
    checked_at: now(),
    error: null,
    ...extra,
  };
}

async function checkOfferUrl(url, httpRequest, name, render = false) {
  try {
    let status;
    let html;
    if (render && stealthClient) {
      const rendered = await stealthRequest({ op: "page", url, wait_ms: 1500 });
      if (rendered?.status != null) {
        status = rendered.status;
        html = rendered.body ?? "";
      }
    }
    if (status == null) {
      const response = await httpRequest(url, { redirect: "follow" });
      status = response.status;
      if (status === 410) {
        await response.body?.cancel();
        return { closed: true, status, reason: "http_gone", hasApply: false };
      }
      if (status === 401 || status === 403 || status === 404 || status === 422 || status === 429 || status >= 500) {
        if (status !== 404) await response.body?.cancel();
        else {
          html = await response.text();
          const decision = classifyPage(html, name, status);
          return { closed: decision.classification === "closed", status, reason: decision.reason, hasApply: false };
        }
        return { closed: false, status, hasApply: false };
      }
      html = await response.text();
    }
    const decision = classifyPage(html, name, status);
    return {
      closed: decision.classification === "closed",
      status,
      reason: decision.reason,
      hasApply: /\bapply(?:\s+now)?\b/i.test(pageText(html)),
    };
  } catch {
    return { closed: false, status: null, hasApply: false };
  }
}

function oracleDetailId(item) {
  return String(item?.Id ?? "");
}

async function oracleApplyFlow(origin, jobId, json = fetchJson) {
  const apiUrl = `${origin}/hcmRestApi/resources/latest/recruitingCEApplyFlows?finder=findByRequisitionNumber;RequisitionNumber=${encodeURIComponent(`"${jobId}"`)}`;
  const response = await json(apiUrl, oracleApiHeaders());
  const items = Array.isArray(response.data?.items) ? response.data.items : [];
  return {
    url: apiUrl,
    status: response.status,
    items: response.ok ? items : [],
  };
}

function oracleApiHeaders() {
  return {
    accept: "*/*",
    headers: {
      "content-type": "application/vnd.oracle.adf.resourceitem+json;charset=utf-8",
      "ora-irc-language": "en",
    },
  };
}

function decodeSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function extractUltiproOpportunity(html, opportunityId) {
  const marker = "new US.Opportunity.CandidateOpportunityDetail(";
  const markerIndex = html.indexOf(marker);
  if (markerIndex < 0) return null;
  const start = html.indexOf("{", markerIndex + marker.length);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < html.length; index += 1) {
    const char = html[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{") depth += 1;
    if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          const data = JSON.parse(html.slice(start, index + 1));
          if (opportunityId && String(data.Id ?? "").toLowerCase() !== opportunityId.toLowerCase()) return null;
          return data;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function normalizedId(value) {
  return String(value ?? "").replace(/[^a-z0-9]/gi, "").toLowerCase();
}

function stripVersionSuffix(value) {
  return String(value ?? "").trim().replace(/-\d{1,2}$/, "");
}

export function workdayIdsMatch(left, right) {
  const a = normalizedId(stripVersionSuffix(left));
  const b = normalizedId(stripVersionSuffix(right));
  return Boolean(a && b && a === b);
}

export function parseSmartRecruitersCompanyAlias(response) {
  const message = typeof response?.errorData?.message === "string"
    ? response.errorData.message
    : typeof response?.text === "string"
      ? response.text
      : "";
  const match = message.match(/Provided companyIdentifier \(([^)]+)\) does not match companyIdentifier \(([^)]+)\) from publication/i)
    ?? message.match(/does not match companyIdentifier \(([^)]+)\) from publication/i);
  if (!match) return null;
  return match.length >= 3 ? match[2] : match[1];
}

export function getSearchParamCaseInsensitive(url, name) {
  const target = String(name).toLowerCase();
  for (const [key, value] of url.searchParams.entries()) {
    if (key.toLowerCase() === target) return value;
  }
  return null;
}

function companySlugCandidates(entry) {
  const company = String(entry.name ?? "").split(/\s+[—–]\s+/)[0].trim();
  if (!company) return [];
  const lower = company.toLowerCase().replace(/&/g, "and");
  const compact = lower.replace(/[^a-z0-9]+/g, "");
  const hyphen = lower.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const first = lower.split(/[^a-z0-9]+/).filter(Boolean)[0] ?? "";
  const output = [];
  const add = (slug, strong) => {
    if (slug && !output.some((candidate) => candidate.slug === slug)) output.push({ slug, strong });
  };
  add(compact, true);
  add(hyphen, true);
  add(first, false);
  return output.slice(0, 3);
}

function isUuid(value) {
  return UUID_PATTERN.test(String(value ?? ""));
}

async function workdaySearch(origin, tenant, site, searchText, json = fetchJson) {
  const apiUrl = `${origin}/wday/cxs/${encodeURIComponent(tenant)}/${encodeURIComponent(site)}/jobs`;
  const { status, data, finalUrl, contentType } = await json(apiUrl, {
    method: "POST",
    body: JSON.stringify({ appliedFacets: {}, limit: 20, offset: 0, searchText }),
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      origin,
      referer: `${origin}/`,
    },
  });
  const jobs = Array.isArray(data?.jobPostings) ? data.jobPostings : [];
  const total = typeof data?.total === "number" ? data.total : null;
  return {
    url: apiUrl,
    search_text: searchText,
    status,
    total,
    returned: jobs.length,
    jobs,
    matched: false,
    final_url: finalUrl,
    content_type: contentType,
  };
}

function workdayJobMatches(job, reqId) {
  const bulletFields = Array.isArray(job?.bulletFields) ? job.bulletFields : [];
  if (bulletFields.some((value) => workdayIdsMatch(value, reqId))) return true;
  const externalPath = String(job?.externalPath ?? "");
  const tail = decodeSegment(externalPath.split("/").pop() ?? "").split("_").pop();
  return workdayIdsMatch(tail, reqId);
}

function workdayMatchedJob(jobs, reqId) {
  return jobs.find((job) => workdayJobMatches(job, reqId)) ?? null;
}

async function workdayPositiveControl(origin, tenant, site, json = fetchJson) {
  const key = `workday:${origin}|${tenant}|${site}`;
  const cached = readControlCache(key);
  if (cached) return cached;
  const siteList = await workdaySearch(origin, tenant, site, "", json);
  const control = {
    site_control_url: siteList.url,
    site_control_status: siteList.status,
    site_total: siteList.total,
    site_returned: siteList.returned,
    control_req_id: null,
    control_search_url: null,
    control_search_status: null,
    control_search_total: null,
    control_matched: false,
    positive: false,
  };
  if (siteList.status === 200 && siteList.total > 0 && siteList.jobs.length) {
    const first = siteList.jobs.find((job) => {
      const bullet = Array.isArray(job?.bulletFields) ? job.bulletFields : [];
      return bullet.length || String(job?.externalPath ?? "").includes("_");
    });
    if (first) {
      const bullet = Array.isArray(first.bulletFields) ? first.bulletFields.filter(Boolean) : [];
      const tail = decodeSegment(String(first.externalPath ?? "").split("/").pop() ?? "").split("_").pop();
      const controlId = String(bullet[0] ?? tail ?? "");
      if (controlId) {
        const check = await workdaySearch(origin, tenant, site, controlId, json);
        control.control_req_id = controlId;
        control.control_search_url = check.url;
        control.control_search_status = check.status;
        control.control_search_total = check.total;
        control.control_matched = check.status === 200 && Boolean(workdayMatchedJob(check.jobs, controlId));
        control.positive = control.control_matched;
      }
    }
  }
  if (control.positive) writeControlCache(key, control);
  return control;
}

function compactSearchAttempts(attempts) {
  return attempts.map((attempt) => ({
    url: attempt.url,
    search_text: attempt.search_text,
    status: attempt.status,
    total: attempt.total,
    returned: attempt.returned,
    matched: attempt.matched,
  }));
}

async function amazonPositiveControl(json = fetchJson) {
  const key = "amazon:control";
  const cached = readControlCache(key);
  if (cached) return cached;
  const listUrl = "https://www.amazon.jobs/en/search.json?base_query=&result_limit=5&offset=0&sort=recent";
  const list = await json(listUrl);
  const jobs = Array.isArray(list.data?.jobs) ? list.data.jobs : [];
  const control = {
    site_control_url: listUrl,
    site_control_status: list.status,
    site_returned: jobs.length,
    control_job_id: null,
    control_search_url: null,
    control_search_status: null,
    control_matched: false,
    positive: false,
  };
  const first = jobs.find((job) => job?.id_icims || job?.id);
  if (list.status === 200 && first) {
    const controlId = String(first.id_icims ?? first.id);
    const apiUrl = `https://www.amazon.jobs/en/search.json?base_query=${encodeURIComponent(controlId)}`;
    const check = await json(apiUrl);
    const matched = Array.isArray(check.data?.jobs)
      && check.data.jobs.some((job) => String(job?.id_icims ?? job?.id ?? "") === controlId);
    control.control_job_id = controlId;
    control.control_search_url = apiUrl;
    control.control_search_status = check.status;
    control.control_matched = check.status === 200 && matched;
    control.positive = control.control_matched;
  }
  if (control.positive) writeControlCache(key, control);
  return control;
}

export async function adapterCheck(entry, finalUrl, platform, deps = {}) {
  const json = deps.fetchJson ?? fetchJson;
  const httpRequest = deps.request ?? request;
  const url = new URL(finalUrl);
  const pathName = url.pathname.replace(/\/+$/, "");

  if (platform === "workday") {
    const hostMatch = url.hostname.match(/^([^.]+)\.wd\d+\.myworkdayjobs\.com$/i);
    const segments = url.pathname.split("/").filter(Boolean);
    const jobSegment = segments.findIndex((segment) => segment.toLowerCase() === "job");
    if (!hostMatch || jobSegment < 1) return null;

    const tenant = hostMatch[1];
    const site = decodeSegment(segments[jobSegment - 1]);
    const externalPath = `/${segments.slice(jobSegment).join("/")}`;
    const api = `${url.origin}/wday/cxs/${encodeURIComponent(tenant)}/${encodeURIComponent(site)}${externalPath}`;
    const detail = await json(api);
    const status = detail.status;
    const info = detail.data?.jobPostingInfo;
    const postingId = info?.jobReqId;
    const expectedId = decodeSegment(segments.at(-1) ?? "").split("_").at(-1) ?? "";
    const detailMatched = Boolean(detail.ok && info && postingId && expectedId && workdayIdsMatch(postingId, expectedId));
    if (detailMatched) {
      if (info.canApply === true) {
        return result(entry, finalUrl, platform, "open", "high", `Workday detail API confirms posting ${postingId} (URL ${expectedId}) and canApply=true.`, {
          adapter: "workday",
          api_url: api,
          http_status: status,
          basis: "official_api",
          reason: "api_open",
        });
      }
      if (info.canApply === false) {
        return result(entry, finalUrl, platform, "closed", "high", `Workday detail API confirms posting ${postingId} (URL ${expectedId}) and canApply=false.`, {
          adapter: "workday",
          api_url: api,
          http_status: status,
          basis: "official_api",
          reason: "api_closed",
        });
      }
      return result(entry, finalUrl, platform, "unknown", "low", `Workday detail API confirms posting ${postingId} but does not state canApply.`, {
        adapter: "workday",
        api_url: api,
        http_status: status,
        reason: "no_signal",
      });
    }

    if (!expectedId) {
      return result(entry, finalUrl, platform, "unknown", "low", "Workday URL does not expose a requisition ID, so detail and search could not confirm the posting.", {
        adapter: "workday",
        api_url: api,
        http_status: status,
        reason: "missing_identifier",
      });
    }
    const strippedId = expectedId.replace(/-\d{1,2}$/, "");
    const candidates = [...new Set([expectedId, strippedId].filter(Boolean))];
    const attempts = [];
    for (const candidate of candidates) {
      const search = await workdaySearch(url.origin, tenant, site, candidate, json);
      search.matched = search.status === 200 && Boolean(workdayMatchedJob(search.jobs, expectedId));
      attempts.push(search);
      if (search.matched) {
        return result(
          entry,
          finalUrl,
          platform,
          "open",
          "high",
          `Workday detail API did not confirm (HTTP ${status}); search for ${candidate} returned active posting ${expectedId}.`,
          {
            adapter: "workday",
            api_url: search.url,
            http_status: search.status,
            basis: "official_api",
            reason: "search_found",
            detail_http_status: status,
            search_attempts: compactSearchAttempts(attempts),
          },
        );
      }
    }

    const failedSearch = attempts.find((attempt) => attempt.status !== 200);
    if (!failedSearch && attempts.length && attempts.every((attempt) => attempt.total === 0 && attempt.returned === 0)) {
      const control = await workdayPositiveControl(url.origin, tenant, site, json);
      if (control.positive) {
        const offer = await checkOfferUrl(finalUrl, httpRequest, entry.name);
        if (!offer.closed) {
          return result(
            entry,
            finalUrl,
            platform,
            "unknown",
            "low",
            `Workday searches returned 0 and the same-site control matched, but the original offer URL returned HTTP ${offer.status ?? "no response"} without explicit closure text.`,
            {
              adapter: "workday",
              api_url: attempts[0].url,
              http_status: offer.status,
              reason: "offer_url_not_confirmed",
              detail_http_status: status,
              search_attempts: compactSearchAttempts(attempts),
              control,
            },
          );
        }
        return result(
          entry,
          finalUrl,
          platform,
          "closed",
          "high",
          `Workday searches returned 0 and same-site control ${control.control_req_id} matched, but the original offer page explicitly reports closure (${offer.reason}).`,
          {
            adapter: "workday",
            api_url: attempts[0].url,
            http_status: attempts[0].status,
            basis: "page_text",
            reason: offer.reason,
            offer_url_status: offer.status,
            detail_http_status: status,
            search_attempts: compactSearchAttempts(attempts),
            control,
          },
        );
      }
      return result(
        entry,
        finalUrl,
        platform,
        "unknown",
        "low",
        `Workday detail API did not confirm (HTTP ${status}) and searches for ${candidates.join(" and ")} returned total=0, but the same-site positive control failed.`,
        {
          adapter: "workday",
          api_url: attempts[0].url,
          http_status: attempts[0].status,
          reason: "control_failed",
          detail_http_status: status,
          search_attempts: compactSearchAttempts(attempts),
          control,
        },
      );
    }

    const reason = failedSearch
      ? httpStatusReason(failedSearch.status)
      : status === 429 || httpStatusReason(status) === "rate_limited"
        ? "rate_limited"
        : httpStatusReason(status);
    return result(
      entry,
      finalUrl,
      platform,
      "unknown",
      "low",
      failedSearch
        ? `Workday detail API did not confirm (HTTP ${status}) and search for ${failedSearch.search_text} returned HTTP ${failedSearch.status}; not a closure signal.`
        : `Workday detail API did not confirm (HTTP ${status}) and search did not return an empty active-job list for ${candidates.join(" and ")}.`,
      {
        adapter: "workday",
        api_url: attempts[0]?.url ?? api,
        http_status: failedSearch?.status ?? status,
        reason,
        detail_http_status: status,
        search_attempts: compactSearchAttempts(attempts),
      },
    );
  }

  if (platform === "greenhouse") {
    let board = null;
    let jobId = null;
    const standard = pathName.match(/^\/([^/]+)\/jobs\/(\d+)/);
    if (standard) {
      board = decodeSegment(standard[1]);
      jobId = standard[2];
    } else if (/\/embed\/job_app$/i.test(pathName)) {
      board = url.searchParams.get("for");
      jobId = url.searchParams.get("token");
    }
    if (!jobId) {
      return result(entry, finalUrl, platform, "unknown", "low", "Greenhouse URL does not identify a job token; redirect chain did not recover a complete offer URL.", {
        adapter: "greenhouse",
        http_status: null,
        reason: "missing_identifier",
      });
    }
    if (!board) {
      const candidates = companySlugCandidates(entry);
      const attempted = [];
      for (const candidate of candidates) {
        const guessedApi = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(candidate.slug)}/jobs/${jobId}`;
        const guessed = await json(guessedApi);
        attempted.push({ board: candidate.slug, status: guessed.status });
        if (guessed.ok && String(guessed.data?.id ?? "") === String(jobId)) {
          return result(entry, finalUrl, platform, "open", "high", `Greenhouse job API on company-name candidate board ${candidate.slug} returned active job ${jobId}.`, {
            adapter: "greenhouse",
            api_url: guessedApi,
            http_status: guessed.status,
            basis: "official_api",
            reason: "api_open",
            recovered_board: candidate.slug,
          });
        }
      }
      return result(entry, finalUrl, platform, "unknown", "low", `Greenhouse embed URL has job token ${jobId} but no board identifier; redirect chain did not recover it and company-name board candidates did not confirm the job.`, {
        adapter: "greenhouse",
        api_url: attempted.length ? `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(candidates[0].slug)}/jobs/${jobId}` : null,
        http_status: attempted[0]?.status ?? null,
        reason: "missing_board_identifier",
        candidate_attempts: attempted,
      });
    }
    const api = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(decodeSegment(board))}/jobs/${jobId}`;
    const { status, ok, data } = await json(api);
    if (ok && String(data?.id ?? "") === String(jobId)) {
      return result(entry, finalUrl, platform, "open", "high", `Greenhouse API returned active job ${data.id} on board ${board}.`, {
        adapter: "greenhouse",
        api_url: api,
        http_status: status,
        basis: "official_api",
        reason: "api_open",
      });
    }
    if (status === 404 || status === 410) {
      const listingUrl = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(decodeSegment(board))}/jobs?content=false`;
      const listing = await json(listingUrl);
      const jobs = Array.isArray(listing.data?.jobs) ? listing.data.jobs : null;
      if (listing.status === 200 && jobs) {
        const active = jobs.find((candidate) => String(candidate?.id ?? "") === String(jobId));
        if (active) {
          return result(entry, finalUrl, platform, "open", "high", `Greenhouse board listing for ${board} contains active job ${jobId}.`, {
            adapter: "greenhouse",
            api_url: listingUrl,
            http_status: listing.status,
            basis: "official_api",
            reason: "listing_found",
          });
        }
        if (jobs.length > 0) {
          const offer = await checkOfferUrl(finalUrl, httpRequest, entry.name);
          if (!offer.closed) {
            return result(entry, finalUrl, platform, "unknown", "low", `Greenhouse job API returned ${status}, and the board listing returned ${jobs.length} jobs without ${jobId}, but the original offer URL returned HTTP ${offer.status ?? "no response"} without explicit closure text.`, {
              adapter: "greenhouse",
              api_url: api,
              http_status: offer.status,
              reason: "offer_url_not_confirmed",
            });
          }
          return result(entry, finalUrl, platform, "closed", "high", `Greenhouse offer page explicitly reports closure (${offer.reason}); listing absence was not used as the closure signal.`, {
            adapter: "greenhouse",
            api_url: api,
            http_status: status,
            basis: "page_text",
            reason: offer.reason,
            control: {
              board,
              job_api_status: status,
              listing_url: listingUrl,
              listing_status: listing.status,
              listing_total: jobs.length,
              offer_url_status: offer.status,
            },
          });
        }
        return result(entry, finalUrl, platform, "unknown", "low", `Greenhouse job API returned ${status} for board ${board} job ${jobId}, but the board listing is empty and cannot serve as a positive control.`, {
          adapter: "greenhouse",
          api_url: api,
          http_status: status,
          reason: "control_failed",
        });
      }
      return result(entry, finalUrl, platform, "unknown", "low", `Greenhouse job API returned ${status} for board ${board} job ${jobId}, and board listing returned HTTP ${listing.status}; closure not confirmed.`, {
        adapter: "greenhouse",
        api_url: api,
        http_status: status,
        reason: listing.status === 200 ? "control_failed" : httpStatusReason(listing.status),
      });
    }
    return result(entry, finalUrl, platform, "unknown", "low", `Greenhouse job API returned HTTP ${status} for board ${board} job ${jobId}; could not confirm posting state.`, {
      adapter: "greenhouse",
      api_url: api,
      http_status: status,
      reason: httpStatusReason(status),
    });
  }

  if (platform === "lever") {
    const match = pathName.match(/^\/([^/]+)\/([^/]+)/);
    if (!match) {
      return result(entry, finalUrl, platform, "unknown", "low", "Lever URL does not identify both company and posting ID.", {
        adapter: "lever",
        http_status: null,
        reason: "missing_identifier",
      });
    }
    const [, company, postingId] = match;
    const api = `https://api.lever.co/v0/postings/${encodeURIComponent(decodeSegment(company))}/${encodeURIComponent(decodeSegment(postingId))}`;
    const { status, ok, data } = await json(api);
    if (ok && data) {
      return result(entry, finalUrl, platform, "open", "high", `Lever API returned posting ${postingId}.`, {
        adapter: "lever",
        api_url: api,
        http_status: status,
        basis: "official_api",
        reason: "api_open",
      });
    }
    if (status === 404 || status === 410) {
      const listingUrl = `https://api.lever.co/v0/postings/${encodeURIComponent(decodeSegment(company))}?mode=json`;
      const listing = await json(listingUrl);
      if (listing.status === 200 && Array.isArray(listing.data)) {
        const active = listing.data.find((candidate) => String(candidate?.id ?? "") === decodeSegment(postingId));
        if (active) {
          return result(entry, finalUrl, platform, "open", "high", `Lever postings listing for ${company} contains posting ${postingId}.`, {
            adapter: "lever",
            api_url: listingUrl,
            http_status: listing.status,
            basis: "official_api",
            reason: "listing_found",
          });
        }
        if (listing.data.length > 0) {
          const offer = await checkOfferUrl(finalUrl, httpRequest, entry.name);
          if (!offer.closed) {
            return result(entry, finalUrl, platform, "unknown", "low", `Lever API returned ${status}, and the company listing returned ${listing.data.length} postings without ${postingId}, but the original offer URL returned HTTP ${offer.status ?? "no response"} without explicit closure text.`, {
              adapter: "lever",
              api_url: api,
              http_status: offer.status,
              reason: "offer_url_not_confirmed",
            });
          }
          return result(entry, finalUrl, platform, "closed", "high", `Lever offer page explicitly reports closure (${offer.reason}); listing absence was not used as the closure signal.`, {
            adapter: "lever",
            api_url: api,
            http_status: status,
            basis: "page_text",
            reason: offer.reason,
            control: {
              company,
              listing_url: listingUrl,
              listing_status: listing.status,
              listing_total: listing.data.length,
              offer_url_status: offer.status,
            },
          });
        }
        return result(entry, finalUrl, platform, "unknown", "low", `Lever API returned ${status} for posting ${postingId}, but the company listing is empty and cannot serve as a positive control.`, {
          adapter: "lever",
          api_url: api,
          http_status: status,
          reason: "control_failed",
        });
      }
      return result(entry, finalUrl, platform, "unknown", "low", `Lever API returned ${status} for posting ${postingId}, and listing returned HTTP ${listing.status}; closure not confirmed.`, {
        adapter: "lever",
        api_url: api,
        http_status: status,
        reason: listing.status === 200 ? "control_failed" : httpStatusReason(listing.status),
      });
    }
    return result(entry, finalUrl, platform, "unknown", "low", `Lever API returned HTTP ${status} for posting ${postingId}; could not confirm posting state.`, {
      adapter: "lever",
      api_url: api,
      http_status: status,
      reason: httpStatusReason(status),
    });
  }

  if (platform === "ashby") {
    const match = pathName.match(/^\/([^/]+)\/([^/]+)/);
    if (!match) {
      return result(entry, finalUrl, platform, "unknown", "low", "Ashby URL does not identify both board and job UUID.", {
        adapter: "ashby",
        http_status: null,
        reason: "missing_identifier",
      });
    }
    const [, org, jobId] = match;
    const primaryBoard = decodeSegment(org);
    const decodedJobId = decodeSegment(jobId);
    const boardCandidates = [primaryBoard];
    if (isUuid(primaryBoard)) {
      for (const candidate of companySlugCandidates(entry)) boardCandidates.push(candidate.slug);
    }
    const attempted = [];
    for (const board of boardCandidates) {
      const api = `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(board)}`;
      const { status, ok, data } = await json(api);
      const jobs = Array.isArray(data?.jobs) ? data.jobs : null;
      if (ok && jobs) {
        const job = jobs.find((candidate) => candidate.id === decodedJobId);
        if (job && job.isListed !== false) {
          return result(entry, finalUrl, platform, "open", "high", `Ashby board API for ${board} lists job ${decodedJobId} (isListed=${job.isListed ?? "not stated"}).`, {
            adapter: "ashby",
            api_url: api,
            http_status: status,
            basis: "official_api",
            reason: "api_open",
            ...(board !== primaryBoard ? { recovered_board: board } : {}),
          });
        }
        if (job && job.isListed === false) {
          return result(entry, finalUrl, platform, "closed", "high", `Ashby board API for ${board} reports job ${decodedJobId} with isListed=false.`, {
            adapter: "ashby",
            api_url: api,
            http_status: status,
            basis: "official_api",
            reason: "api_unlisted",
          });
        }
        if (board === primaryBoard) {
          if (jobs.length > 0) {
            const offer = await checkOfferUrl(finalUrl, httpRequest, entry.name);
            if (offer.closed) {
              return result(entry, finalUrl, platform, "closed", "high", `Ashby offer page explicitly reports closure (${offer.reason}); listing absence was not used as the closure signal.`, {
                adapter: "ashby",
                api_url: api,
                http_status: offer.status,
                basis: "page_text",
                reason: offer.reason,
              });
            }
            return result(entry, finalUrl, platform, "unknown", "low", `Ashby board API returned ${jobs.length} jobs without ${decodedJobId}, but that absence does not prove closure.`, {
              adapter: "ashby",
              api_url: api,
              http_status: status,
              reason: "no_signal",
              control: {
                board,
                listing_url: api,
                listing_status: status,
                listing_total: jobs.length,
              },
            });
          }
          return result(entry, finalUrl, platform, "unknown", "low", `Ashby board API for ${board} returned zero jobs and cannot serve as a positive control for job ${decodedJobId}.`, {
            adapter: "ashby",
            api_url: api,
            http_status: status,
            reason: "control_failed",
          });
        }
      }
      attempted.push({ board, status });
      if (board === primaryBoard && status !== 404 && status !== 410 && !isUuid(primaryBoard)) break;
    }
    const primaryAttempt = attempted.find((item) => item.board === primaryBoard);
    const primaryReason = primaryAttempt && primaryAttempt.status !== 200 ? httpStatusReason(primaryAttempt.status) : "missing_board_identifier";
    return result(entry, finalUrl, platform, "unknown", "low", `Ashby board API did not confirm job ${decodedJobId} on board ${primaryBoard}, and company-name board candidates did not list it.`, {
      adapter: "ashby",
      api_url: `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(primaryBoard)}`,
      http_status: primaryAttempt?.status ?? null,
      reason: primaryReason,
      candidate_attempts: attempted,
    });
  }

  if (platform === "workable") {
    const match = pathName.match(/^\/([^/]+)\/j\/([^/]+)/);
    if (!match) {
      return result(entry, finalUrl, platform, "unknown", "low", "Workable URL does not identify both account and job shortcode; redirect chain did not recover a complete offer URL.", {
        adapter: "workable",
        http_status: null,
        reason: "missing_identifier",
      });
    }
    const [, accountRaw, shortcodeRaw] = match;
    const account = decodeSegment(accountRaw);
    const shortcode = decodeSegment(shortcodeRaw);
    const api = `https://apply.workable.com/api/v1/accounts/${encodeURIComponent(account)}/jobs/${encodeURIComponent(shortcode)}`;
    const { status, ok, data } = await json(api);
    if (ok && data?.shortcode) {
      if (data.state === "published") {
        return result(entry, finalUrl, platform, "open", "high", `Workable API returned job ${data.shortcode} with state=published.`, {
          adapter: "workable",
          api_url: api,
          http_status: status,
          basis: "official_api",
          reason: "api_open",
        });
      }
      if (["closed", "expired", "archived", "unpublished"].includes(String(data.state ?? "").toLowerCase())) {
        return result(entry, finalUrl, platform, "closed", "high", `Workable API returned job ${data.shortcode} with state=${data.state}.`, {
          adapter: "workable",
          api_url: api,
          http_status: status,
          basis: "official_api",
          reason: "api_closed",
        });
      }
      return result(entry, finalUrl, platform, "unknown", "low", `Workable API returned job ${data.shortcode} with unrecognized state=${data.state ?? "not stated"}.`, {
        adapter: "workable",
        api_url: api,
        http_status: status,
        reason: "no_signal",
      });
    }
    if (status === 404 || status === 410) {
      const listingUrl = `https://apply.workable.com/api/v1/accounts/${encodeURIComponent(account)}/jobs`;
      const listingOptions = (query) => ({
        method: "POST",
        body: JSON.stringify(query),
        headers: { accept: "application/json", "content-type": "application/json", origin: "https://apply.workable.com" },
      });
      const searchListing = await json(listingUrl, listingOptions({ query: shortcode }));
      const results = Array.isArray(searchListing.data?.results) ? searchListing.data.results : null;
      if (searchListing.status === 200 && results) {
        const active = results.find((candidate) => String(candidate?.shortcode ?? "").toLowerCase() === shortcode.toLowerCase());
        if (active) {
          return result(entry, finalUrl, platform, "open", "high", `Workable account listing search for ${shortcode} on ${account} returned it.`, {
            adapter: "workable",
            api_url: listingUrl,
            http_status: searchListing.status,
            basis: "official_api",
            reason: "listing_found",
          });
        }
        if (results.length === 0) {
          const control = await json(listingUrl, listingOptions({}));
          const controlResults = Array.isArray(control.data?.results) ? control.data.results : null;
          if (control.status === 200 && controlResults?.length) {
            const offer = await checkOfferUrl(finalUrl, httpRequest, entry.name);
            if (!offer.closed) {
              return result(entry, finalUrl, platform, "unknown", "low", `Workable job API and listing search returned 404/0 for ${account}/${shortcode}, and the account control succeeded, but the original offer URL returned HTTP ${offer.status ?? "no response"} without explicit closure text.`, {
                adapter: "workable",
                api_url: api,
                http_status: offer.status,
                reason: "offer_url_not_confirmed",
              });
            }
            return result(entry, finalUrl, platform, "closed", "high", `Workable offer page explicitly reports closure (${offer.reason}); listing absence was not used as the closure signal.`, {
              adapter: "workable",
              api_url: api,
              http_status: status,
              basis: "page_text",
              reason: offer.reason,
              control: {
                account,
                job_api_status: status,
                query_url: listingUrl,
                query: shortcode,
                query_status: searchListing.status,
                query_returned: results.length,
                control_status: control.status,
                control_total: control.data?.total ?? null,
                control_returned: controlResults.length,
                offer_url_status: offer.status,
              },
            });
          }
          return result(entry, finalUrl, platform, "unknown", "low", `Workable job API returned ${status} for ${account}/${shortcode} and the listing search returned 0 jobs, but the account listing control failed.`, {
            adapter: "workable",
            api_url: api,
            http_status: status,
            reason: "control_failed",
          });
        }
        return result(entry, finalUrl, platform, "unknown", "low", `Workable job API returned ${status} for ${account}/${shortcode}, and listing search returned ${results.length} other jobs without it; not enough to call closed.`, {
          adapter: "workable",
          api_url: api,
          http_status: status,
          reason: "no_signal",
        });
      }
      return result(entry, finalUrl, platform, "unknown", "low", `Workable job API returned ${status} for ${account}/${shortcode}, and account listing search returned HTTP ${searchListing.status}; closure not confirmed.`, {
        adapter: "workable",
        api_url: api,
        http_status: status,
        reason: searchListing.status === 200 ? "control_failed" : httpStatusReason(searchListing.status),
      });
    }
    return result(entry, finalUrl, platform, "unknown", "low", `Workable API returned HTTP ${status} for ${account}/${shortcode}; could not confirm posting state.`, {
      adapter: "workable",
      api_url: api,
      http_status: status,
      reason: httpStatusReason(status),
    });
  }

  if (platform === "smartrecruiters") {
    const match = pathName.match(/^\/([^/]+)\/([^/]+)/);
    if (!match) {
      return result(entry, finalUrl, platform, "unknown", "low", "SmartRecruiters URL does not identify company and posting ID.", {
        adapter: "smartrecruiters",
        http_status: null,
        reason: "missing_identifier",
      });
    }
    const [, companyRaw, postingSlug] = match;
    const originalCompany = decodeSegment(companyRaw);
    const numericId = decodeSegment(postingSlug).match(/^(\d+)/)?.[1];
    if (!numericId) {
      return result(entry, finalUrl, platform, "unknown", "low", "SmartRecruiters URL posting slug does not start with a numeric posting ID.", {
        adapter: "smartrecruiters",
        http_status: null,
        reason: "missing_identifier",
      });
    }
    const apiFor = (companyName) => `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(companyName)}/postings/${numericId}`;
    let company = originalCompany;
    let api = apiFor(company);
    let response = await json(api);
    let aliasRetry = null;
    if (response.status === 400) {
      const alias = parseSmartRecruitersCompanyAlias(response);
      if (alias && alias !== company) {
        const previousUrl = api;
        company = alias;
        api = apiFor(company);
        response = await json(api);
        aliasRetry = { previous_url: previousUrl, alias, url: api, status: response.status };
      }
    }
    const { status, ok, data } = response;
    if (ok && data) {
      if (data.active === true) {
        return result(entry, finalUrl, platform, "open", "high", `SmartRecruiters API returned posting ${numericId} for company ${company} with active=true${aliasRetry ? ` after alias retry from ${originalCompany}` : ""}.`, {
          adapter: "smartrecruiters",
          api_url: api,
          http_status: status,
          basis: "official_api",
          reason: "api_open",
          ...(aliasRetry ? { alias_retry: aliasRetry } : {}),
        });
      }
      if (data.active === false) {
        return result(entry, finalUrl, platform, "closed", "high", `SmartRecruiters API returned posting ${numericId} for company ${company} with active=false${aliasRetry ? ` after alias retry from ${originalCompany}` : ""}.`, {
          adapter: "smartrecruiters",
          api_url: api,
          http_status: status,
          basis: "official_api",
          reason: "api_closed",
          ...(aliasRetry ? { alias_retry: aliasRetry } : {}),
        });
      }
      return result(entry, finalUrl, platform, "unknown", "low", `SmartRecruiters API returned posting ${numericId} without an active flag.`, {
        adapter: "smartrecruiters",
        api_url: api,
        http_status: status,
        reason: "no_signal",
        ...(aliasRetry ? { alias_retry: aliasRetry } : {}),
      });
    }
    if (status === 404 || status === 410) {
      const listingUrl = `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(company)}/postings?limit=100`;
      const listing = await json(listingUrl);
      const content = Array.isArray(listing.data?.content) ? listing.data.content : null;
      if (listing.status === 200 && content) {
        const active = content.find((candidate) => String(candidate?.id ?? "") === numericId);
        if (active) {
          return result(entry, finalUrl, platform, "open", "high", `SmartRecruiters company listing for ${company} contains posting ${numericId}.`, {
            adapter: "smartrecruiters",
            api_url: listingUrl,
            http_status: listing.status,
            basis: "official_api",
            reason: "listing_found",
            ...(aliasRetry ? { alias_retry: aliasRetry } : {}),
          });
        }
        if (
          content.length > 0
          && typeof listing.data?.totalFound === "number"
          && listing.data.totalFound <= content.length
        ) {
          const offer = await checkOfferUrl(finalUrl, httpRequest, entry.name);
          if (!offer.closed) {
            return result(entry, finalUrl, platform, "unknown", "low", `SmartRecruiters API returned ${status}, and the company listing returned ${content.length} postings without ${numericId}, but the original offer URL returned HTTP ${offer.status ?? "no response"} without explicit closure text.`, {
              adapter: "smartrecruiters",
              api_url: api,
              http_status: offer.status,
              reason: "offer_url_not_confirmed",
              ...(aliasRetry ? { alias_retry: aliasRetry } : {}),
            });
          }
          return result(entry, finalUrl, platform, "closed", "high", `SmartRecruiters offer page explicitly reports closure (${offer.reason}); listing absence was not used as the closure signal.`, {
            adapter: "smartrecruiters",
            api_url: api,
            http_status: status,
            basis: "page_text",
            reason: offer.reason,
            control: {
              company,
              job_api_status: status,
              listing_url: listingUrl,
              listing_status: listing.status,
              listing_total: listing.data?.totalFound ?? null,
              listing_returned: content.length,
              offer_url_status: offer.status,
            },
            ...(aliasRetry ? { alias_retry: aliasRetry } : {}),
          });
        }
        return result(entry, finalUrl, platform, "unknown", "low", `SmartRecruiters API returned ${status} for posting ${numericId}, but the company listing for ${company} is empty and cannot serve as a positive control.`, {
          adapter: "smartrecruiters",
          api_url: api,
          http_status: status,
          reason: "control_failed",
          ...(aliasRetry ? { alias_retry: aliasRetry } : {}),
        });
      }
      return result(entry, finalUrl, platform, "unknown", "low", `SmartRecruiters API returned ${status} for posting ${numericId}, and company listing returned HTTP ${listing.status}; closure not confirmed.`, {
        adapter: "smartrecruiters",
        api_url: api,
        http_status: status,
        reason: listing.status === 200 ? "control_failed" : httpStatusReason(listing.status),
        ...(aliasRetry ? { alias_retry: aliasRetry } : {}),
      });
    }
    const detail = aliasRetry
      ? `SmartRecruiters API returned HTTP ${status} for posting ${numericId} after alias retry to ${company}${response.errorData?.message ? ` (${response.errorData.message})` : ""}; could not confirm posting state.`
      : `SmartRecruiters API returned HTTP ${status} for posting ${numericId} on ${company}; could not confirm posting state.`;
    return result(entry, finalUrl, platform, "unknown", "low", detail, {
      adapter: "smartrecruiters",
      api_url: api,
      http_status: status,
      reason: httpStatusReason(status),
      ...(aliasRetry ? { alias_retry: aliasRetry } : {}),
    });
  }

  if (platform === "amazon") {
    const jobId = pathName.match(/\/job\/(\d+)/)?.[1] ?? pathName.match(/\/jobs\/(\d+)/)?.[1];
    if (!jobId) return null;
    const apiUrl = `https://www.amazon.jobs/en/search.json?base_query=${jobId}`;
    const { status, ok, data } = await json(apiUrl);
    const jobs = ok && Array.isArray(data?.jobs) ? data.jobs : null;
    if (jobs) {
      const job = jobs.find((candidate) => String(candidate?.id_icims ?? "") === jobId || String(candidate?.id ?? "") === jobId);
      if (job) {
        return result(entry, finalUrl, platform, "open", "high", `Amazon jobs search API returned matching job ${jobId}: ${job.title ?? "untitled"}.`, {
          adapter: "amazon",
          api_url: apiUrl,
          http_status: status,
          basis: "official_api",
          reason: "api_open",
        });
      }
      const hits = typeof data?.hits === "number" ? data.hits : null;
      if (hits === 0 && jobs.length === 0) {
        const control = await amazonPositiveControl(json);
        if (control.positive) {
          const offer = await checkOfferUrl(finalUrl, httpRequest, entry.name);
          if (offer.closed) {
            return result(entry, finalUrl, platform, "closed", "high", `Amazon offer page explicitly reports closure (${offer.reason}) after a zero-result search.`, {
              adapter: "amazon",
              api_url: apiUrl,
              http_status: offer.status,
              basis: "page_text",
              reason: offer.reason,
              control,
            });
          }
          return result(entry, finalUrl, platform, "unknown", "low", `Amazon jobs search returned 0 hits for ${jobId}; the working search control does not prove this offer is closed.`, {
            adapter: "amazon",
            api_url: apiUrl,
            http_status: status,
            reason: "no_signal",
            control,
          });
        }
        return result(entry, finalUrl, platform, "unknown", "low", `Amazon jobs search API returned 0 hits for ${jobId}, but the search control failed.`, {
          adapter: "amazon",
          api_url: apiUrl,
          http_status: status,
          reason: "control_failed",
          control,
        });
      }
      return result(entry, finalUrl, platform, "unknown", "low", `Amazon jobs search API returned ${hits ?? jobs.length} hit(s) without a matching job for ${jobId}; not enough to call closed.`, {
        adapter: "amazon",
        api_url: apiUrl,
        http_status: status,
        reason: "no_signal",
      });
    }
    return result(entry, finalUrl, platform, "unknown", "low", `Amazon jobs search API returned HTTP ${status}; could not confirm posting state.`, {
      adapter: "amazon",
      api_url: apiUrl,
      http_status: status,
      reason: httpStatusReason(status),
    });
  }

  if (platform === "oracle") {
    const match = url.pathname.match(/\/sites\/([^/]+)\/job\/(\d+)/i);
    if (!match) return null;
    const jobId = match[2];
    const api = `${url.origin}/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails?onlyData=true&expand=all&finder=ById;Id=${encodeURIComponent(`"${jobId}"`)}`;
    const detail = await json(api, oracleApiHeaders());
    const item = detail.ok && Array.isArray(detail.data?.items)
      ? detail.data.items.find((candidate) => oracleDetailId(candidate) === jobId)
      : null;
    const offer = await checkOfferUrl(finalUrl, httpRequest, entry.name, deps.request == null);
    if (offer.closed) {
      return result(entry, finalUrl, platform, "closed", "high", `Oracle offer page explicitly reports closure (${offer.reason}).`, {
        adapter: "oracle",
        api_url: api,
        http_status: offer.status,
        basis: "page_text",
        reason: offer.reason,
        detail_http_status: detail.status,
      });
    }
    if (!item) {
      return result(entry, finalUrl, platform, "unknown", "low", `Oracle detail request did not identify requisition ${jobId}; no search absence or null posting dates were treated as closure.`, {
        adapter: "oracle",
        api_url: api,
        http_status: detail.status,
        reason: "exact_job_not_confirmed",
      });
    }

    const flow = await oracleApplyFlow(url.origin, jobId, json);
    const matchingFlow = flow.items.find((candidate) => String(candidate?.PrimaryKey ?? "") === String(item.RequisitionId ?? ""));
    if (detail.status === 200 && matchingFlow && offer.status >= 200 && offer.status < 300 && offer.hasApply) {
      return result(entry, finalUrl, platform, "open", "high", `Oracle detail response identifies requisition ${jobId} (${item.Title ?? "untitled"}), its apply-flow response matches RequisitionId ${item.RequisitionId}, and the rendered offer page shows Apply.`, {
        adapter: "oracle",
        api_url: api,
        http_status: detail.status,
        basis: "official_api",
        reason: "exact_job_and_apply_flow",
        apply_flow_url: flow.url,
        apply_flow_status: flow.status,
        apply_flow_primary_key: matchingFlow.PrimaryKey,
        page_status: offer.status,
        rendered_apply: true,
      });
    }
    return result(entry, finalUrl, platform, "unknown", "low", `Oracle detail response identified ${jobId}, but the exact apply flow and rendered Apply button were not both confirmed.`, {
      adapter: "oracle",
      api_url: api,
      http_status: detail.status,
      reason: "apply_not_confirmed",
      apply_flow_url: flow.url,
      apply_flow_status: flow.status,
      page_status: offer.status,
      rendered_apply: offer.hasApply,
    });
  }

  if (platform === "ultipro") {
    const opportunityId = getSearchParamCaseInsensitive(url, "opportunityId");
    if (!opportunityId) return null;
    const response = await httpRequest(finalUrl, { redirect: "follow" });
    const status = response.status;
    if (!response.ok) {
      await response.body?.cancel();
      return result(entry, finalUrl, platform, "unknown", "low", `UltiPro page returned HTTP ${status}; could not confirm posting state.`, {
        adapter: "ultipro",
        http_status: status,
        reason: httpStatusReason(status),
      });
    }
    const html = await response.text();
    const detail = extractUltiproOpportunity(html, opportunityId);
    if (!detail) {
      return result(entry, finalUrl, platform, "unknown", "low", "UltiPro page did not include matching structured OpportunityDetail data.", {
        adapter: "ultipro",
        http_status: status,
        reason: "no_signal",
      });
    }
    if (detail.OpportunityIsClosed === false) {
      return result(entry, finalUrl, platform, "open", "high", `UltiPro OpportunityDetail confirms ${opportunityId} (${detail.Title ?? "untitled"}) with OpportunityIsClosed=false.`, {
        adapter: "ultipro",
        http_status: status,
        basis: "page_text",
        reason: "api_open",
      });
    }
    if (detail.OpportunityIsClosed === true) {
      return result(entry, finalUrl, platform, "closed", "high", `UltiPro OpportunityDetail confirms ${opportunityId} (${detail.Title ?? "untitled"}) with OpportunityIsClosed=true.`, {
        adapter: "ultipro",
        http_status: status,
        basis: "page_text",
        reason: "api_closed",
      });
    }
    return result(entry, finalUrl, platform, "unknown", "low", `UltiPro OpportunityDetail confirms ${opportunityId} without an OpportunityIsClosed flag.`, {
      adapter: "ultipro",
      http_status: status,
      reason: "no_signal",
    });
  }

  return null;
}

function classifyRetrievedPage(entry, finalUrl, platform, html, source, httpStatus) {
  const decision = classifyPage(html, entry.name, httpStatus);
  return result(entry, finalUrl, platform, decision.classification, decision.confidence, `${source}: ${decision.evidence}`, {
    adapter: source.toLowerCase(),
    http_status: httpStatus,
    basis: decision.classification === "unknown" ? null : "page_text",
    reason: decision.reason,
  });
}

function failureReason(error) {
  return error?.name === "TimeoutError" || /timeout/i.test(error?.message ?? "") ? "timeout" : "network_error";
}

function deferredResult(entry, finalUrl = entry.final_url || entry.url, platform = entry.platform || platformFor(finalUrl)) {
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
    classification: "unknown",
    confidence: "low",
    basis: null,
    evidence: "Deferred by the Workday rate-limit circuit breaker; prior retry schedule left untouched.",
    checked_at: now(),
    error: null,
    reason: "rate_limited_deferred",
    deferred: true,
  };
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
    if (isCircuitError(error)) return deferredResult(entry, finalUrl, platform);
    const reason = error.code === "ENOENT" ? "no_signal" : failureReason(error);
    return result(entry, finalUrl, platform, "unknown", "low", `Obscura failed: ${error.message}`, {
      adapter: "obscura",
      http_status: httpStatus,
      reason,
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
    if (isCircuitError(error)) return deferredResult(entry, finalUrl, platform);
    const reason = error.code === "ENOENT" ? "no_signal" : failureReason(error);
    return result(entry, finalUrl, platform, "unknown", "low", `Scrapling failed: ${error.message}`, {
      adapter: "scrapling",
      reason,
      error: error.code === "ENOENT" ? "scrapling_unavailable" : "scrapling_error",
    });
  }
}

async function stealthPageCheck(entry, finalUrl, platform, httpStatus) {
  const fetched = await stealthRequest({ op: "page", url: finalUrl, wait_ms: 2500 });
  if (!fetched) return null;
  if (!fetched.ok) {
    return result(entry, finalUrl, platform, "unknown", "low", `Stealth browser failed: ${fetched.error ?? "no response"}`, {
      adapter: "stealth_browser",
      http_status: httpStatus,
      error: "stealth_browser_error",
      reason: failureReason(new Error(fetched.error ?? "no response")),
    });
  }
  const status = fetched.status ?? null;
  const resolvedUrl = fetched.url || finalUrl;
  if (status !== 200) {
    return result(entry, resolvedUrl, platform, "unknown", "low", `Stealth browser returned HTTP ${status}; page could not be confirmed.`, {
      adapter: "stealth_browser",
      http_status: status,
      reason: status == null ? "network_error" : httpStatusReason(status),
    });
  }
  return classifyRetrievedPage(entry, resolvedUrl, platform, fetched.body ?? "", "Stealth browser", status);
}

async function genericCheck(entry, finalUrl, platform, resolved) {
  let response = resolved.response;
  if (!response) {
    const reason = resolved.error === "timeout" ? "timeout" : "network_error";
    return result(entry, finalUrl, platform, "unknown", "low", resolved.error ?? "No response from final URL.", {
      adapter: null,
      reason,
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
        reason: "no_signal",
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
      reason: httpStatusReason(status),
    });
  }

  const decision = classifyPage(body, entry.name, status);
  const decisive = decision.classification === "closed"
    || (decision.classification === "open" && status >= 200 && status < 400);
  if (decisive) {
    return result(entry, finalUrl, platform, decision.classification, decision.confidence, decision.evidence, {
      adapter: null,
      http_status: status,
      basis: "page_text",
      reason: decision.reason,
    });
  }
  if (status >= 500 || status === 422) {
    return result(entry, finalUrl, platform, "unknown", "low", `Final URL returned HTTP ${status}; access or server failure, not a closure signal.`, {
      adapter: null,
      http_status: status,
      reason: httpStatusReason(status),
    });
  }

  if (status === 404 || status === 410) {
    return result(entry, finalUrl, platform, "unknown", "low", `Final URL returned HTTP ${status} without explicit closure text for this listing; not enough to call closed.`, {
      adapter: null,
      http_status: status,
      reason: "dead_link",
    });
  }

  const text = pageText(body);
  const tryRendered = status === 200 && (text.length < 500 || /enable javascript|<noscript|__next|id=["']root["']/i.test(body));
  return result(entry, finalUrl, platform, "unknown", "low", `No reliable structured signal on final page (HTTP ${status}); not enough to call open or closed.`, {
    adapter: null,
    http_status: status,
    tryRendered,
    reason: tryRendered ? "generic_page" : "no_signal",
  });
}

async function checkEntry(entry) {
  const persistedFinalUrl = entry.final_url || null;
  const persistedPlatform = persistedFinalUrl ? entry.platform || platformFor(persistedFinalUrl) : null;
  const persistedTarget = persistedFinalUrl && entry.candidate_url
    && !hasCompleteOfferIdentifiers(persistedFinalUrl, persistedPlatform)
    ? entry.candidate_url
    : persistedFinalUrl;
  const persistedTargetPlatform = persistedTarget
    ? (platformFor(persistedTarget) === "generic" ? persistedPlatform : platformFor(persistedTarget))
    : persistedPlatform;
  let triedAdapter = false;

  if (persistedTarget && persistedTargetPlatform) {
    triedAdapter = true;
    try {
      const adapter = await adapterCheck(entry, persistedTarget, persistedTargetPlatform);
      if (adapter) return adapter;
    } catch (error) {
      if (isCircuitError(error)) return deferredResult(entry, persistedTarget, persistedTargetPlatform);
      const reason = failureReason(error);
      return result(entry, persistedTarget, persistedTargetPlatform, "unknown", "low", `Adapter request failed: ${error.name}: ${error.message}`, {
        adapter: persistedTargetPlatform,
        error: reason,
        reason,
      });
    }
  }

  let resolved;
  const startUrl = persistedFinalUrl || entry.url;
  try {
    resolved = await resolveUrl(startUrl);
  } catch (error) {
    if (isCircuitError(error)) return deferredResult(entry, persistedFinalUrl || entry.url, persistedPlatform || platformFor(entry.url));
    const reason = failureReason(error);
    const failed = result(entry, startUrl, persistedPlatform || platformFor(startUrl), "unknown", "low", `Request failed: ${error.name}: ${error.message}`, {
      adapter: null,
      error: reason,
      reason,
    });
    if (reason === "timeout" || reason === "network_error") {
      const scrapling = await scraplingCheck(entry, startUrl, failed.platform);
      if (scrapling.deferred) return scrapling;
      if (!scrapling.error) return scrapling;
    }
    return failed;
  }

  const { finalUrl: resolvedFinalUrl, chain } = resolved;
  const resolvedPlatform = platformFor(resolvedFinalUrl);
  const recovered = pickRecoveredOfferUrl(chainUrls(chain), resolvedPlatform);
  const finalUrl = recovered && !hasCompleteOfferIdentifiers(resolvedFinalUrl, resolvedPlatform)
    ? recovered
    : resolvedFinalUrl;
  const platform = platformFor(finalUrl) === "generic" ? resolvedPlatform : platformFor(finalUrl);
  if (!triedAdapter || platform !== persistedTargetPlatform || finalUrl !== persistedTarget) {
    try {
      const adapter = await adapterCheck(entry, finalUrl, platform);
      if (adapter) {
        resolved.response?.body?.cancel().catch(() => {});
        return adapter;
      }
    } catch (error) {
      resolved.response?.body?.cancel().catch(() => {});
      if (isCircuitError(error)) return deferredResult(entry, finalUrl, platform);
      const reason = failureReason(error);
      return result(entry, finalUrl, platform, "unknown", "low", `Adapter request failed: ${error.name}: ${error.message}`, {
        adapter: platform,
        error: reason,
        reason,
      });
    }
  }
  const generic = await genericCheck(entry, finalUrl, platform, resolved);
  if (generic.deferred) return generic;
  const blocked = generic.http_status === 401 || generic.http_status === 403 || generic.http_status === 429;
  if ((blocked || generic.tryRendered) && stealthClient) {
    const stealth = await stealthPageCheck(entry, finalUrl, platform, generic.http_status);
    if (stealth && !stealth.error) return stealth;
    if (blocked) return stealth ?? generic;
  }
  if (generic.classification !== "unknown" || !generic.tryRendered) return generic;

  const rendered = await obscuraCheck(entry, finalUrl, platform, generic.http_status);
  if (rendered.deferred) return rendered;
  if (!rendered.error) return rendered;
  if (/http (?:401|403|429)|challenge/i.test(rendered.evidence)) return rendered;
  const scrapling = await scraplingCheck(entry, finalUrl, platform);
  if (scrapling.deferred) return scrapling;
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

function writeCheckpoint(checkpoint) {
  mkdirSync(CHECKPOINT_DIR, { recursive: true });
  const temporaryPath = `${CHECKPOINT_PATH}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(checkpoint, null, 2)}\n`, "utf8");
  renameSync(temporaryPath, CHECKPOINT_PATH);
}

function readCheckpoint(entries) {
  if (!existsSync(CHECKPOINT_PATH)) return null;
  const checkpoint = readJson(path.relative(DATA, CHECKPOINT_PATH));
  if (checkpoint.version !== 1 || !Array.isArray(checkpoint.selected) || !checkpoint.results || typeof checkpoint.results !== "object") {
    throw new Error(`Invalid checkpoint at ${CHECKPOINT_PATH}; inspect or move it before starting another run.`);
  }
  const canonical = new Map(entries.map((entry) => [entry.opportunity_index, entry]));
  for (const entry of checkpoint.selected) {
    const current = canonical.get(entry.opportunity_index);
    if (!current || current.fingerprint !== entry.fingerprint || current.url !== entry.url) {
      throw new Error(`Checkpoint no longer matches opportunity ${entry.opportunity_index}; refusing to resume.`);
    }
  }
  return checkpoint;
}

function acquireRunLock() {
  mkdirSync(CHECKPOINT_DIR, { recursive: true });
  try {
    const fd = openSync(LOCK_PATH, "wx");
    writeFileSync(fd, `${JSON.stringify({ pid: process.pid, started_at: now() })}\n`, "utf8");
    return () => {
      closeSync(fd);
      try {
        unlinkSync(LOCK_PATH);
      } catch {
        // A lock removed by an operator should not prevent shutdown.
      }
    };
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    let owner;
    try {
      owner = JSON.parse(readFileSync(LOCK_PATH, "utf8"));
      process.kill(owner.pid, 0);
    } catch (lockError) {
      if (lockError.code === "EPERM") throw new Error(`Live-status run is locked by PID ${owner?.pid ?? "unknown"}.`);
      try {
        unlinkSync(LOCK_PATH);
      } catch {
        throw new Error(`Cannot clear stale live-status lock at ${LOCK_PATH}.`);
      }
      return acquireRunLock();
    }
    throw new Error(`Live-status run is already active (PID ${owner?.pid ?? "unknown"}). Refusing to overlap.`);
  }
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
    basis: item.basis ?? null,
    evidence: item.evidence,
    checked_at: item.checked_at,
    final_url: item.final_url,
    platform: item.platform,
    adapter: item.adapter ?? null,
    api_url: item.api_url ?? null,
    http_status: item.http_status ?? null,
    error: item.error ?? null,
    reason: item.reason ?? null,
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
    reason: item.reason ?? null,
  };
}

export function mergeOverlay(results, deferredCount = 0, deps = {}) {
  const read = deps.readJson ?? readJson;
  const write = deps.writeJson ?? writeJson;
  let overlay = { entries: {} };
  for (const name of [OUTPUT_OVERLAY_NAME, BASELINE_OVERLAY_NAME]) {
    try {
      overlay = read(name);
      break;
    } catch {
      // Fall back to the baseline until the new overlay file exists.
    }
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
    last_run_deferred: deferredCount,
    last_run_preserved: preserved,
  };
  write(OUTPUT_OVERLAY_NAME, {
    generated_at: now(),
    note: "Point-in-time public page/ATS observations keyed by opportunity_index. A failed or unknown attempt does not overwrite a stronger prior observation; prior evidence is kept and the attempt is stored as last_attempt.",
    method: "Resolve redirects; official ATS APIs classify open/closed; generic HTML uses explicit closure text or matching JSON-LD validThrough, never open wording alone.",
    summary,
    entries,
  });
  return summary;
}

async function main() {
  const releaseLock = acquireRunLock();
  try {
    const entries = await buildUrlMap();
    if (RESOLVE_URLS_ONLY) return;
    const overlay = (() => {
      try {
        return readJson(OUTPUT_OVERLAY_NAME);
      } catch {
        return readJson(BASELINE_OVERLAY_NAME);
      }
    })();
    let checkpoint = readCheckpoint(entries);
    if (checkpoint) {
      console.log(`Resuming checkpoint from ${checkpoint.started_at}; ${Object.keys(checkpoint.results).length}/${checkpoint.selected.length} completed.`);
    } else {
      const selected = selectBatch(entries, overlay.entries ?? {}, REQUESTED_LIMIT, Date.now(), ALL);
      checkpoint = { version: 1, started_at: now(), selected, results: {} };
      writeCheckpoint(checkpoint);
    }
    const remaining = checkpoint.selected.filter((entry) => !Object.hasOwn(checkpoint.results, String(entry.opportunity_index)));
    console.log(`Checking ${remaining.length} remaining URL${remaining.length === 1 ? "" : "s"} with concurrency ${CONCURRENCY}; Workday delay ${WORKDAY_DELAY_MS / 1000}s...`);
    await mapLimit(remaining, CONCURRENCY, async (entry, index) => {
      const item = await checkEntry(entry);
      checkpoint.results[String(item.opportunity_index)] = item;
      writeCheckpoint(checkpoint);
      const completed = Object.keys(checkpoint.results).length;
      if ((index + 1) % 10 === 0 || index + 1 === remaining.length) {
        console.log(`  checkpoint ${completed}/${checkpoint.selected.length}: ${item.deferred ? "deferred" : item.classification} ${item.final_url}`);
      }
      return item;
    });
    const attempted = Object.values(checkpoint.results);
    const deferred = attempted.filter((item) => item.deferred);
    const results = attempted.filter((item) => !item.deferred);

    const summary = summarize(results);
    summary.deferred = deferred.length;
    const inventory = {
      generated_at: now(),
      sample_size: results.length,
      note: "Final destination hosts observed in this run; not a judgment of whether a listing is open.",
      platforms: platformInventory(results),
    };
    const isPilot = !ALL && checkpoint.selected.length < entries.length;
    const outputName = isPilot ? "live-status-pilot.json" : "live-status.json";
    writeJson("platform-inventory.json", inventory);
    writeJson(outputName, {
      generated_at: now(),
      mode: isPilot ? "pilot" : "full",
      sample_size: results.length,
      deferred_count: deferred.length,
      deferred_indices: deferred.map((item) => item.opportunity_index),
      total_with_url: entries.length,
      method: "Resolve redirects; official ATS APIs classify open/closed; generic HTML uses explicit closure text or matching JSON-LD validThrough, never open wording alone.",
      summary,
      results,
    });
    const overlaySummary = mergeOverlay(results, deferred.length);
    console.log(`Wrote ${outputName}: ${JSON.stringify(summary)}`);
    if (deferred.length) console.log(`Deferred ${deferred.length} Workday entries with the circuit open; prior retry schedules were left unchanged.`);
    console.log(`Overlay: ${JSON.stringify(overlaySummary)}`);
    console.log(`Platforms: ${inventory.platforms.map((p) => `${p.platform}=${p.count}`).join(", ")}`);
    unlinkSync(CHECKPOINT_PATH);
  } finally {
    stealthClient?.close();
    releaseLock();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
