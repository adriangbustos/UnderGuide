<div align="center">
  <h1>UnderGuide</h1>
  <p><i>A searchable directory of early-career opportunities for college underclassmen.</i></p>

  <a href="https://underguide.netlify.app/">
    <img src="https://img.shields.io/badge/LIVE%20DEMO-ACCESS%20PLATFORM-0088cc?style=for-the-badge&logo=netlify&logoColor=white" alt="Live Demo on Netlify" />
  </a>
</div>

![UnderGuide opportunity browser](public/readme/underguide.png)

<div align="center">
  <img src="https://img.shields.io/badge/Next.js-black?style=for-the-badge&logo=next.js&logoColor=white" alt="Next.js" />
  <img src="https://img.shields.io/badge/React-20232A?style=for-the-badge&logo=react&logoColor=61DAFB" alt="React" />
  <img src="https://img.shields.io/badge/TypeScript-007ACC?style=for-the-badge&logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/Lucide_React-FF6B6B?style=for-the-badge&logo=lucide&logoColor=white" alt="Lucide React" />
  <img src="https://img.shields.io/badge/Netlify-00C7B7?style=for-the-badge&logo=netlify&logoColor=white" alt="Netlify" />
</div>

## Overview

UnderGuide helps college freshmen and sophomores find internships, research roles, fellowships, externships, conferences, jobs, and other early-career opportunities. The site currently indexes 4,415 listings from three public opportunity lists. Each record keeps its source list and points back to the original posting so students can confirm details and apply directly.

## Features

- **Search across listings:** Query roles, organizations, careers, locations, and tags from one search bar.
- **Filter rail:** Narrow results by opportunity type, career area, and class year (Freshman or Sophomore).
- **Sorting and paging:** Sort by open status, closing date, opening date, or FAANG companies in either direction, and load more results as needed.
- **Detail panel:** Review the description, fields derived from source tags, source-stated status and dates, timing, location, tags, source list, and outbound link.
- **Uncertainty kept visible:** Eligibility, status, and dates stay labeled as source-stated or not independently verified. Listings are not presented as provider-confirmed.

## Data

- `data/opportunities.json` holds the merged 4,415-record dataset.
- `data/url_map.json` maps records to resolved outbound URLs.
- `data/` also contains supporting JSON files used by the API and maintenance scripts.
- `WEEKLY_MAINTENANCE_PROMPT.md` documents the recurring data maintenance workflow.

## Tech Stack

| Technology | Purpose |
| --- | --- |
| Next.js 16 (App Router) | Page rendering, API route, and production build |
| React 19 | Interactive opportunity browser |
| TypeScript 5 | Type safety |
| Lucide React | Status and navigation icons |
| Netlify | Continuous deployment from GitHub |

## Local Development

Requires Node.js 22 to match the Netlify build environment.

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) to view the site.

```bash
npm run lint
npx tsc --noEmit
npm run build
npm run start
```

## Project Structure

| Path | Purpose |
| --- | --- |
| `app/` | Next.js App Router page, layout, and `/api/opportunities` route |
| `components/browser.tsx` | Search, filters, results list, and detail panel |
| `lib/opportunity-data.ts` | Loads the dataset and joins URL and overlay data |
| `data/` | Opportunity dataset and supporting JSON files |
| `scripts/` | Maintenance scripts for URL mapping and overlay updates |
| `public/readme/` | README screenshot |
| `netlify.toml` | Netlify build command, publish directory, and Node version |
| `next.config.ts` | Next.js config and server trace includes for data files |

## Deployment

Netlify builds `main` with `netlify.toml`: `npm run build`, publish directory `.next`, Node 22. `outputFileTracingIncludes` in `next.config.ts` keeps the JSON data files in the server bundle for `/api/opportunities`.

Site: [https://underguide.netlify.app/](https://underguide.netlify.app/)

## Contributing

Found an outdated listing, a wrong link, or a missing opportunity? [Open an issue](https://github.com/adriangbustos/UnderGuide/issues/new) with the source URL and the details that need to change. Keep eligibility, timing, and status tied to what the source states.

## Notes

Listings come from public sources and may be incomplete, outdated, or described differently by the provider. Confirm eligibility, dates, and application status on the official posting before applying.
