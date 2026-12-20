const RETRY_DAYS = {
  rate_limited: 2,
  timeout: 2,
  network_error: 3,
  blocked: 7,
  maintenance: 7,
  no_signal: 14,
  generic_page: 14,
  dead_link: 30,
};

const OPEN_TTL_DAYS = 7;
const CLOSED_TTL_DAYS = 30;
const UNKNOWN_TTL_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

function hostOf(entry, overlay) {
  try {
    return new URL(overlay?.final_url || entry.url).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return `unknown-${entry.opportunity_index}`;
  }
}

function lastAttempt(entry, overlay) {
  const attempts = [overlay?.checked_at, overlay?.last_attempt?.checked_at]
    .map((value) => Date.parse(value ?? ""))
    .filter(Number.isFinite);
  return attempts.length ? Math.max(...attempts) : null;
}

function retryDelay(overlay) {
  const text = `${overlay?.evidence ?? ""} ${overlay?.error ?? ""} ${overlay?.last_attempt?.evidence ?? ""} ${overlay?.last_attempt?.error ?? ""}`.toLowerCase();
  if (/429|rate.?limit/.test(text)) return RETRY_DAYS.rate_limited;
  if (/403|blocked|challenge/.test(text)) return RETRY_DAYS.blocked;
  if (/maintenance/.test(text)) return RETRY_DAYS.maintenance;
  if (/timeout|504/.test(text)) return RETRY_DAYS.timeout;
  if (/network_error|network error/.test(text)) return RETRY_DAYS.network_error;
  if (/404|410|dead.?link/.test(text)) return RETRY_DAYS.dead_link;
  if (/generic|careers page/.test(text)) return RETRY_DAYS.generic_page;
  return UNKNOWN_TTL_DAYS;
}

function candidatePriority(entry, overlay, now) {
  if (!overlay || overlay.fingerprint !== entry.fingerprint || overlay.url !== entry.url) return [0, 0];

  const checkedAt = lastAttempt(entry, overlay);
  if (overlay.classification === "unknown") {
    if (checkedAt === null || now - checkedAt < retryDelay(overlay) * DAY_MS) return null;
    return [1, checkedAt];
  }

  const confirmedAt = Date.parse(overlay.checked_at ?? "");
  if (overlay.classification === "open" && Number.isFinite(confirmedAt) && now - confirmedAt >= OPEN_TTL_DAYS * DAY_MS) {
    if (overlay.last_attempt && now - checkedAt < retryDelay(overlay) * DAY_MS) return null;
    return [2, confirmedAt];
  }
  if (overlay.classification === "closed" && Number.isFinite(confirmedAt) && now - confirmedAt >= CLOSED_TTL_DAYS * DAY_MS) {
    if (overlay.last_attempt && now - checkedAt < retryDelay(overlay) * DAY_MS) return null;
    return [3, confirmedAt];
  }
  return null;
}

function spreadByHost(candidates, overlayByIndex, limit) {
  const groups = new Map();
  for (const candidate of candidates) {
    const key = hostOf(candidate.entry, overlayByIndex.get(String(candidate.entry.opportunity_index)));
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(candidate);
  }

  const hosts = [...groups.keys()].sort();
  const selected = [];
  while (selected.length < limit && hosts.length) {
    for (let index = hosts.length - 1; index >= 0; index -= 1) {
      const candidate = groups.get(hosts[index]).shift();
      if (!candidate) hosts.splice(index, 1);
      else selected.push(candidate.entry);
    }
  }
  return selected;
}

export function selectBatch(entries, overlayEntries, limit, now = Date.now(), includeAll = false) {
  const overlayByIndex = overlayEntries instanceof Map
    ? overlayEntries
    : new Map(Object.entries(overlayEntries ?? {}));
  if (includeAll) return entries;

  const candidates = entries
    .map((entry) => ({
      entry,
      priority: candidatePriority(entry, overlayByIndex.get(String(entry.opportunity_index)), now),
    }))
    .filter((candidate) => candidate.priority)
    .sort((a, b) =>
      a.priority[0] - b.priority[0] ||
      a.priority[1] - b.priority[1] ||
      a.entry.opportunity_index - b.entry.opportunity_index,
    );

  const selected = [];
  for (let tier = 0; tier <= 3 && selected.length < limit; tier += 1) {
    const tierCandidates = candidates.filter((candidate) => candidate.priority[0] === tier);
    selected.push(...spreadByHost(tierCandidates, overlayByIndex, limit - selected.length));
  }
  return selected;
}
