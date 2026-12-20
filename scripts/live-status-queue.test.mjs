import assert from "node:assert/strict";
import test from "node:test";
import { selectBatch } from "./live-status-queue.mjs";

const DAY = 24 * 60 * 60 * 1000;
const now = Date.parse("2026-12-20T00:00:00.000Z");

function entry(index, url, classification, checkedDaysAgo = 0, evidence = "") {
  const fingerprint = `fingerprint-${index}`;
  return {
    opportunity_index: index,
    fingerprint,
    url,
    overlay: classification
      ? {
          fingerprint,
          url,
          classification,
          checked_at: new Date(now - checkedDaysAgo * DAY).toISOString(),
          evidence,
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

test("batch selection retries unknowns after their cause-specific delay", () => {
  const records = [
    entry(0, "https://a.example/a", "unknown", 1, "HTTP 429; rate limited"),
    entry(1, "https://b.example/a", "unknown", 3, "HTTP 429; rate limited"),
    entry(2, "https://c.example/a", "unknown", 3, "Generic careers page"),
  ];
  const overlay = Object.fromEntries(records.map((record) => [record.opportunity_index, record.overlay]));

  assert.deepEqual(
    selectBatch(records, overlay, 10, now).map((record) => record.opportunity_index),
    [1],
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
  };

  assert.equal(selectBatch([record], { 0: record.overlay }, 10, now).length, 0);
  assert.deepEqual(
    selectBatch([record], { 0: record.overlay }, 10, now + 2 * DAY).map((item) => item.opportunity_index),
    [0],
  );
  assert.equal(record.overlay.classification, "open");
});
