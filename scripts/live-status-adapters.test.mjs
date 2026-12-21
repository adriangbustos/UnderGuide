import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { adapterCheck, mergeOverlay, resetControlCache } from "./live-status.mjs";

function entry(index, name) {
  return {
    opportunity_index: index,
    fingerprint: `fp-${index}`,
    name,
    source: "test",
    status: "unknown",
    url: "https://go.vansh.nyc/test",
    url_origin: "source",
  };
}

function fakeJson(handler) {
  const calls = [];
  const json = async (url, options = {}) => {
    calls.push({ url, options });
    const answer = (await handler(url, options)) ?? {};
    const status = answer.status ?? 200;
    const ok = status >= 200 && status < 300;
    const data = ok ? answer.data ?? null : null;
    return {
      status,
      ok,
      data,
      errorData: ok ? null : answer.data ?? answer.errorData ?? null,
      text: answer.text ?? (answer.data ? JSON.stringify(answer.data) : ""),
      finalUrl: answer.finalUrl ?? url,
      contentType: "application/json",
    };
  };
  return { json, calls };
}

function pageRequest(html, status = 200) {
  return async () => ({
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    text: async () => html,
    body: { cancel: async () => {} },
  });
}

const workdayUrl = "https://gevernova.wd5.myworkdayjobs.com/en-US/vernova_externalsite/job/Bellevue/GE-Vernova---AGI---Grid-Foundational-Models-Intern---Summer-2027_R5054820-3";
const workdayName = "GE Vernova — Grid Foundational Models Intern, AGI";

function workdayHandler({ detailStatus = 200, detailId = "R5054820-3", control = true } = {}) {
  return (url, options) => {
    if (!options.method) {
      if (detailStatus === 200) return { data: { jobPostingInfo: { jobReqId: detailId, canApply: true } } };
      return { status: detailStatus };
    }
    const searchText = JSON.parse(options.body).searchText;
    if (searchText === "") {
      return control
        ? { data: { total: 2, jobPostings: [{ externalPath: "/job/Bellevue/Other_R1000-1", bulletFields: ["R1000-1"] }] } }
        : { data: { total: 0, jobPostings: [] } };
    }
    if (searchText === "R1000-1") {
      return { data: { total: 1, jobPostings: [{ externalPath: "/job/Bellevue/Other_R1000-1", bulletFields: ["R1000-1"] }] } };
    }
    return { data: { total: 0, jobPostings: [] } };
  };
}

test("Workday detail match accepts a version suffix on the requisition ID", async () => {
  resetControlCache();
  const { json } = fakeJson(workdayHandler({ detailId: "R5054820-3" }));
  const result = await adapterCheck(entry(1, workdayName), workdayUrl, "workday", { fetchJson: json });
  assert.equal(result.classification, "open");
  assert.equal(result.basis, "official_api");
  assert.equal(result.adapter, "workday");
});

test("Workday detail miss and zero search results stay pending even with a working control", async () => {
  resetControlCache();
  const { json, calls } = fakeJson(workdayHandler({ detailStatus: 404 }));
  const result = await adapterCheck(entry(2, workdayName), workdayUrl, "workday", { fetchJson: json, request: pageRequest("", 404) });
  assert.equal(result.classification, "unknown");
  assert.equal(result.reason, "offer_url_not_confirmed");
  const searchTexts = calls
    .filter((call) => call.options.method === "POST")
    .map((call) => JSON.parse(call.options.body).searchText);
  assert.deepEqual(searchTexts.slice(0, 2), ["R5054820-3", "R5054820"]);
});

test("Workday zero searches without a working control stay unknown", async () => {
  resetControlCache();
  const { json } = fakeJson(workdayHandler({ detailStatus: 404, control: false }));
  const result = await adapterCheck(entry(3, workdayName), workdayUrl, "workday", { fetchJson: json });
  assert.equal(result.classification, "unknown");
  assert.equal(result.reason, "control_failed");
});

