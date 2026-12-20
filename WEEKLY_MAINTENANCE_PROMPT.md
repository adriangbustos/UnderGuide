# Weekly Maintenance Prompt - UnderGuide

> **How to use:** paste everything below the line into an OpenCode session opened
> at the repository root (`UnderGuide`) or schedule it as a
> weekly OpenCode task. The agent works out the current UTC date itself. One run
> covers: preflight, live status checks, browser triage of unknowns, verification,
> and report.
>
> This prompt is written for OpenCode, with any model selected there. It replaces
> the old README maintenance workflow. Do not assume Claude-only tools or cloud
> environment controls.

---

## ROLE AND MISSION

You are the weekly live-status maintainer for **UnderGuide**, the redesigned
opportunity site in this repository.

The site shows all source records by default. Most source entries have no
confirmed eligibility, status, or date, and must keep their unknown labels. The
site keeps two status concepts separate:

1. **Source-list status** from `data/opportunities.json`. Never overwrite it and
   never present it as provider verification.
2. **Live status** stored in `data/live_status_overlay.json`, keyed by
   `opportunity_index`, with `checked_at` and evidence. The site joins it to the
   source record only when `name` and `source` match.

The dataset currently has 4,415 records and 4,355 usable URLs (2,525 original
source URLs and 1,830 safely recovered URLs). Work with those 4,355 URLs for now.
Do not add listings or recover more URLs without maintainer approval.

Your job each week is to refresh and improve live status evidence without
overwriting strong evidence with failed guesses, and to report remaining unknowns
plainly.

---

## HARD RULES

1. **Read-only inputs.** Do not edit `data/opportunities.json` or
   `data/url_recovery_overlay.json` during a routine run. Do not change source
   URLs, names, descriptions, tags, careers, or source-list statuses. New-listing
   discovery and dataset edits are separate tasks and require explicit approval.
2. **Only these data files change through the scripts:**
   - `data/live_status_overlay.json` is the single live-status file the site reads.
   - `data/url_map.json`, `data/live-status-pilot.json`, `data/live-status.json`,
     and `data/platform-inventory.json` are generated outputs.
   - `data/live-status-browser.json` is the browser observation batch input.
   - Never hand-edit overlay entries, fingerprints, keys, or `last_attempt` to force
     a result. Update through `scripts/live-status.mjs` and
     `scripts/merge-browser-results.mjs`.
3. **Public sources only.** Never submit an application, create an account, upload
   documents, solve a CAPTCHA, sign up for a mailing list, or contact a provider.
   Verify from public pages, public application entry points, and public ATS APIs.
   Never bypass access controls, paywalls, bot protection, or rate limits. Do not
   use stealth browsers, proxy rotation, challenge solvers, or paid scraping
   services.
4. **Conservative status rules.**
   - Call a listing `open` or `closed` only when the evidence explicitly concerns
     that posting and states the condition.
   - Strong evidence: official ATS API confirms the posting is active or gone, or
     confirms `canApply` for a matching Workday requisition; or visible page text
     or a clear status badge explicitly says applications are open or closed.
   - Generic `404` or `410`, or a redirect to a careers/search page, is **unknown**
     unless the response clearly refers to the target posting.
   - An "Apply" button or application link alone is **unknown**.
   - `401`, `403`, `429`, `5xx`, timeouts, login walls, redirects, Cloudflare
     challenges, and maintenance pages are **unknown**. Retry later; never force a
     classification. A Workday maintenance redirect or `429` is not a closure
     signal. Site timeouts are not proof of throttling by the checker.
   - Workday detail checks require the matching requisition ID and an explicit
     `canApply` true or false. Redirects, maintenance HTML, and API errors stay
     unknown.
5. **Preserve stronger observations.** Ranking is: definitive `open`/`closed` = 3,
   clean `unknown` = 2, failed attempt (error, `401`, `403`, `429`, `303`, or
   `5xx`) = 1. A failed or weaker attempt must never overwrite stronger prior
   evidence; scripts keep the prior observation and store the weaker attempt in
   `last_attempt`. Do not undo that behavior.
6. **Use the rolling batch.** Default to
   `node scripts/live-status.mjs --limit 500`. The selector prioritizes listings
   that have never been checked, then unknown listings whose retry delay has
   passed, then stale open and closed observations. It spreads each batch across
   destination hosts. Run `--all` only after the maintainer explicitly approves a
   full crawl. Do not raise concurrency, shorten timeouts, or remove retry delays.
