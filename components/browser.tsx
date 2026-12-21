"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { CircleAlert, CircleCheck, CircleHelp, Lock } from "lucide-react";
import type { LiveCheck, OpportunityRecord, OpportunityResults } from "@/lib/opportunity-data";

const PAGE_SIZE = 40;

export function Browser() {
  const [query, setQuery] = useState("");
  const [careers, setCareers] = useState<string[]>([]);
  const [eligibilities, setEligibilities] = useState<string[]>([]);
  const [types, setTypes] = useState<string[]>([]);
  const [sort, setSort] = useState("");
  const [order, setOrder] = useState("asc");
  const [results, setResults] = useState<OpportunityResults | null>(null);
  const [selected, setSelected] = useState<OpportunityRecord | null>(null);
  const [page, setPage] = useState(0);
  const [reload, setReload] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const resultsRef = useRef<HTMLElement>(null);
  const detailRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setLoading(true);
      setError("");
      try {
        const params = new URLSearchParams({
          q: query.trim(),
          sort,
          order,
          offset: String(page * PAGE_SIZE),
          limit: String(PAGE_SIZE),
        });
        for (const value of careers) params.append("career", value);
        for (const value of eligibilities) params.append("eligibility", value);
        for (const value of types) params.append("type", value);
        const response = await fetch(`/api/opportunities?${params}`, {
          signal: controller.signal,
        });
        if (!response.ok) throw new Error("Could not load opportunities.");
        const next = (await response.json()) as OpportunityResults;
        setResults((current) =>
          page === 0 || !current
            ? next
            : { ...next, opportunities: [...current.opportunities, ...next.opportunities] },
        );
        setSelected((current) => {
          if (page > 0) return current;
          return current && next.opportunities.some((item) => item.id === current.id)
            ? current
            : next.opportunities[0] ?? null;
        });
      } catch (cause) {
        if (!controller.signal.aborted) {
          setError(cause instanceof Error ? cause.message : "Could not load opportunities.");
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, query ? 180 : 0);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query, careers, eligibilities, types, sort, order, page, reload]);

  function updateFilter(setter: (value: string) => void, value: string) {
    setPage(0);
    setter(value);
  }

  function toggleFilter(value: string, active: string[], setActive: (next: string[]) => void) {
    setPage(0);
    setActive(active.includes(value) ? active.filter((item) => item !== value) : [...active, value]);
  }

  function selectOpportunity(item: OpportunityRecord) {
    setSelected(item);
    if (window.matchMedia("(max-width: 899px)").matches) {
      window.setTimeout(() => detailRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 0);
    }
  }

  return (
    <>
      <header className="site-header">
        <Link className="wordmark" href="/" aria-label="UnderGuide home">
          UnderGuide
        </Link>
        <nav aria-label="Main navigation">
          <a className="nav-active" href="#opportunities">Explore</a>
          <a href="#data-notes">About the data</a>
          <a href="https://github.com/adriangbustos/UnderGuide/issues/new" target="_blank" rel="noreferrer">Contribute</a>
        </nav>
      </header>

      <section className="search-band">
        <div className="search-heading">
          <div>
            <h1>Find your next opportunity.</h1>
            <p>Search across every source. Details and eligibility are not independently verified.</p>
          </div>
          <span className="record-total">{results ? `${results.total.toLocaleString()} listings` : "Loading listings"}</span>
        </div>
        <label className="search-box">
          <span className="sr-only">Search opportunities</span>
          <SearchIcon />
          <input
            type="search"
            value={query}
            onChange={(event) => updateFilter(setQuery, event.target.value)}
            placeholder="Search roles, organizations, careers, or locations"
          />
          {query && <button type="button" className="clear-search" onClick={() => updateFilter(setQuery, "")}>Clear</button>}
        </label>
      </section>

      <main id="opportunities" className="workspace">
        <aside className="filter-rail" aria-label="Opportunity filters">
          <div className="rail-title-row">
            <h2>Refine results</h2>
            {(careers.length > 0 || eligibilities.length > 0 || types.length > 0) && (
              <button className="text-button" onClick={() => {
                setCareers([]); setEligibilities([]); setTypes([]); setPage(0);
              }}>Clear</button>
            )}
          </div>
          <FilterGroup label="Type">
            {results?.types.map((item) => (
              <CheckOption
                key={item.name}
                checked={types.includes(item.name)}
                onChange={() => toggleFilter(item.name, types, setTypes)}
              >
                {item.name} ({item.count.toLocaleString()})
              </CheckOption>
            ))}
            <p className="filter-note">Derived from source tags and titles; not a guarantee.</p>
          </FilterGroup>
          <FilterGroup label="Career">
            {results?.careers.map((item) => (
              <CheckOption
                key={item}
                checked={careers.includes(item)}
                onChange={() => toggleFilter(item, careers, setCareers)}
              >
                {item}
              </CheckOption>
            ))}
          </FilterGroup>
        </aside>

        <section ref={resultsRef} className="results-panel" aria-label="Opportunity results">
          <div className="results-heading">
            <div>
              <h2>All opportunities</h2>
              <p>{results ? `${results.total.toLocaleString()} matching listings` : "Loading source listings"}</p>
            </div>
            <span className="live-status" aria-live="polite">{loading ? "Updating…" : "All sources included"}</span>
            <div className="results-toolbar">
              <label className="sort-field">
                <span>Sort</span>
                <select value={sort} onChange={(event) => updateFilter(setSort, event.target.value)}>
                  <option value="">Default order</option>
                  <option value="open">Open first</option>
                  <option value="closing" disabled={!results?.dateCoverage.deadlines}>Closing soon</option>
                  <option value="opening" disabled={!results?.dateCoverage.openings}>Opening soon</option>
                  <option value="faang">FAANG first</option>
                </select>
              </label>
              <div className="direction-group" role="group" aria-label="Sort direction">
                <button type="button" aria-pressed={order === "asc"} onClick={() => updateFilter(setOrder, "asc")}>Ascending</button>
                <button type="button" aria-pressed={order === "desc"} onClick={() => updateFilter(setOrder, "desc")}>Descending</button>
              </div>
              <div className="toolbar-checks" role="group" aria-label="Class year">
                <span className="toolbar-label">Year</span>
                <div className="check-list">
                  <CheckOption
                    checked={eligibilities.includes("freshman")}
                    onChange={() => toggleFilter("freshman", eligibilities, setEligibilities)}
                  >
                    Freshman
                  </CheckOption>
                  <CheckOption
                    checked={eligibilities.includes("sophomore")}
                    onChange={() => toggleFilter("sophomore", eligibilities, setEligibilities)}
                  >
                    Sophomore
                  </CheckOption>
                </div>
              </div>
              <p className="toolbar-note">
                {results
                  ? `Source-stated deadlines: ${results.dateCoverage.deadlines}; opening dates: ${results.dateCoverage.openings}. Status and dates are not verified.`
                  : "Checking source-stated dates."}
              </p>
            </div>
          </div>

          {error ? (
            <div className="state-message" role="alert">
              <strong>Listings didn’t load.</strong>
              <p>{error}</p>
              <button className="button-dark" onClick={() => setReload((value) => value + 1)}>Try again</button>
            </div>
          ) : !results && loading ? (
            <div className="loading-list" aria-label="Loading opportunities">
              {Array.from({ length: 6 }, (_, index) => <div className="skeleton-row" key={index} />)}
            </div>
          ) : results?.opportunities.length === 0 ? (
            <div className="state-message">
              <strong>No opportunities match these filters.</strong>
              <p>Try a broader search or clear a filter to see more source entries.</p>
              <button className="button-soft" onClick={() => {
                setQuery(""); setCareers([]); setEligibilities([]); setTypes([]); setPage(0);
              }}>Clear filters</button>
            </div>
          ) : (
            <>
              <div className="result-list">
                {results?.opportunities.map((item) => (
                  <button
                    key={item.id}
                    className={`result-row${selected?.id === item.id ? " selected" : ""}`}
                    onClick={() => selectOpportunity(item)}
                    aria-pressed={selected?.id === item.id}
                  >
                    <span className="result-copy">
                      <strong>{item.name || "Untitled opportunity"}</strong>
                      <span className="result-org">{item.types.join(" · ")}{item.career.length ? ` — ${item.career.join(" · ")}` : ""}</span>
                      <span className="result-meta">{item.dates_approx || "Timing not specified"} <span aria-hidden="true">·</span> {item.location || "Location not specified"}</span>
                      <span className="result-eligibility">Eligibility not independently verified</span>
                    </span>
                    <span className="row-chips">
                      {!hasConfirmedLiveStatus(item.liveCheck) && <StatusChip status={item.status} kind={item.statusKind} />}
                      {hasConfirmedLiveStatus(item.liveCheck) && <LiveCheckChip check={item.liveCheck} />}
                    </span>
                  </button>
                ))}
              </div>
              {results && results.opportunities.length < results.total && (
                <button className="load-more" disabled={loading} onClick={() => setPage((value) => value + 1)}>
                  {loading ? "Loading…" : `Load more (${(results.total - results.opportunities.length).toLocaleString()} remaining)`}
                </button>
              )}
            </>
          )}
        </section>

        <aside ref={detailRef} className="detail-panel" aria-label="Selected opportunity details">
          {selected ? (
            <>
              <button className="back-to-results" onClick={() => resultsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })}>← Back to results</button>
              <p className="detail-label">Selected opportunity</p>
              <h2>{selected.name || "Untitled opportunity"}</h2>
              <div className="detail-chips">
                {!hasConfirmedLiveStatus(selected.liveCheck) && <StatusChip status={selected.status} kind={selected.statusKind} detail />}
                {hasConfirmedLiveStatus(selected.liveCheck) && <LiveCheckChip check={selected.liveCheck} detail />}
              </div>
              <p className="detail-description">{selected.description || "No description provided by the source."}</p>
              <dl className="detail-facts">
                <div><dt>Type</dt><dd>{selected.types.join(", ")} (derived from source text, not verified)</dd></div>
                <div><dt>Career</dt><dd>{selected.career.join(", ") || "Not specified"}</dd></div>
                <div><dt>Source status</dt><dd>{selected.status || "Not specified by source"} (source-stated; not verified)</dd></div>
                <div>
                  <dt>Live check</dt>
                  <dd>
                    {selected.liveCheck ? (
                      <>
                        {hasConfirmedLiveStatus(selected.liveCheck)
                          ? liveStatusLabel(selected.liveCheck.classification)
                          : "Not confirmed by live check"} · checked {formatCheckedAt(selected.liveCheck.checked_at)} (confidence: {selected.liveCheck.confidence})
                        <span className="detail-evidence">{selected.liveCheck.evidence}</span>
                      </>
                    ) : "Not checked yet. Source-list status is shown separately above."}
                  </dd>
                </div>
                {(selected.deadline !== null || selected.opening !== null) && (
                  <div>
                    <dt>Dates</dt>
                    <dd>
                      {selected.opening !== null && <span>Opens {formatDate(selected.opening)} (source-stated)</span>}
                      {selected.opening !== null && selected.deadline !== null && " · "}
                      {selected.deadline !== null && <span>Closes {formatDate(selected.deadline)} (source-stated)</span>}
                    </dd>
                  </div>
                )}
                <div><dt>Eligibility</dt><dd>Not independently verified. Confirm class-year and other requirements with the provider.</dd></div>
                <div><dt>Timing</dt><dd>{selected.dates_approx || "Not specified by source"}</dd></div>
                <div><dt>Location</dt><dd>{selected.location || "Not specified by source"}</dd></div>
                <div><dt>Tags</dt><dd>{selected.tags.length ? selected.tags.join(", ") : "None provided"}</dd></div>
                <div><dt>Source list</dt><dd>{selected.source || "Source not identified"}</dd></div>
              </dl>
              {(selected.resolved_url || selected.source_url) && isSafeHttpUrl(selected.resolved_url || selected.source_url) ? (
                <a className="button-dark source-link" href={selected.resolved_url || selected.source_url} target="_blank" rel="noreferrer">
                  View source <ExternalIcon />
                </a>
              ) : <p className="no-link">No source link was provided.</p>}
              <p className="detail-disclaimer">Listings are aggregated from public sources. Confirm current details and eligibility with the provider.</p>
            </>
          ) : <p className="detail-empty">Select a listing to see its details.</p>}
        </aside>
      </main>

      <footer id="data-notes" className="site-footer">
        <p>Community-maintained opportunity directory. Source labels, status, eligibility, and dates are shown as provided and may be incomplete or outdated. Live checks reflect a public page or ATS API at the checked time and are not provider verification.{results?.liveCoverage.checked ? ` ${(results.liveCoverage.open + results.liveCoverage.closed).toLocaleString()} listings have a confirmed live status; ${results.liveCoverage.unknown.toLocaleString()} could not be confirmed.` : ""}</p>
        <div><a href="https://github.com/adriangbustos/UnderGuide" target="_blank" rel="noreferrer">GitHub repository</a><span>·</span><a href="https://github.com/adriangbustos/UnderGuide/issues/new" target="_blank" rel="noreferrer">Suggest an update</a></div>
      </footer>
    </>
  );
}

