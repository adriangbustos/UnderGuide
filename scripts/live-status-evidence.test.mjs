import assert from "node:assert/strict";
import test from "node:test";
import { classifyJobPostingJsonLd, classifyRetrievedPage } from "./live-status-evidence.mjs";

const name = "2027 Data Science Internship";
const matchingTitle = `<h1>${name}</h1>`;

test("a matching listing with explicit application-open wording and its year is open", () => {
  assert.equal(
    classifyRetrievedPage(`${matchingTitle}<p>Applications are open now.</p>`, name, 200).classification,
    "open",
  );
});

test("open wording without the listing year is not enough to call open", () => {
  assert.equal(
    classifyRetrievedPage("<h1>2026 Data Science Internship</h1><p>Applications are open now.</p>", name, 200).classification,
    "unknown",
  );
});

test("open wording for a listing name without a year remains eligible", () => {
  assert.equal(
    classifyRetrievedPage("<h1>SEO Tech Developer</h1><p>Applications are open from December 14, 2026 - February 7, 2027.</p>", "SEO Tech Developer", 200).classification,
    "open",
  );
});

test("an Apply button alone does not establish open status", () => {
  assert.equal(
    classifyRetrievedPage(`${matchingTitle}<button>Apply now</button>`, name, 200).classification,
    "unknown",
  );
});

test("closure text for a different listing does not establish this listing is closed", () => {
  assert.equal(
    classifyRetrievedPage("<h1>Other role</h1><p>Position has been filled.</p>", name, 200).classification,
    "unknown",
  );
});

test("closure text requires a matching listing name", () => {
  assert.equal(
    classifyRetrievedPage("<h1>2027 Data Science Internship</h1><p>Position has been filled.</p>", name, 200).classification,
    "closed",
  );
});

test("blocked responses remain unknown even when their body contains open wording", () => {
  assert.equal(
    classifyRetrievedPage(`${matchingTitle}<p>Now accepting applications.</p>`, name, 429).classification,
    "unknown",
  );
});

test("JSON-LD validThrough in the future establishes open for the matching posting", () => {
  const html = `<script type="application/ld+json">${JSON.stringify({
    "@context": "https://schema.org",
    "@type": "JobPosting",
    title: name,
    validThrough: "2027-06-15T05:00:00",
  })}</script>`;
  const decision = classifyJobPostingJsonLd(html, name, Date.parse("2026-12-20T00:00:00Z"));
  assert.equal(decision.classification, "open");
  assert.equal(decision.reason, "json_ld_valid_through");
});

test("JSON-LD validThrough in the past establishes closed only for the matching posting", () => {
  const html = `<script type="application/ld+json">${JSON.stringify({
    "@type": "JobPosting",
    title: "Other 2027 Role",
    validThrough: "2026-01-01",
  })}</script>`;
  assert.equal(classifyJobPostingJsonLd(html, name, Date.parse("2026-12-20T00:00:00Z")), null);
  assert.equal(
    classifyJobPostingJsonLd(`<script type="application/ld+json">${JSON.stringify({
      "@type": "JobPosting",
      title: name,
      validThrough: "2026-01-01",
    })}</script>`, name, Date.parse("2026-12-20T00:00:00Z")).classification,
    "closed",
  );
});

test("HTTP 410 establishes closed even without page wording", () => {
  const decision = classifyRetrievedPage("<h1>Error</h1>", name, 410);
  assert.equal(decision.classification, "closed");
  assert.equal(decision.reason, "http_gone");
});

test("explicit deleted, moved or no-longer-available page wording establishes closed without a title match", () => {
  const successfactors = "<p>This job cannot be viewed at this time. It has either been deleted or is no longer available for application.</p>";
  const taleo = "<p>This job has moved or is no longer available. Please search our current job openings.</p>";
  const rtx = "<p>We're sorry. This posting is no longer available.</p>";
  for (const html of [successfactors, taleo, rtx]) {
    const decision = classifyRetrievedPage(html, name, 200);
    assert.equal(decision.classification, "closed");
    assert.equal(decision.reason, "closed_text");
  }
});

test("HTTP 422, 403 and 500 are access or server failures even with closure wording", () => {
  for (const status of [422, 403, 500]) {
    const decision = classifyRetrievedPage("<p>This posting is no longer available.</p>", name, status);
    assert.equal(decision.classification, "unknown");
  }
});
