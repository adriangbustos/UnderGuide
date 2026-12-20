import { TYPE_ORDER, dateCoverage, liveCoverage, opportunities } from "@/lib/opportunity-data";

const careers = [...new Set(opportunities.flatMap((item) => item.career))]
  .filter(Boolean)
  .sort((a, b) => a.localeCompare(b));

const STATUS_RANK = { open: 0, unknown: 1, mixed: 1, closed: 2 } as const;

function byDate(a: number | null, b: number | null, direction: number) {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return direction * (a - b);
}

export function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const query = (params.get("q") ?? "").trim().toLocaleLowerCase();
  const careerFilters = params.getAll("career").map((value) => value.trim()).filter(Boolean);
  const eligibilityFilters = params.getAll("eligibility").map((value) => value.trim().toLocaleLowerCase()).filter(Boolean);
  const typeFilters = params.getAll("type").map((value) => value.trim()).filter(Boolean);
  const sort = params.get("sort") ?? "";
  const direction = params.get("order") === "desc" ? -1 : 1;
  const offset = Math.max(0, Number.parseInt(params.get("offset") ?? "0", 10) || 0);
  const requestedLimit = Number.parseInt(params.get("limit") ?? "40", 10) || 40;
  const limit = Math.min(100, Math.max(1, requestedLimit));

  function matchesFilters(item: (typeof opportunities)[number], includeType: boolean) {
    if (careerFilters.length && !careerFilters.some((filter) => item.career.includes(filter))) return false;
    if (includeType && typeFilters.length && !typeFilters.some((filter) => item.types.includes(filter))) return false;
    if (eligibilityFilters.length && !eligibilityFilters.some((filter) => item.tags.some((tag) => tag.toLowerCase() === filter))) return false;
    if (!query) return true;
    return [
      item.name,
      item.description,
      item.location,
      item.dates_approx,
      item.status,
      item.source,
      ...item.tags,
      ...item.career,
    ].some((field) => field.toLocaleLowerCase().includes(query));
  }

  // Type counts follow search, career, and class year; keep every type visible while one is selected.
  const facetBase = opportunities.filter((item) => matchesFilters(item, false));
  const filtered = opportunities.filter((item) => matchesFilters(item, true));
  const typeFacets = TYPE_ORDER.map((name) => ({
    name,
    count: facetBase.filter((item) => item.types.includes(name)).length,
  }));

  // Sorts read only source-stated status and dates; listings without a date stay last in either direction.
  const sorted = [...filtered];
  if (sort === "open") sorted.sort((a, b) => direction * (STATUS_RANK[a.statusKind] - STATUS_RANK[b.statusKind]));
  else if (sort === "closing") sorted.sort((a, b) => byDate(a.deadline, b.deadline, direction));
  else if (sort === "opening") sorted.sort((a, b) => byDate(a.opening, b.opening, direction));
  else if (sort === "faang") sorted.sort((a, b) => direction * (Number(b.faang) - Number(a.faang)));
  else if (direction === -1) sorted.reverse();

  return Response.json({
    total: filtered.length,
    opportunities: sorted.slice(offset, offset + limit),
    careers,
    types: typeFacets,
    dateCoverage,
    liveCoverage,
    offset,
    limit,
  });
}
