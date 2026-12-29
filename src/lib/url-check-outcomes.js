const labels = {
  passed: "Passed page checks",
  confirmedInvalid: "Confirmed invalid",
  rateLimited: "Rate limited",
  policyRejected: "Security policy rejections",
  otherInconclusive: "Other inconclusive",
  unchecked: "Unchecked",
};

function legacyInvalid(check) {
  if (["Missing URL", "Invalid URL"].includes(check.status)) {
    return true;
  }

  if (check.status !== "Bad") {
    return false;
  }

  const issue = String(check.issue || "");
  return (
    /^HTTP (404|410)\b/.test(issue) ||
    issue === "Final URL matches a known expired/error page pattern." ||
    issue === "URL is on the reviewed confirmed-dead job URL list." ||
    issue === "Page text matches a known closed/not-found job pattern." ||
    issue === "Ashby job URL returned an empty generic Jobs page." ||
    issue.startsWith("Greenhouse job URL redirected")
  );
}

// Saved reviews before version 2 used UrlCheckOk=Yes for HTTP 429.
function urlOutcome(check) {
  const status = check?.UrlCheckStatus ?? check?.status;
  const issue = check?.UrlCheckIssue ?? check?.issue;
  const http = Number(check?.UrlCheckHttpStatus || check?.httpStatus);
  if (status === "Policy Rejected") return "policyRejected";
  if (http === 429 || status === "Rate Limited") return "rateLimited";
  const code = check?.UrlCheckReasonCode ?? check?.reasonCode;
  if (code !== undefined) {
    if (http === 403) return "otherInconclusive";
    if ((code === "MISSING_URL" && status === "Missing URL") ||
        (code === "INVALID_URL" && status === "Invalid URL")) return "confirmedInvalid";
    if (code === "RATE_LIMITED") return "rateLimited";
    if (status === "Bad" && (
      (code === "HTTP_CLOSED" && [404,410].includes(http)) ||
      (code === "REVIEWED_DEAD" && !http) ||
      (["EXPIRED_DESTINATION","CLOSED_PAGE"].includes(code) && http >= 200 && http < 300)
    )) return "confirmedInvalid";
    if (["POSTING_ROUTE","PAGE_REACHED"].includes(code) && status === "Good" &&
        http >= 200 && http < 300 && check.ok !== false && check.UrlCheckOk !== "No") return "passed";
    return "otherInconclusive";
  }
  if (legacyInvalid({ status, issue })) return "confirmedInvalid";
  if (!status || ["NOT_CHECKED", "NOT_RECORDED", "Unchecked"].includes(status)) return "unchecked";
  if (status === "Good" && (!http || (http >= 200 && http < 300)) && !issue &&
      check.ok !== false && check.UrlCheckOk !== "No") return "passed";
  return "otherInconclusive";
}

function isPrunableFailure(check) {
  return urlOutcome(check) === "confirmedInvalid";
}

function reviewOutcomeFields(check) {
  const outcome = urlOutcome(check);
  return { UrlCheckOk: outcome === "passed" ? "Yes" : "No", UrlCheckOutcome: outcome };
}

function countUrlOutcomes(checks) {
  const counts = Object.fromEntries(Object.keys(labels).map(key => [key, 0]));
  for (const check of checks) counts[urlOutcome(check)]++;
  return counts;
}

function outcomeLines(counts) {
  return Object.entries(labels).map(([key, label]) => label + ": " + counts[key]);
}

function shouldKeepReviewRow(row, safeMode) {
  const outcome = urlOutcome(row);
  if (outcome === "confirmedInvalid") return false;
  return outcome !== "otherInconclusive" || safeMode;
}

module.exports = { countUrlOutcomes, isPrunableFailure, outcomeLines, reviewOutcomeFields, shouldKeepReviewRow, urlOutcome };