function formatDate(value: number) {
  return new Date(value).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
}

function formatCheckedAt(value: string) {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed)
    ? "date unavailable"
    : new Date(parsed).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
}

const STATUS_ICONS = {
  open: CircleCheck,
  closed: Lock,
  mixed: CircleAlert,
  unknown: CircleHelp,
} as const;

const LIVE_LABELS = { open: "Open", closed: "Closed", unknown: "Status unknown" } as const;

function hasConfirmedLiveStatus(check: LiveCheck | null): check is LiveCheck & { classification: "open" | "closed" } {
  return check?.classification === "open" || check?.classification === "closed";
}

function liveStatusLabel(classification: LiveCheck["classification"]) {
  return LIVE_LABELS[classification];
}

function StatusChip({ status, kind, detail = false }: { status: string; kind: OpportunityRecord["statusKind"]; detail?: boolean }) {
  const Icon = STATUS_ICONS[kind];
  const label = status ? `Source status: ${status}` : "Source status not specified";
  return (
    <span className={`status-chip status-${kind}${detail ? " detail-status" : ""}`} role="img" aria-label={label} title={label}>
      <Icon aria-hidden="true" />
    </span>
  );
}

function LiveCheckChip({ check, detail = false }: { check: LiveCheck; detail?: boolean }) {
  const Icon = STATUS_ICONS[check.classification];
  const label = `Live status: ${liveStatusLabel(check.classification)} · checked ${formatCheckedAt(check.checked_at)}`;
  return (
    <span className={`status-chip live-chip live-${check.classification}${detail ? " detail-status" : ""}`} role="img" aria-label={label} title={label}>
      <Icon aria-hidden="true" />
    </span>
  );
}

function isSafeHttpUrl(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

function FilterGroup({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="filter-group"><h3>{label}</h3><div className="filter-options">{children}</div></div>;
}

function CheckOption({ checked, onChange, children }: { checked: boolean; onChange: () => void; children: React.ReactNode }) {
  return (
    <label className={`check-option${checked ? " checked" : ""}`}>
      <input type="checkbox" checked={checked} onChange={onChange} />
      <span>{children}</span>
    </label>
  );
}

function SearchIcon() {
  return <svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="10.8" cy="10.8" r="6.3" /><path d="m15.5 15.5 4.2 4.2" /></svg>;
}

function ExternalIcon() {
  return <svg aria-hidden="true" viewBox="0 0 20 20"><path d="M11.5 3.5h5v5M16.3 3.7l-7 7" /><path d="M15.5 11v4.5a1 1 0 0 1-1 1H4.5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1H9" /></svg>;
}