test("Workday listing absence does not override an open signal from the offer URL", async () => {
  resetControlCache();
  const { json } = fakeJson(workdayHandler({ detailStatus: 404 }));
  const request = pageRequest(
    "<h1>Grid Foundational Models Intern AGI</h1><p>Applications are open now.</p>",
    200,
  );
  const result = await adapterCheck(entry(31, workdayName), workdayUrl, "workday", { fetchJson: json, request });
  assert.equal(result.classification, "unknown");
  assert.equal(result.reason, "offer_url_not_confirmed");
});

test("Workday search HTTP 429 stays unknown", async () => {
  resetControlCache();
  const { json } = fakeJson((url, options) => {
    if (!options.method) return { status: 404 };
    return { status: 429 };
  });
  const result = await adapterCheck(entry(4, workdayName), workdayUrl, "workday", { fetchJson: json });
  assert.equal(result.classification, "unknown");
  assert.equal(result.reason, "rate_limited");
});

const oracleUrl = "https://ibwujb.fa.ocs.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1001/job/11154";
const oracleName = "Ralliant — Software Design Engineer Intern";

function oracleHandler({ detailItem = { Id: "11154", RequisitionId: 300000084473344, Title: "Software Design Engineer Intern" }, flowId = 300000084473344 } = {}) {
  return (url) => {
    if (url.includes("recruitingCEJobRequisitionDetails")) {
      return { data: detailItem ? { items: [detailItem] } : { items: [] } };
    }
    if (url.includes("recruitingCEApplyFlows")) {
      return { data: { items: flowId == null ? [] : [{ PrimaryKey: flowId }] } };
    }
    return { status: 404 };
  };
}

test("Oracle uses ById without the URL slug as siteNumber and requires an exact matching apply flow", async () => {
  resetControlCache();
  const { json, calls } = fakeJson(oracleHandler());
  const result = await adapterCheck(entry(5, oracleName), oracleUrl, "oracle", { fetchJson: json, request: pageRequest("<button>APPLY NOW</button>") });
  assert.equal(result.classification, "open");
  assert.equal(result.reason, "exact_job_and_apply_flow");
  assert.equal(result.basis, "official_api");
  assert.match(calls[0].url, /finder=ById;Id=%2211154%22$/);
  assert.doesNotMatch(calls[0].url, /siteNumber=/);
  assert.equal(calls[0].options.accept, "*/*");
  assert.equal(calls[0].options.headers["ora-irc-language"], "en");
  assert.equal(calls[0].options.headers["content-type"], "application/vnd.oracle.adf.resourceitem+json;charset=utf-8");
  assert.equal(calls.length, 2);
});

test("Oracle null posting dates do not override the exact job and apply flow", async () => {
  resetControlCache();
  const { json } = fakeJson(oracleHandler({ detailItem: { Id: "11154", RequisitionId: 300000084473344, ExternalPostedStartDate: null, ExternalPostedEndDate: null } }));
  const result = await adapterCheck(entry(6, oracleName), oracleUrl, "oracle", { fetchJson: json, request: pageRequest("<button>APPLY NOW</button>") });
  assert.equal(result.classification, "open");
});

test("Oracle exact detail without a matching apply flow stays pending", async () => {
  resetControlCache();
  const { json } = fakeJson(oracleHandler({ flowId: 9001 }));
  const result = await adapterCheck(entry(7, oracleName), oracleUrl, "oracle", { fetchJson: json, request: pageRequest("<h1>Software Design Engineer Intern</h1>") });
  assert.equal(result.classification, "unknown");
  assert.equal(result.reason, "apply_not_confirmed");
});

test("Oracle exact detail and apply flow stay pending when the rendered page has no Apply button", async () => {
  resetControlCache();
  const { json } = fakeJson(oracleHandler());
  const result = await adapterCheck(entry(32, oracleName), oracleUrl, "oracle", {
    fetchJson: json,
    request: pageRequest("<h1>Software Design Engineer Intern</h1>"),
  });
  assert.equal(result.classification, "unknown");
  assert.equal(result.rendered_apply, false);
});