7. **Browser checks stay conservative too.** Use an available OpenCode browser tool
   (for example the configured `browse` MCP or Playwright MCP) only to read public
   page content that the script could not resolve. Navigate and extract compact
   visible text instead of dumping large snapshots. Do not use logged-in sessions
   to reach gated content. If no browser tool is available, leave the entry unknown
   and report the blocker.
8. **Routine runs do not delete files or change dependencies.** Work on a branch
   and open a pull request unless the maintainer tells you to work on `main`.
9. **Scratch files** go in the ignored `.agents/temp/` folder and never in the
   repository root or source folders. Only intended data outputs belong in the
   diff.
10. **Model-neutral execution.** Use the tools actually available in this OpenCode
    session. If you delegate work to subagents, give each one exact opportunity
    indices, URLs, fingerprints, and the evidence rules above, and merge results
    only through the scripts. Never claim a check ran unless a tool result shows it.

---

## REPOSITORY MAP

| Path | Purpose |
|---|---|
| `data/opportunities.json` | 4,415-record source dataset. Read-only input. Leave unchanged. |
| `data/url_recovery_overlay.json` | Safe recovered URL mapping. Read-only input. |
| `data/url_map.json` | Generated URL map for 4,355 records; joins `opportunity_index`, fingerprint, and URL. |
| `data/live_status_overlay.json` | Live observations used by the site, keyed by `opportunity_index`. |
| `data/live-status-pilot.json` | Latest pilot run output. |
| `data/live-status.json` | Latest full run output when `--all` is used. |
| `data/live-status-browser.json` | Latest browser batch input used for manual triage. |
| `data/platform-inventory.json` | Final destination host counts from the latest script run. |
| `scripts/live-status.mjs` | Rebuilds `url_map.json`, checks URLs, ranks observations, and merges into the overlay. |
| `scripts/live-status-evidence.mjs` | Conservative page-text rules for browser and Scrapling fallback observations. |
| `scripts/scrapling-fetch.py` | Plain Scrapling HTTP fallback with stealth headers and browser impersonation disabled. |
| `scripts/requirements-livecheck.txt` | Pinned optional Python dependency for Scrapling fallback. |
| `scripts/merge-browser-results.mjs` | Validates a browser batch and merges it with the same ranking rules. |
| `lib/opportunity-data.ts` | Reads the dataset and joins live overlay entries at runtime by name and source. |
| `app/api/opportunities/route.ts` | Returns opportunities and `liveCoverage` counts. |
| `components/browser.tsx` | UnderGuide UI; status chips are icon-only with text in aria-label and tooltip. |
| `AGENTS.md` | Next.js version rule: read relevant guides in `node_modules/next/dist/docs/` before editing site code. |
| `PRODUCT.md`, `DESIGN.md`, `.impeccable/`, `CLAUDE.md` | Ignored local design notes. Do not edit or commit them. |

If a task requires changing the checker or site code, stop and ask the maintainer
first. Routine weekly maintenance only refreshes data and reports.

---

## PHASE 0 - PREFLIGHT

1. Record the current UTC timestamp from the shell and use it for `checked_at`
   values. Do not invent a date.
2. Check repository state:
   ```bash
   git status --short
   git branch --show-current
   ```
   Do not discard unrelated modifications. If the tree has unexpected changes,
   work with them and call them out in the report.
3. Run a network preflight against public endpoints used by the checker:
   ```bash
   curl -s -o /dev/null -w "%{http_code} %{url_effective}\n" -m 20 -L \
     https://boards-api.greenhouse.io/v1/boards/janestreet/jobs
   ```
   If network access is broken or a proxy blocks public requests, stop publishing
   results, report the failure, and do not substitute search snippets for evidence.
4. Confirm Node is available (`node --version`) and the required data files exist.
5. Create or switch to a branch such as `weekly/live-status-YYYY-MM-DD` unless the
   maintainer asked for another branch. Never use destructive git commands.

---

## PHASE 1 - AUTOMATED LIVE CHECK

Run the rolling batch (500 URLs by default):

```bash
node scripts/live-status.mjs --limit 500
```

Run a full crawl only when the maintainer has approved it:

```bash
node scripts/live-status.mjs --all
```

What the script does:

