import { readFileSync } from "node:fs";
import path from "node:path";

const DATA_DIR = path.join(process.cwd(), "..", "data");

function readDataJson<T>(name: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path.join(DATA_DIR, name), "utf8")) as T;
  } catch {
    return fallback;
  }
}

// Read at runtime: the dataset lives outside the Next.js root, which Turbopack won't resolve on import.
const dataset: Omit<
  OpportunityRecord,
  "id" | "types" | "statusKind" | "faang" | "deadline" | "opening" | "resolved_url" | "liveCheck"
>[] = JSON.parse(readFileSync(path.join(DATA_DIR, "opportunities.json"), "utf8"));

type UrlMapFile = {
  entries?: { opportunity_index: number; url: string }[];
};

type LiveOverlayEntry = {
  name: string;
  source: string;
  classification: "open" | "closed" | "unknown";
  checked_at: string;
  confidence: string;
  evidence: string;
  error: string | null;
};

type LiveOverlayFile = {
  entries?: Record<string, LiveOverlayEntry>;
};

const urlByIndex = new Map(
  (readDataJson<UrlMapFile>("url_map.json", {}).entries ?? []).map((entry) => [entry.opportunity_index, entry.url]),
);
const overlayEntries = readDataJson<LiveOverlayFile>("live_status_overlay.json", {}).entries ?? {};

export type LiveCheck = {
  classification: "open" | "closed" | "unknown";
  checked_at: string;
  confidence: string;
  evidence: string;
  error: string | null;
};

export const TYPE_ORDER = ["Internship", "Research", "Fellowship", "Externship", "Conference", "Job", "Other"] as const;

export type OpportunityRecord = {
  id: number;
  name: string;
  description: string;
  tags: string[];
  dates_approx: string;
  location: string;
  source_url: string;
  resolved_url: string;
  status: string;
  source: string;
  career: string[];
  // Derived from source text only; never treated as verified.
  types: string[];
  statusKind: "open" | "closed" | "mixed" | "unknown";
  faang: boolean;
  deadline: number | null;
  opening: number | null;
  // Separate point-in-time public check; source-list status is never overwritten.
  liveCheck: LiveCheck | null;
};

export type LiveCoverage = { checked: number; open: number; closed: number; unknown: number };

export type OpportunityResults = {
  total: number;
  opportunities: OpportunityRecord[];
  careers: string[];
  types: { name: string; count: number }[];
  dateCoverage: { deadlines: number; openings: number };
  liveCoverage: LiveCoverage;
  offset: number;
  limit: number;
};

function deriveTypes(record: Pick<OpportunityRecord, "name" | "description" | "tags">) {
  const name = record.name.toLowerCase();
  const details = `${name} ${record.description.toLowerCase()}`;
  const tags = record.tags.map((tag) => tag.toLowerCase());
  const types: string[] = [];
  if (tags.some((tag) => /internship|winternship|pre-internship|co-op/.test(tag)) || /\bintern(ship)?s?\b/.test(name)) types.push("Internship");
  if (tags.includes("research") || /\bresearch\b/.test(name)) types.push("Research");
  if (tags.includes("fellowship") || /fellowship/.test(name)) types.push("Fellowship");
  if (tags.includes("externship") || /\bextern\b/.test(name)) types.push("Externship");
  if (/conference|symposium|summit/.test(details)) types.push("Conference");
  if (/\bjob\b|employment|full-time|part-time/.test(`${details} ${tags.join(" ")}`)) types.push("Job");
  return types.length ? types : ["Other"];
}

function deriveStatusKind(status: string): OpportunityRecord["statusKind"] {
  const closed = /closed/i.test(status);
  const open = /open|rolling|year-round|until/i.test(status);
  const hedged = !status.trim() || /not confirmed|unknown|not stated|outdated|waitlist|\?/i.test(status);
  if (closed && open) return "mixed";
  if (hedged) return "unknown";
  if (closed) return "closed";
  if (open) return "open";
  return "unknown";
}

function parseStatedDate(text: string, pattern: RegExp) {
  const match = pattern.exec(text);
  const parsed = match ? Date.parse(match[1]) : Number.NaN;
  return Number.isNaN(parsed) ? null : parsed;
}

const DEADLINE = /(?:open until|until|closes?|closing|deadline|due|by)\s+([A-Z][a-z]+ \d{1,2},? \d{4})/i;
const OPENING = /\b(?:opens|opening|reopens|applications open)\s+(?:on\s+)?([A-Z][a-z]+ \d{1,2},? \d{4})/i;

export const opportunities: OpportunityRecord[] = dataset.map((record, index) => {
  const overlay = overlayEntries[String(index)];
  const liveCheck =
    overlay && overlay.name === record.name && overlay.source === record.source
      ? {
          classification: overlay.classification,
          checked_at: overlay.checked_at,
          confidence: overlay.confidence,
          evidence: overlay.evidence,
          error: overlay.error ?? null,
        }
      : null;
  return {
    ...record,
    id: index,
    resolved_url: urlByIndex.get(index) ?? record.source_url,
    types: deriveTypes(record),
    statusKind: deriveStatusKind(record.status),
    faang: /^(meta|facebook|amazon|apple|netflix|google|alphabet)\b/i.test(record.name),
    deadline: parseStatedDate(record.status, DEADLINE) ?? parseStatedDate(record.dates_approx, DEADLINE),
    opening: parseStatedDate(record.status, OPENING) ?? parseStatedDate(record.dates_approx, OPENING),
    liveCheck,
  };
});

export const liveCoverage: LiveCoverage = opportunities.reduce(
  (summary, item) => {
    if (!item.liveCheck) return summary;
    summary.checked += 1;
    summary[item.liveCheck.classification] += 1;
    return summary;
  },
  { checked: 0, open: 0, closed: 0, unknown: 0 },
);

export const typeFacets = TYPE_ORDER.map((name) => ({
  name,
  count: opportunities.filter((item) => item.types.includes(name)).length,
}));

export const dateCoverage = {
  deadlines: opportunities.filter((item) => item.deadline !== null).length,
  openings: opportunities.filter((item) => item.opening !== null).length,
};