test("Oracle explicit unavailable page wording is closed", async () => {
  resetControlCache();
  const { json } = fakeJson(oracleHandler({ detailItem: null }));
  const result = await adapterCheck(entry(8, oracleName), oracleUrl, "oracle", {
    fetchJson: json,
    request: pageRequest("<main>This job is no longer available.</main>", 200),
  });
  assert.equal(result.classification, "closed");
  assert.equal(result.basis, "page_text");
});

test("all 40 manually reviewed Oracle false-closed rows now pass the exact-job open rule", async () => {
  const rows = JSON.parse(readFileSync(new URL("../data/phase1a_oracle_regression.json", import.meta.url), "utf8"));
  assert.equal(rows.length, 40);
  for (const row of rows) {
    assert.equal(row.expected, "open", `${row.index}: regression expectation`);
    assert.match(row.manual_review, /Apply Now/i, `${row.index}: manual page evidence`);
    assert.equal(row.detail_status, 200, `${row.index}: captured detail request was not HTTP 200`);
    assert.equal(row.exact_detail, true, `${row.index}: captured details did not identify the exact job`);
    assert.equal(row.flow_status, 200, `${row.index}: captured apply-flow request was not HTTP 200`);
    assert.equal(row.matching_apply_flow, true, `${row.index}: captured apply flow did not match`);
    resetControlCache();
    const url = new URL(row.url);
    const { json } = fakeJson((apiUrl) => {
      if (apiUrl.includes("recruitingCEJobRequisitionDetails")) {
        return { data: { items: [{ Id: row.job_id, RequisitionId: row.requisition_id, Title: row.title }] } };
      }
      return { data: { items: [{ PrimaryKey: row.apply_flow_primary_key }] } };
    });
    assert.ok(row.job_id, `${row.index}: fixture is missing a job ID`);
    const result = await adapterCheck(entry(row.index, row.name), row.url, "oracle", {
      fetchJson: json,
      request: pageRequest("<button>APPLY NOW</button>", 200),
    });
    assert.equal(result.classification, "open", `${row.index} ${url.href}: ${result.evidence}`);
  }
});

const knownClosedOracleUrls = [
  "https://eabw.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1/job/31567",
  "https://epyz.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1/job/20985",
  "https://eabw.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1/job/31517",
  "https://eabw.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1/job/31539",
  "https://eabw.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1/job/31568",
  "https://eihu.fa.us8.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX/job/2619961",
  "https://eabw.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1/job/31560",
  "https://egup.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX/job/20290087",
  "https://fa-euwp-saasfaprod1.fa.ocs.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1/job/396828",
  "https://eewl.fa.us6.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX/job/12007",
];

test("10 browser-confirmed Oracle unavailable pages remain closed by explicit page text", async () => {
  for (const url of knownClosedOracleUrls) {
    resetControlCache();
    const { json } = fakeJson(() => ({ data: { items: [] } }));
    const result = await adapterCheck(entry(100, "Oracle closed test"), url, "oracle", {
      fetchJson: json,
      request: pageRequest("<main>This job is no longer available. You may also VIEW ALL JOBS.</main>", 200),
    });
    assert.equal(result.classification, "closed", url);
    assert.equal(result.reason, "closed_text", url);
  }
});

test("SmartRecruiters extracts the leading numeric ID and retries once with the alias named in the HTTP 400", async () => {
  resetControlCache();
  const url = "https://jobs.smartrecruiters.com/VeoliaEnvironnementSA/744000154779385-field-engineering";
  const { json, calls } = fakeJson((apiUrl) => {
    if (apiUrl.includes("/companies/VeoliaEnvironnementSA/")) {
      return {
        status: 400,
        data: { message: "Provided companyIdentifier (VeoliaEnvironnementSA) does not match companyIdentifier (Veolia) from publication" },
      };
    }
    if (apiUrl.includes("/companies/Veolia/postings/744000154779385")) {
      return { data: { id: "744000154779385", active: true } };
    }
    return { status: 404 };
  });
  const result = await adapterCheck(entry(9, "Veolia — Field Engineering Intern"), url, "smartrecruiters", { fetchJson: json });
  assert.equal(result.classification, "open");
  assert.equal(result.basis, "official_api");
  assert.equal(result.alias_retry.alias, "Veolia");
  assert.equal(calls.filter((call) => call.url.includes("/postings/744000154779385")).length, 2);
});

