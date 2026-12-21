import assert from "node:assert/strict";
import test from "node:test";
import { rateLimitKey } from "./live-status.mjs";
import { selectBatch } from "./live-status-queue.mjs";

const DAY = 24 * 60 * 60 * 1000;
const now = Date.parse("2026-12-20T00:00:00.000Z");

test("Workday tenant hosts share one rate-limit key", () => {
  assert.equal(rateLimitKey("visa.wd5.myworkdayjobs.com"), "myworkdayjobs.com");
  assert.equal(rateLimitKey("tepa.wd108.myworkdayjobs.com"), "myworkdayjobs.com");
  assert.equal(rateLimitKey("jobs.example.com"), "jobs.example.com");
});

function entry(index, url, classification, checkedDaysAgo = 0, reason = "", extra = {}) {
  const fingerprint = `fingerprint-${index}`;
  return {
    opportunity_index: index,
    fingerprint,
    url,
    ...extra,
    overlay: classification
      ? {
          fingerprint,
          url,
          classification,
          checked_at: new Date(now - checkedDaysAgo * DAY).toISOString(),
          evidence: "",
          reason,
        }
      : null,
  };
}

test("batch selection checks unseen URLs first and spreads them across hosts", () => {
  const records = [
    entry(0, "https://same.example/a"),
    entry(1, "https://same.example/b"),
    entry(2, "https://other.example/a"),
  ];
  const overlay = Object.fromEntries(records.filter((record) => record.overlay).map((record) => [record.opportunity_index, record.overlay]));

  assert.deepEqual(
    selectBatch(records, overlay, 2, now).map((record) => record.opportunity_index),
    [0, 2],
  );
});

test("batch selection reserves about 25% of a batch for due retries", () => {
  const records = [
    entry(0, "https://u0.example/a"),
    entry(1, "https://u1.example/a"),
    entry(2, "https://u2.example/a"),
    entry(3, "https://u3.example/a"),
    entry(4, "https://r0.example/a", "unknown", 3, "rate_limited"),
    entry(5, "https://r1.example/a", "unknown", 3, "rate_limited"),
    entry(6, "https://r2.example/a", "unknown", 3, "rate_limited"),
  ];
  const overlay = Object.fromEntries(records.filter((record) => record.overlay).map((record) => [record.opportunity_index, record.overlay]));

  assert.deepEqual(
    selectBatch(records, overlay, 4, now).map((record) => record.opportunity_index),
    [0, 1, 2, 4],
  );
});

test("batch selection retries unknowns after their cause-specific reason delay", () => {
  const records = [
    entry(0, "https://a.example/a", "unknown", 1, "rate_limited"),
    entry(1, "https://b.example/a", "unknown", 3, "rate_limited"),
    entry(2, "https://c.example/a", "unknown", 3, "generic_page"),
  ];
  const overlay = Object.fromEntries(records.map((record) => [record.opportunity_index, record.overlay]));

  assert.deepEqual(
    selectBatch(records, overlay, 10, now).map((record) => record.opportunity_index),
    [1],
  );
});

test("legacy evidence text is not parsed into a retry delay", () => {
  const record = entry(0, "https://a.example/a", "unknown", 3, "");
  record.overlay.evidence = "HTTP 429; rate limited";

  assert.equal(selectBatch([record], { 0: record.overlay }, 10, now).length, 0);
});

test("batch selection favors adapter-supported hosts within the unseen tier", () => {
  const records = [
    entry(0, "https://generic.example/a", undefined, 0, "", { platform: "generic" }),
    entry(1, "https://jobs.ashbyhq.com/org/id", undefined, 0, "", { platform: "ashby" }),
  ];

  assert.deepEqual(
    selectBatch(records, {}, 1, now).map((record) => record.opportunity_index),
    [1],
  );
});

test("host spreading uses persisted destination final_url instead of short-link host", () => {
  const records = [
    entry(0, "https://go.vansh.nyc/a", undefined, 0, "", { final_url: "https://same.example/a" }),
    entry(1, "https://go.vansh.nyc/b", undefined, 0, "", { final_url: "https://other.example/a" }),
    entry(2, "https://go.vansh.nyc/c", undefined, 0, "", { final_url: "https://same.example/c" }),
  ];

  assert.deepEqual(
    selectBatch(records, {}, 2, now).map((record) => record.opportunity_index),
    [0, 1],
  );
});

test("batch selection revisits stale open and closed evidence without changing its status", () => {
  const records = [
    entry(0, "https://a.example/a", "open", 8),
    entry(1, "https://b.example/a", "closed", 29),
    entry(2, "https://c.example/a", "closed", 31),
  ];
  const overlay = Object.fromEntries(records.map((record) => [record.opportunity_index, record.overlay]));

  assert.deepEqual(
    selectBatch(records, overlay, 10, now).map((record) => record.opportunity_index),
    [0, 2],
  );
  assert.equal(overlay["0"].classification, "open");
  assert.equal(overlay["2"].classification, "closed");
});

test("a failed retry delays stale evidence without replacing its confirmed status", () => {
  const record = entry(0, "https://a.example/a", "open", 10);
  record.overlay.last_attempt = {
    checked_at: new Date(now - DAY).toISOString(),
    evidence: "Request failed: timeout",
    reason: "timeout",
  };

  assert.equal(selectBatch([record], { 0: record.overlay }, 10, now).length, 0);
  assert.deepEqual(
    selectBatch([record], { 0: record.overlay }, 10, now + 2 * DAY).map((item) => item.opportunity_index),
    [0],
  );
  assert.equal(record.overlay.classification, "open");
});
