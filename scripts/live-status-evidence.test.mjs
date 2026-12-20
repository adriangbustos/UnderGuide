import assert from "node:assert/strict";
import test from "node:test";
import { classifyRetrievedPage } from "./live-status-evidence.mjs";

const name = "2027 Data Science Internship";
const matchingTitle = `<h1>${name}</h1>`;

test("a matching listing with explicit application-open wording is open", () => {
  assert.equal(
    classifyRetrievedPage(`${matchingTitle}<p>Applications are open now.</p>`, name, 200).classification,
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

test("blocked responses remain unknown even when their body contains open wording", () => {
  assert.equal(
    classifyRetrievedPage(`${matchingTitle}<p>Now accepting applications.</p>`, name, 429).classification,
    "unknown",
  );
});