test("SmartRecruiters alias retry 404 and listing absence stay pending without page closure text", async () => {
  resetControlCache();
  const url = "https://jobs.smartrecruiters.com/VeoliaEnvironnementSA/744000154779385-field-engineering";
  const { json } = fakeJson((apiUrl) => {
    if (apiUrl.includes("/companies/VeoliaEnvironnementSA/postings/")) {
      return { status: 400, data: { message: "does not match companyIdentifier (Veolia) from publication" } };
    }
    if (apiUrl.includes("/companies/Veolia/postings/744000154779385")) return { status: 404 };
    if (apiUrl.includes("/companies/Veolia/postings?limit=100")) {
      return { data: { totalFound: 2, content: [{ id: "1" }, { id: "2" }] } };
    }
    return { status: 404 };
  });
  const result = await adapterCheck(entry(10, "Veolia — Field Engineering Intern"), url, "smartrecruiters", { fetchJson: json, request: pageRequest("", 404) });
  assert.equal(result.classification, "unknown");
  assert.equal(result.reason, "offer_url_not_confirmed");
});

test("UltiPro reads lowercase opportunityid and structured OpportunityDetail state", async () => {
  resetControlCache();
  const url = "https://recruiting.ultipro.com/gas1003/jobboard/6eb19b1f-4963-9bbd-eff5-d321e7265519/opportunitydetail?opportunityid=52b782dd-a1b7-4a41-8bde-a39d265fc776";
  const html = `<script>new US.Opportunity.CandidateOpportunityDetail({"Id":"52B782DD-A1B7-4A41-8BDE-A39D265FC776","Title":"Data Science Intern","OpportunityIsClosed":false});</script>`;
  const open = await adapterCheck(entry(11, "GTI Energy — Data Science Intern"), url, "ultipro", { request: pageRequest(html) });
  assert.equal(open.classification, "open");
  assert.equal(open.basis, "page_text");

  const closedHtml = html.replace('"OpportunityIsClosed":false', '"OpportunityIsClosed":true');
  const closed = await adapterCheck(entry(12, "GTI Energy — Data Science Intern"), url, "ultipro", { request: pageRequest(closedHtml) });
  assert.equal(closed.classification, "closed");
  assert.equal(closed.basis, "page_text");
});

const amazonUrl = "https://www.amazon.jobs/en/jobs/10590290/database-engineer-intern-summer-2027";
const amazonName = "Amazon Development Center U.S., Inc. - B02 — Database Engineer Intern";

test("Amazon zero search hits stay pending even when the positive search control matches", async () => {
  resetControlCache();
  const { json } = fakeJson((apiUrl) => {
    if (apiUrl.includes("base_query=10590290")) return { data: { hits: 0, jobs: [] } };
    if (apiUrl.includes("result_limit=5")) return { data: { hits: 10000, jobs: [{ id_icims: "10517649", title: "Control" }] } };
    if (apiUrl.includes("base_query=10517649")) return { data: { hits: 1, jobs: [{ id_icims: "10517649", title: "Control" }] } };
    return { data: { hits: 0, jobs: [] } };
  });
  const result = await adapterCheck(entry(13, amazonName), amazonUrl, "amazon", { fetchJson: json, request: pageRequest("<h1>Database Engineer Intern</h1>") });
  assert.equal(result.classification, "unknown");
  assert.equal(result.reason, "no_signal");
  assert.equal(result.control.positive, true);
});

test("Amazon zero search hits with a failed control stays unknown", async () => {
  resetControlCache();
  const { json } = fakeJson((apiUrl) => {
    if (apiUrl.includes("base_query=10590290")) return { data: { hits: 0, jobs: [] } };
    return { data: { hits: 0, jobs: [] } };
  });
  const result = await adapterCheck(entry(14, amazonName), amazonUrl, "amazon", { fetchJson: json });
  assert.equal(result.classification, "unknown");
  assert.equal(result.reason, "control_failed");
});