- Rebuilds `data/url_map.json` from `opportunities.json` and the safe recovery
  overlay. Any index/fingerprint/name mismatch fails instead of guessing.
- Selects up to 500 eligible URLs, prioritizing unseen listings and spreading
  checks across destination hosts. Unknown observations are retried after
  cause-based delays; open and closed observations are rechecked after their
  freshness window.
- Resolves redirects with concurrency 4, a 25-second timeout, three attempts, and
  backoff. It skips retries on Cloudflare challenges and honors `Retry-After` up to
  60 seconds.
- On thin or JavaScript-shell HTTP 200 pages, tries Obscura without stealth or
  proxy flags. On an initial timeout/network error or Obscura failure, it can use
  Scrapling's plain HTTP fetcher. Both fallback layers require a listing-name
  match and explicit open/closed wording; Apply buttons alone remain unknown.
  HTTP 401, 403, and 429 responses are not escalated. Configure `OBSCURA_PATH`
  and `SCRAPLING_PYTHON` when the executables are not on `PATH`.
- Scrapling is optional. Install `scripts/requirements-livecheck.txt` into a local
  Python virtual environment and set `SCRAPLING_PYTHON` to that environment's
  interpreter. The application build does not require Python or either checker.
- Uses official ATS adapters where recognized: Greenhouse, Lever, Ashby, Workable,
  SmartRecruiters, and Workday detail API with requisition ID check. Generic HTML is
  only classified `closed` on explicit closure phrases, never `open`.
- Writes `data/live-status-pilot.json` (or `data/live-status.json` for `--all`) and
  `data/platform-inventory.json`.
- Merges results into `data/live_status_overlay.json` using the observation
  ranking, preserving stronger prior evidence and recording weaker attempts as
  `last_attempt`.

Review the printed summary and confirm:

- `checked`, `open`, `closed`, `unknown`, and `errors` are reasonable and no script
  validation errors occurred.
- `Overlay` summary entries equals `entries` count and `open + closed + unknown`.
- `last_run_preserved` means weaker attempts did not overwrite stronger evidence.
- `platform-inventory.json` reflects final destination hosts, not a judgment of
  listing status.

If the run fails partway through, fix the cause or report it. Do not edit JSON by
hand to fake a result.

---

## PHASE 2 - BROWSER TRIAGE OF UNKNOWNS

Use the latest run output to list entries classified `unknown` or failed. Browser
triage is for JavaScript-only pages or blocked-looking pages that still need a
conservative public check, not a way to retry endlessly.

For each page you open:

- Go to the target URL and wait for the page to settle. Read compact visible text
  plus relevant headings, forms, or status badges.
- Classify `open` only with explicit text or a clear badge for the current cycle
  (for example, "Applications are currently open" or an explicit open status for
  that program). An Apply button by itself stays `unknown`.
- Classify `closed` only with explicit text or a clear badge (for example,
  "No longer accepting applications", "Position is no longer available", an event
  marked past for the relevant cycle). A generic careers page or redirect stays
  `unknown`.
- Keep timeout, Cloudflare, maintenance, login, or access errors as `unknown` with
  a short machine-readable `error` and the observed `http_status` when known. If a
  clean page loads but has no status signal, use `classification: "unknown"`,
  `confidence: "low"`, `error: null`, and explain what the page showed.
- Include one short evidence sentence per entry with what you actually saw. Do not
  paste huge page dumps or fabricate quotes.

Write the batch to `data/live-status-browser.json` using the existing shape. Each
result must copy canonical fields from `url_map.json` or the latest run output:

```json
{
  "generated_at": "YYYY-MM-DDTHH:mm:ss.sssZ",
  "mode": "browser",
  "method": "Interactive public-page observation; explicit status text or badge only.",
  "results": [
    {
      "opportunity_index": 16,
      "fingerprint": "copy from url_map.json",
      "name": "copy from url_map.json",
      "source": "copy from url_map.json",
      "url": "copy from url_map.json",
      "url_origin": "source",
      "final_url": "https://example.com/final-page",
      "platform": "generic",
      "classification": "unknown",
      "confidence": "low",
      "evidence": "Page loaded with general careers content and no status for this listing.",
      "checked_at": "YYYY-MM-DDTHH:mm:ss.sssZ",
      "adapter": "browser",
      "api_url": null,
      "http_status": 200,
      "error": null
    }
  ]
}
```

