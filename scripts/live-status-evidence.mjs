const CLOSED_PHRASES = [
  "no longer accepting applications",
  "position has been filled",
  "this job is no longer available",
  "job posting is closed",
  "applications are closed",
  "this position has been closed",
  "job not found",
  "posting not found",
];

const OPEN_PHRASES = [
  "applications are now open",
  "applications are open",
  "now accepting applications",
  "currently accepting applications",
  "application is open",
];

function visibleText(html) {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function listingMatches(text, name) {
  const tokens = name.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
  return tokens.length > 0 && tokens.filter((token) => text.includes(token)).length / tokens.length >= 0.6;
}

export function classifyRetrievedPage(html, name, httpStatus) {
  const text = visibleText(html);
  if (httpStatus === 401 || httpStatus === 403 || httpStatus === 429 || httpStatus >= 500) {
    return { classification: "unknown", confidence: "low", evidence: `HTTP ${httpStatus} is an access or server failure, not a status signal.` };
  }
  if (!listingMatches(text, name)) {
    return { classification: "unknown", confidence: "low", evidence: "The listing name could not be matched on the retrieved page." };
  }
  const closed = CLOSED_PHRASES.find((phrase) => text.includes(phrase));
  if (closed) {
    return { classification: "closed", confidence: "medium", evidence: `Matching listing page contains "${closed}".` };
  }
  const open = OPEN_PHRASES.find((phrase) => text.includes(phrase));
  if (open && httpStatus >= 200 && httpStatus < 400) {
    return { classification: "open", confidence: "medium", evidence: `Matching listing page contains "${open}".` };
  }
  return { classification: "unknown", confidence: "low", evidence: "No explicit open or closed wording was found for the matching listing." };
}