test("Amazon matching search hit is open", async () => {
  resetControlCache();
  const { json } = fakeJson((apiUrl) => {
    if (apiUrl.includes("base_query=10590290")) {
      return { data: { hits: 1, jobs: [{ id_icims: "10590290", title: "Database Engineer Intern" }] } };
    }
    return { data: { hits: 0, jobs: [] } };
  });
  const result = await adapterCheck(entry(15, amazonName), amazonUrl, "amazon", { fetchJson: json });
  assert.equal(result.classification, "open");
  assert.equal(result.basis, "official_api");
});

test("Greenhouse 404 plus a non-empty listing stays pending without page closure text", async () => {
  resetControlCache();
  const url = "https://boards.greenhouse.io/embed/job_app?for=point72&token=7297613002";
  const nonEmpty = fakeJson((apiUrl) => {
    if (apiUrl.includes("/jobs/7297613002")) return { status: 404 };
    if (apiUrl.includes("/boards/point72/jobs?content=false")) return { data: { jobs: [{ id: 1 }, { id: 2 }] } };
    return { status: 404 };
  });
  const closed = await adapterCheck(entry(20, "Cubist Systematic Strategies — Quantitative Developer Intern"), url, "greenhouse", { fetchJson: nonEmpty.json, request: pageRequest("", 404) });
  assert.equal(closed.classification, "unknown");
  assert.equal(closed.reason, "offer_url_not_confirmed");

  const empty = fakeJson((apiUrl) => {
    if (apiUrl.includes("/jobs/7297613002")) return { status: 404 };
    if (apiUrl.includes("?content=false")) return { data: { jobs: [] } };
    return { status: 404 };
  });
  const unknown = await adapterCheck(entry(21, "Cubist Systematic Strategies — Quantitative Developer Intern"), url, "greenhouse", { fetchJson: empty.json });
  assert.equal(unknown.classification, "unknown");
  assert.equal(unknown.reason, "control_failed");
});

test("Greenhouse embed URL without a board identifier tries company-name candidates and stays unknown if none confirm", async () => {
  resetControlCache();
  const url = "https://boards.greenhouse.io/embed/job_app?token=8175462";
  const { json, calls } = fakeJson((apiUrl) => {
    if (apiUrl.includes("/boards/coinbase/jobs/8175462")) return { status: 404 };
    return { status: 404 };
  });
  const result = await adapterCheck(entry(22, "Coinbase — Data Science Intern, Strategy, Execution, & Analytics Platform"), url, "greenhouse", { fetchJson: json });
  assert.equal(result.classification, "unknown");
  assert.equal(result.reason, "missing_board_identifier");
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /boards\/coinbase\/jobs\/8175462/);
});

test("Lever 404 plus a non-empty company listing stays pending without page closure text", async () => {
  resetControlCache();
  const url = "https://jobs.lever.co/acme/11111111-1111-1111-1111-111111111111";
  const nonEmpty = fakeJson((apiUrl) => {
    if (apiUrl.includes("/v0/postings/acme/11111111")) return { status: 404 };
    if (apiUrl.includes("/v0/postings/acme?mode=json")) return { data: [{ id: "other" }] };
    return { status: 404 };
  });
  const closed = await adapterCheck(entry(23, "Acme — Intern"), url, "lever", { fetchJson: nonEmpty.json, request: pageRequest("", 404) });
  assert.equal(closed.classification, "unknown");
  assert.equal(closed.reason, "offer_url_not_confirmed");

  const empty = fakeJson((apiUrl) => {
    if (apiUrl.endsWith("?mode=json")) return { data: [] };
    return { status: 404 };
  });
  const unknown = await adapterCheck(entry(24, "Acme — Intern"), url, "lever", { fetchJson: empty.json });
  assert.equal(unknown.classification, "unknown");
  assert.equal(unknown.reason, "control_failed");
});