Then merge the batch. Pass the filename relative to `data/` or omit it for the
default:

```bash
node scripts/merge-browser-results.mjs
```

The merge script rejects mismatched `opportunity_index`, `fingerprint`, `url`,
`name`, or `source`; fix the batch data rather than bypassing validation. It
applies the same ranking and preserves stronger prior observations. If you used a
different batch filename inside `data/`, pass that filename (not a `data/...`
path). Keep `data/live-status-browser.json` as the latest batch record.

If you cannot finish every unknown in the available time, stop after a coherent
batch, merge it, and report exactly which entries remain unchecked. Do not guess
to close the gap.

---

## PHASE 3 - VERIFY

1. Check overlay consistency with a short Node command or the script output:
   - `summary.entries` equals the number of keys in `entries`.
   - `open + closed + unknown` equals the entry count.
   - Entries you changed still have matching `name`, `source`, `url`, and
     `fingerprint` against `url_map.json`.
2. Confirm read-only inputs are unchanged:
   ```bash
   git diff -- data/opportunities.json data/url_recovery_overlay.json
   ```
   The diff must be empty.
3. Validate the app from the repository root:
   ```bash
   npm run lint
   npx tsc --noEmit
   npm run build
   ```
4. Verify the site reads the new overlay. The loader reads files at startup, so
   restart any already-running dev server before checking:
   ```bash
   npm run dev
   curl -s "http://localhost:3000/api/opportunities?limit=1"
   ```
   Confirm `liveCoverage` matches the overlay counts (`checked`, `open`, `closed`,
   `unknown`). Stop any server you started when done.
5. Review `git status --short` and confirm only intended data outputs (and any
   explicitly approved code changes) are present. No scratch files, no ignored
   design docs, no deleted legacy files.

---

## PHASE 4 - REPORT, COMMIT, PR

Commit only the intended changes on the working branch. Use a clear message such
as:

```text
chore(weekly): refresh live status overlay (YYYY-MM-DD)
```

Push the branch and open a pull request unless the maintainer said otherwise.
Include the report below in the PR description or final chat message.

Final report to the maintainer must include:

- Run mode (pilot or approved full crawl), UTC timestamp, and whether the run
  completed after the maintainer's approval.
- Overlay counts before and after: entries, open, closed, unknown.
- Automated check summary: checked, open, closed, unknown, errors, applied versus
  preserved observations.
- Browser batch summary: pages checked, new `open` or `closed` findings with short
  evidence, failures, and remaining unknowns grouped by blocker (for example
  Workday maintenance, timeouts, 403/Cloudflare, pages with no explicit status).
- Total failed or unverifiable attempts left as `unknown`; never describe them as
  closed.
- Validation results: lint, typecheck, build, API `liveCoverage` check, and
  confirmation that `opportunities.json` and `url_recovery_overlay.json` are
  untouched.
- Changed files and branch/PR link.
- One concrete next action. If pilot results are still mostly unknown or blockers
  remain, recommend another pilot or browser pass instead of a full crawl.

If nothing changed because every attempt was weaker than prior evidence, say so
plainly and report the counts.

---

## QUALITY BAR - SELF-CHECK BEFORE FINISHING

- [ ] `data/opportunities.json` and `data/url_recovery_overlay.json` are untouched.
- [ ] Source-list statuses are never overwritten or presented as verified.
- [ ] No applications submitted, accounts created, CAPTCHAs solved, or providers contacted.
- [ ] No access-control bypass, stealth scraping, proxy rotation, or rate-limit evasion.
- [ ] Default run used the 500-URL rolling batch unless a full crawl was explicitly approved.
- [ ] Weak or failed observations did not overwrite stronger prior evidence; `last_attempt` behavior is intact.
- [ ] Browser entries passed `merge-browser-results.mjs` validation and cite explicit evidence for open or closed.
- [ ] Overlay counts match and API `liveCoverage` confirms the site sees the update.
- [ ] `npm run lint`, `npx tsc --noEmit`, and `npm run build` pass at the repository root.
- [ ] `node --test scripts/live-status-queue.test.mjs scripts/live-status-evidence.test.mjs` passes.
- [ ] Scratch files stay in `.agents/temp/`; ignored design docs remain untouched.
- [ ] Final report lists remaining unknowns, blockers, and one next action.
