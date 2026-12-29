const { normalizeTitle } = require("../../core/models/job-titles");
const { demotedHighScoreHeaders } = require("../../lib/job-export");
const { isUsRemote } = require("../../lib/work-arrangement");

function isTrue(value) {
  return value === true || String(value).toUpperCase() === "TRUE";
}

function isWriterFocus(row) {
  return (
    ["A", "B", "C"].includes(row.WriterFitTier) ||
    ["STRONG_MATCH", "POSSIBLE_MATCH", "ADJACENT"].includes(row.TitleReviewBucket)
  );
}

function isStrongMatch(row) {
  return ["A", "B"].includes(row.WriterFitTier) || row.TitleReviewBucket === "STRONG_MATCH";
}

function metricFlags(row) {
  return {
    writerFitA: Number(row.WriterFitTier === "A"),
    writerFitB: Number(row.WriterFitTier === "B"),
    writerFitC: Number(row.WriterFitTier === "C"),
    remote: Number(row.RemoteStatus === "Remote"),
    usRemoteEligible: Number(isUsRemote(row)),
    salaryDetected: Number(isTrue(row.SalaryDetected)),
    review: Number(row.ExportQualityFlag === "REVIEW"),
    duplicate: Number(isTrue(row.PossibleDuplicate) || isTrue(row.CrossATSDuplicate)),
    guardrail: Number(isTrue(row.WriterFitGuardrailApplied)),
    penalty: Number(Boolean(row.WriterFitPenaltySignals)),
    demoted: Number(
      (isTrue(row.WriterFitGuardrailApplied) || row.WriterFitPenaltySignals) &&
      (Number(row.WriterFitBaseScore) || 0) >= 75
    ),
  };
}

function getRawSliceNames(row, writeFullSlices) {
  const names = [];
  if (writeFullSlices) {
    names.push("firehose");
    if (isWriterFocus(row)) names.push("writer-focus");
    if (isStrongMatch(row)) names.push("strong-matches");
    if (isUsRemote(row)) {
      names.push("remote-us-likely");
      if (isWriterFocus(row)) names.push("remote-writer-focus");
    }
    if (isTrue(row.SalaryDetected)) names.push("salary-detected");
    if (row.ExportQualityFlag === "REVIEW" || isTrue(row.PossibleDuplicate) || isTrue(row.CrossATSDuplicate)) {
      names.push("review-needed");
    }
    if ((isTrue(row.WriterFitGuardrailApplied) || row.WriterFitPenaltySignals) &&
      (Number(row.WriterFitBaseScore) || 0) >= 75) names.push("demoted-high-score");
  }
  if (isStrongMatch(row)) names.push("top");
  return names;
}

function getDedupedSliceNames(row, writeFullSlices) {
  const names = [];
  if (writeFullSlices) {
    names.push("deduped-firehose");
    if (isWriterFocus(row)) names.push("deduped-writer-focus");
    if (isStrongMatch(row)) names.push("deduped-strong-matches");
    if (isUsRemote(row) && isWriterFocus(row)) names.push("deduped-remote-writer-focus");
  }
  if (isStrongMatch(row)) names.push("deduped-top");
  return names;
}

function demotedRow(row) {
  return Object.fromEntries(demotedHighScoreHeaders.map(key => [key, row[key]]));
}

function toMembership(sliceName, sequence, source) {
  // The publisher counts only the fields in the demoted report.
  const row = sliceName === "demoted-high-score" ? demotedRow(source) : source;
  return {
    sliceName,
    sequence,
    metrics: metricFlags(row),
    companyKey: String(row.CompanyKey ?? "").trim(),
    companyName: String(row.Company ?? "").trim(),
    normalizedTitle: normalizeTitle(row.Title),
  };
}

module.exports = {
  demotedRow,
  getDedupedSliceNames,
  getRawSliceNames,
  toMembership,
};
