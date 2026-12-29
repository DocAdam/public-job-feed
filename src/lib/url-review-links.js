const { createHash } = require("node:crypto");
const { safeUrl } = require("./failure-diagnostics");

// Use the original cell bytes for joins. Separate signed links can share a path.
function urlReference(value) {
  return "sha256:" + createHash("sha256").update(value).digest("hex");
}

function reviewLink(value, withheld = false) {
  if (!value) return "";
  if (/^sha256:[a-f0-9]{64}$/.test(value)) return value;
  if (!withheld && URL.canParse(value)) {
    const url = new URL(value);
    if (/^https?:\/\//i.test(value) && !url.search && !url.hash && !url.username && !url.password &&
        safeUrl(url) === url.href && value === value.trim() && !/[\s\x00-\x1f]/.test(value)) return value;
  }
  return urlReference(value);
}

function savedReview(byLink, value) {
  return byLink.get(value) || byLink.get(urlReference(value));
}

function reviewIssue(row) {
  // Earlier reports included the original malformed input in this field.
  return row?.UrlCheckStatus === "Invalid URL" ? "Could not parse URL." : row?.UrlCheckIssue || "";
}

function diagnosticRow(row, primary) {
  const copy = { ...row, UrlCheckIssue: reviewIssue(row) };
  const withheld = ["Policy Rejected", "Invalid URL"].includes(row.UrlCheckStatus);
  for (const field of Object.keys(copy)) {
    if (field === "UrlCheckFinalUrl") {
      copy[field] = safeUrl(copy[field]);
    } else if (field === "Additional Apply Links") {
      copy[field] = copy[field].split(" | ").map(link => reviewLink(link, withheld)).join(" | ");
    } else if (field === primary || /(?:url|link)$/i.test(field) || field === "Apply") {
      copy[field] = reviewLink(copy[field], withheld);
    }
  }
  return copy;
}

module.exports = { reviewIssue, reviewLink, savedReview, diagnosticRow };
