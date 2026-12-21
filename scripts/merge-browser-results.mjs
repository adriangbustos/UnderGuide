import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const DATA = path.join(ROOT, "data");
const BATCH_FILE = process.argv[2] ?? "live-status-browser.json";

const readJson = (name) => JSON.parse(readFileSync(path.join(DATA, name), "utf8"));
const writeJson = (name, value) => writeFileSync(path.join(DATA, name), `${JSON.stringify(value, null, 2)}\n`, "utf8");

function isFailedAttempt(item) {
  if (item.error) return true;
  const status = item.http_status;
  return status === 401 || status === 403 || status === 429 || status === 303 || (typeof status === "number" && status >= 500);
}

// Same ranking as live-status.mjs: definitive beats clean unknown, clean unknown beats failed attempt.
function observationRank(item) {
  if (isFailedAttempt(item)) return 1;
  if (item.classification === "open" || item.classification === "closed") return 3;
  return 2;
}

const urlMap = readJson("url_map.json");
const canonicalByIndex = new Map(urlMap.entries.map((entry) => [entry.opportunity_index, entry]));
const batch = readJson(BATCH_FILE);
if (!Array.isArray(batch.results) || batch.results.length === 0) throw new Error(`${BATCH_FILE} has no results`);

const overlay = readJson("live_status_overlay.json");
const entries = { ...(overlay.entries ?? {}) };
let applied = 0;
let preserved = 0;

for (const item of batch.results) {
  const canonical = canonicalByIndex.get(item.opportunity_index);
  if (!canonical) throw new Error(`opportunity_index ${item.opportunity_index} is not in url_map.json`);
  if (canonical.fingerprint !== item.fingerprint || canonical.url !== item.url) {
    throw new Error(`opportunity_index ${item.opportunity_index} does not match url_map.json`);
  }
  if (canonical.name !== item.name || canonical.source !== item.source) {
    throw new Error(`opportunity_index ${item.opportunity_index} name/source mismatch`);
  }
  if (!["open", "closed", "unknown"].includes(item.classification)) {
    throw new Error(`opportunity_index ${item.opportunity_index} has invalid classification`);
  }
  const next = {
    opportunity_index: item.opportunity_index,
    fingerprint: canonical.fingerprint,
    name: canonical.name,
    source: canonical.source,
    source_status: canonical.status,
    url: canonical.url,
    url_origin: canonical.url_origin,
    classification: item.classification,
    confidence: item.confidence,
    evidence: item.evidence,
    checked_at: item.checked_at,
    final_url: item.final_url,
    platform: item.platform,
    adapter: item.adapter ?? "browser",
    api_url: item.api_url ?? null,
    http_status: item.http_status ?? null,
    error: item.error ?? null,
    reason: item.reason ?? null,
  };
  const key = String(item.opportunity_index);
  const previous = entries[key];
  if (!previous || previous.fingerprint !== next.fingerprint || previous.url !== next.url) {
    entries[key] = next;
    applied += 1;
    continue;
  }
  if (observationRank(next) >= observationRank(previous)) {
    entries[key] = next;
    applied += 1;
  } else {
    entries[key] = {
      ...previous,
      last_attempt: {
        checked_at: next.checked_at,
        classification: next.classification,
        confidence: next.confidence,
        evidence: next.evidence,
        http_status: next.http_status,
        error: next.error,
        reason: next.reason,
      },
    };
    preserved += 1;
  }
}

const values = Object.values(entries);
const counts = { open: 0, closed: 0, unknown: 0 };
for (const entry of values) counts[entry.classification] = (counts[entry.classification] ?? 0) + 1;

const summary = {
  ...(overlay.summary ?? {}),
  entries: values.length,
  ...counts,
  last_browser_checked: batch.results.length,
  last_browser_preserved: preserved,
};

writeJson("live_status_overlay.json", {
  generated_at: new Date().toISOString(),
  note: "Point-in-time public page/ATS/browser observations keyed by opportunity_index. A failed or unknown attempt does not overwrite a stronger prior observation; prior evidence is kept and the attempt is stored as last_attempt.",
  method: "Resolve redirects; official ATS APIs classify open/closed; generic HTML only classifies closed on explicit closure text; interactive browser observations only classify open/closed on explicit page text or a clear status badge.",
  summary,
  entries,
});

console.log(JSON.stringify({ applied, preserved, summary }));
