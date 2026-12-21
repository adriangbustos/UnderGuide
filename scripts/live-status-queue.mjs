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
const ADAPTER_PLATFORMS = new Set(["greenhouse", "lever", "ashby", "workable", "smartrecruiters", "workday", "amazon", "oracle", "ultipro"]);

function hostOf(entry, overlay) {
  try {
    return new URL(entry.final_url || overlay?.final_url || entry.url).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return `unknown-${entry.opportunity_index}`;
  }
}

function adapterRank(entry, overlay) {
  const platform = String(overlay?.platform || entry.platform || "generic").toLowerCase();
  return ADAPTER_PLATFORMS.has(platform) ? 0 : 1;
}

function lastAttempt(entry, overlay) {
  const attempts = [overlay?.checked_at, overlay?.last_attempt?.checked_at]
    .map((value) => Date.parse(value ?? ""))
    .filter(Number.isFinite);
  return attempts.length ? Math.max(...attempts) : null;
}

function latestObservation(overlay) {
  const last = overlay?.last_attempt;
  if (!last) return overlay;
  const mainAt = Date.parse(overlay?.checked_at ?? "");
  const lastAt = Date.parse(last.checked_at ?? "");
  return Number.isFinite(lastAt) && (!Number.isFinite(mainAt) || lastAt >= mainAt) ? last : overlay;
}

function retryDelay(overlay) {
  const reason = latestObservation(overlay)?.reason;
  return RETRY_DAYS[reason] ?? UNKNOWN_TTL_DAYS;
}

function candidatePriority(entry, overlay, now) {
  const rank = adapterRank(entry, overlay);
  if (!overlay || overlay.fingerprint !== entry.fingerprint || overlay.url !== entry.url) return [0, rank, 0];

  const checkedAt = lastAttempt(entry, overlay);
  if (overlay.classification === "unknown") {
    if (checkedAt === null || now - checkedAt < retryDelay(overlay) * DAY_MS) return null;
    return [1, rank, checkedAt];
  }

  const confirmedAt = Date.parse(overlay.checked_at ?? "");
  if (overlay.classification === "open" && Number.isFinite(confirmedAt) && now - confirmedAt >= OPEN_TTL_DAYS * DAY_MS) {
    if (overlay.last_attempt && now - checkedAt < retryDelay(overlay) * DAY_MS) return null;
    return [2, rank, confirmedAt];
  }
  if (overlay.classification === "closed" && Number.isFinite(confirmedAt) && now - confirmedAt >= CLOSED_TTL_DAYS * DAY_MS) {
    if (overlay.last_attempt && now - checkedAt < retryDelay(overlay) * DAY_MS) return null;
    return [3, rank, confirmedAt];
  }
  return null;
}

function compareCandidates(a, b) {
  return (
    a.priority[0] - b.priority[0] ||
    a.priority[1] - b.priority[1] ||
    a.priority[2] - b.priority[2] ||
    a.entry.opportunity_index - b.entry.opportunity_index
  );
}

function spreadByHost(candidates, overlayByIndex, limit) {
  const groups = new Map();
  for (const candidate of candidates) {
    const key = hostOf(candidate.entry, overlayByIndex.get(String(candidate.entry.opportunity_index)));
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(candidate);
  }

  const hosts = [...groups.keys()].sort((a, b) => compareCandidates(groups.get(a)[0], groups.get(b)[0]) || a.localeCompare(b));
  const selected = [];
  let hostIndex = 0;
  while (selected.length < limit && hosts.length) {
    const host = hosts[hostIndex];
    const candidate = groups.get(host).shift();
    if (candidate) selected.push(candidate.entry);
    if (!groups.get(host).length) hosts.splice(hostIndex, 1);
    else hostIndex += 1;
    if (hostIndex >= hosts.length) hostIndex = 0;
  }
  return selected;
}

function pickTiers(candidates, tiers, limit, overlayByIndex) {
  const selected = [];
  for (const tier of tiers) {
    if (selected.length >= limit) break;
    const tierCandidates = candidates.filter((candidate) => candidate.priority[0] === tier);
    selected.push(...spreadByHost(tierCandidates, overlayByIndex, limit - selected.length));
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
    .sort(compareCandidates);

  const unseen = candidates.filter((candidate) => candidate.priority[0] === 0);
  const retries = candidates.filter((candidate) => candidate.priority[0] > 0);
  const reserve = Math.floor(limit * 0.25);
  const retryLimit = Math.min(retries.length, Math.max(reserve, limit - unseen.length));
  const unseenLimit = limit - retryLimit;

  const unseenSelected = spreadByHost(unseen, overlayByIndex, unseenLimit);
  const retrySelected = pickTiers(retries, [1, 2, 3], retryLimit, overlayByIndex);
  return [...unseenSelected, ...retrySelected];
}
