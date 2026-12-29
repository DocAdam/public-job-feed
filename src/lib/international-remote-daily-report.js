const {
  jobKey,
  readJobCsv,
  resolveSnapshots,
} = require("./us-remote-daily-report");
const { hasExplicitInternationalLocation, isInternationalRemote, reportMatchesLocation } = require("./work-arrangement");

function cleanText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function filterConfirmedInternationalRemote(rows, details = []) {
  return rows.filter(reportMatchesLocation(details, isInternationalRemote));
}

function compareRows(currentRows, previousRows, { details, previousDetails } = {}) {
  const current = filterConfirmedInternationalRemote(currentRows, details);
  const previous = filterConfirmedInternationalRemote(previousRows, previousDetails);
  const currentByKey = new Map(current.map((row) => [jobKey(row), row]));
  const previousByKey = new Map(previous.map((row) => [jobKey(row), row]));
  const added = current.filter((row) => !previousByKey.has(jobKey(row)));
  const removed = previous.filter((row) => !currentByKey.has(jobKey(row)));
  const continuing = current.filter((row) => previousByKey.has(jobKey(row)));

  return { current, previous, added, removed, continuing };
}

function markdownLink(row) {
  const title = cleanText(row.Title) || "Untitled role";
  const company = cleanText(row.Company);
  const location = cleanText(row.Location);
  const label = [title, company].filter(Boolean).join(" — ").replace(/[\[\]]/g, "");
  const url = cleanText(row["Apply Link"]);
  return `- [${label}](${url})${location ? ` — ${location}` : ""}`;
}

function buildMarkdown({ generatedAt, currentSnapshot, previousSnapshot, comparison, currentPath, previousPath }) {
  const section = (heading, rows, emptyText) => [
    `## ${heading}`,
    "",
    ...(rows.length ? rows.map(markdownLink) : [emptyText]),
    "",
  ];
  return [
    "# Explicit International Remote Jobs — Daily Comparison",
    "",
    `Generated: ${generatedAt}`,
    "",
    `Current package: \`${currentSnapshot}\``,
    `Previous package: \`${previousSnapshot}\``,
    `Source CSVs: \`${currentPath}\` and \`${previousPath}\``,
    "",
    "## Filter",
    "",
    "Includes only rows with `Work Arrangement` exactly `Remote` and an explicit non-US country, region, or worldwide marker. A multi-region listing can also appear in the US report. Generic remote locations and US-only locations are excluded.",
    "",
    "## Summary",
    "",
    `- Current explicit international-remote jobs: ${comparison.current.length}`,
    `- Added since previous package: ${comparison.added.length}`,
    `- Removed since previous package: ${comparison.removed.length}`,
    `- Continuing: ${comparison.continuing.length}`,
    `- Net change: ${comparison.current.length - comparison.previous.length >= 0 ? "+" : ""}${comparison.current.length - comparison.previous.length}`,
    "",
    ...section("Added", comparison.added, "None."),
    ...section("Removed", comparison.removed, "None."),
    ...section("Current jobs", comparison.current, "None."),
  ].join("\n");
}

module.exports = {
  buildMarkdown,
  compareRows,
  filterConfirmedInternationalRemote,
  hasExplicitInternationalLocation,
  readJobCsv,
  resolveSnapshots,
};
