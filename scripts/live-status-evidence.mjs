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

// Page-level wording that explicitly says the current requisition is gone,
// even when the error page no longer repeats the job title.
const PAGE_CLOSED_PHRASES = [
  "this posting is no longer available",
  "this job has moved or is no longer available",
  "this job cannot be viewed at this time",
  "has either been deleted or is no longer available",
  "this job is no longer available",
  "job posting is no longer available",
  "job not available",
];

const OPEN_PHRASES = [
  "applications are now open",
  "applications are open",
  "now accepting applications",
  "currently accepting applications",
  "application is open",
];

const STOP_WORDS = new Set(["and", "the", "for", "with", "from", "this", "that"]);

export function visibleText(html) {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function roleName(name) {
  const parts = String(name).split(/\s+[—–]\s+/);
  const role = parts.length > 1 ? parts[1] : parts[0];
  return role.replace(/\([^)]*\)/g, " ").replace(/\+?\d+\s+more\b/gi, " ");
}

function tokenize(value) {
  return (value.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).filter((token) => !STOP_WORDS.has(token));
}

function normalizedWordSet(text) {
  return new Set((text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).map((word) => (word.length > 4 && word.endsWith("s") ? word.slice(0, -1) : word)));
}

export function listingMatches(text, name) {
  const tokens = tokenize(roleName(name));
  if (!tokens.length) return false;
  const words = normalizedWordSet(text);
  const matched = tokens.filter((token) => {
    const normalized = token.length > 4 && token.endsWith("s") ? token.slice(0, -1) : token;
    return words.has(normalized);
  }).length;
  return matched / tokens.length >= 0.6;
}

function listingYears(name) {
  return [...new Set(String(name).match(/\b20\d{2}\b/g) ?? [])];
}

export function hasListingYear(text, name) {
  const years = listingYears(name);
  return years.length === 0 || years.every((year) => text.includes(year));
}

export function httpStatusReason(status) {
  if (status === 429) return "rate_limited";
  if (status === 401 || status === 403 || status === 422) return "blocked";
  if (status === 404 || status === 410) return "dead_link";
  if (status === 504) return "timeout";
  if (status >= 500) return "maintenance";
  return "no_signal";
}

function collectJobPostings(value, output) {
  if (Array.isArray(value)) {
    for (const item of value) collectJobPostings(item, output);
    return;
  }
  if (!value || typeof value !== "object") return;
  const types = Array.isArray(value["@type"]) ? value["@type"] : [value["@type"]];
  if (types.some((type) => typeof type === "string" && type.toLowerCase() === "jobposting")) {
    output.push(value);
  }
  if (value["@graph"]) collectJobPostings(value["@graph"], output);
}

function jobPostingsFromHtml(html) {
  const output = [];
  const scripts = html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
  for (const match of scripts) {
    try {
      collectJobPostings(JSON.parse(match[1].trim()), output);
    } catch {
      // Ignore malformed structured data on the page.
    }
  }
  return output;
}

function parseValidThrough(value) {
  if (typeof value !== "string" || !value.trim()) return Number.NaN;
  const trimmed = value.trim();
  const hasZone = /(?:Z|[+-]\d\d:?\d\d)$/i.test(trimmed);
  return Date.parse(hasZone || /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : `${trimmed}Z`);
}

export function classifyJobPostingJsonLd(html, name, now = Date.now()) {
  for (const job of jobPostingsFromHtml(html)) {
    const title = typeof job.title === "string" ? job.title : "";
    if (!title || !listingMatches(title, name)) continue;
    const raw = job.validThrough ?? job.expirationDate;
    const expiresAt = parseValidThrough(raw);
    if (!Number.isFinite(expiresAt)) continue;
    const expired = expiresAt < now;
    return {
      classification: expired ? "closed" : "open",
      confidence: "medium",
      evidence: `JSON-LD JobPosting "${title}" has validThrough ${raw} (${expired ? "past" : "future"}).`,
      reason: "json_ld_valid_through",
    };
  }
  return null;
}

export function classifyRetrievedPage(html, name, httpStatus, now = Date.now()) {
  if (
    httpStatus === 401
    || httpStatus === 403
    || httpStatus === 422
    || httpStatus === 429
    || httpStatus >= 500
  ) {
    return {
      classification: "unknown",
      confidence: "low",
      evidence: `HTTP ${httpStatus} is an access or server failure, not a status signal.`,
      reason: httpStatusReason(httpStatus),
    };
  }
  const text = visibleText(html);
  const pageClosed = PAGE_CLOSED_PHRASES.find((phrase) => text.includes(phrase));
  if (pageClosed) {
    return {
      classification: "closed",
      confidence: "medium",
      evidence: `Page contains explicit closure wording "${pageClosed}".`,
      reason: "closed_text",
    };
  }
  if (httpStatus === 410) {
    return {
      classification: "closed",
      confidence: "high",
      evidence: "Page returned HTTP 410 Gone; the offer URL is permanently unavailable.",
      reason: "http_gone",
    };
  }
  if (listingMatches(text, name)) {
    const closed = CLOSED_PHRASES.find((phrase) => text.includes(phrase));
    if (closed) {
      return {
        classification: "closed",
        confidence: "medium",
        evidence: `Matching listing page contains "${closed}".`,
        reason: "closed_text",
      };
    }
  }
  const structured = classifyJobPostingJsonLd(html, name, now);
  if (structured) return structured;
  if (!listingMatches(text, name)) {
    return {
      classification: "unknown",
      confidence: "low",
      evidence: "The listing name could not be matched on the retrieved page.",
      reason: "no_signal",
    };
  }
  const open = OPEN_PHRASES.find((phrase) => text.includes(phrase));
  if (open && httpStatus >= 200 && httpStatus < 400) {
    if (!hasListingYear(text, name)) {
      return {
        classification: "unknown",
        confidence: "low",
        evidence: `Open wording "${open}" was found but the listing year is not present on the page.`,
        reason: "no_signal",
      };
    }
    return {
      classification: "open",
      confidence: "medium",
      evidence: `Matching listing page contains "${open}".`,
      reason: "open_text",
    };
  }
  return {
    classification: "unknown",
    confidence: "low",
    evidence: "No explicit open or closed wording was found for the matching listing.",
    reason: "no_signal",
  };
}