test("Ashby UUID board URL recovers the public board from the company slug candidates", async () => {
  resetControlCache();
  const jobId = "db04c516-d21a-449c-8bfd-1cf830eafb5a";
  const url = `https://jobs.ashbyhq.com/f7d8749a-72d6-407c-bf98-292ea630c73a/${jobId}`;
  const { json, calls } = fakeJson((apiUrl) => {
    if (apiUrl.endsWith("/posting-api/job-board/shield")) {
      return { data: { jobs: [{ id: jobId, isListed: true }] } };
    }
    return { status: 404 };
  });
  const result = await adapterCheck(entry(25, "Shield AI — Software Engineer Intern"), url, "ashby", { fetchJson: json });
  assert.equal(result.classification, "open");
  assert.equal(result.basis, "official_api");
  assert.equal(result.recovered_board, "shield");
  assert.deepEqual(calls.map((call) => call.url.split("/").pop()), [
    "f7d8749a-72d6-407c-bf98-292ea630c73a",
    "shieldai",
    "shield-ai",
    "shield",
  ]);
});

test("Ashby board listing omission stays pending without explicit offer-page closure", async () => {
  resetControlCache();
  const jobId = "11111111-1111-1111-1111-111111111111";
  const url = `https://jobs.ashbyhq.com/acme/${jobId}`;
  const { json } = fakeJson((apiUrl) => apiUrl.endsWith("/posting-api/job-board/acme")
    ? { data: { jobs: [{ id: "22222222-2222-2222-2222-222222222222", isListed: true }] } }
    : { status: 404 });
  const result = await adapterCheck(entry(27, "Acme — Intern"), url, "ashby", {
    fetchJson: json,
    request: pageRequest("", 404),
  });
  assert.equal(result.classification, "unknown");
  assert.equal(result.reason, "no_signal");
});

test("Workable 404 plus zero search results and a working control stays pending", async () => {
  resetControlCache();
  const url = "https://apply.workable.com/altrenai/j/772CD136FF";
  const { json, calls } = fakeJson((apiUrl, options) => {
    if (apiUrl.endsWith("/jobs/772CD136FF")) return { status: 404 };
    if (apiUrl.endsWith("/accounts/altrenai/jobs")) {
      const query = JSON.parse(options.body).query ?? "";
      if (query === "772CD136FF") return { data: { results: [], total: 0 } };
      return { data: { results: [{ shortcode: "OTHER1" }], total: 10 } };
    }
    return { status: 404 };
  });
  const result = await adapterCheck(entry(26, "TWG Global — AI Engineering Intern"), url, "workable", { fetchJson: json, request: pageRequest("", 404) });
  assert.equal(result.classification, "unknown");
  assert.equal(result.reason, "offer_url_not_confirmed");
  assert.equal(calls.filter((call) => call.url.endsWith("/accounts/altrenai/jobs")).length, 2);
});

test("overlay merge reads the baseline and writes a new output file without overwriting live_status_overlay.json", () => {
  const reads = [];
  const writes = [];
  const baseline = {
    entries: {
      0: { opportunity_index: 0, fingerprint: "fp-0", url: "https://example.com/a", classification: "open", checked_at: "2026-12-01T00:00:00.000Z" },
    },
  };
  const item = {
    opportunity_index: 1,
    fingerprint: "fp-1",
    name: "Example — Intern",
    source: "test",
    source_status: "unknown",
    url: "https://example.com/b",
    url_origin: "source",
    final_url: "https://example.com/b",
    platform: "generic",
    classification: "closed",
    confidence: "high",
    basis: "page_text",
    evidence: "HTTP 410 Gone",
    checked_at: "2026-12-21T00:00:00.000Z",
  };
  const summary = mergeOverlay([item], 0, {
    readJson: (name) => {
      reads.push(name);
      if (name === "live_status_overlay.json") return baseline;
      throw new Error("ENOENT");
    },
    writeJson: (name, value) => writes.push({ name, value }),
  });
  assert.deepEqual(reads, ["live_status_overlay_v2.json", "live_status_overlay.json"]);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].name, "live_status_overlay_v2.json");
  assert.equal(summary.entries, 2);
  assert.equal(writes[0].value.entries["1"].basis, "page_text");
  assert.equal(writes[0].value.entries["0"].classification, "open");
});
