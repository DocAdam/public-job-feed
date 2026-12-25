"use strict";

// Review-only comparison. It does not change package acceptance or pruning.
const { createHash } = require("node:crypto");
const { getStablePostingIdentity, getCanonicalURLKey } = require("./job-dedupe");
const { getPublicJobUrl } = require("./public-job-url-overrides");
const { urlOutcome } = require("./url-check-outcomes");
const { greenhouseBoardHost, greenhouseJobId } = require("./greenhouse-posting");

const sha = (value) => createHash("sha256").update(value).digest("hex");
const clean = (value) => String(value ?? "").trim();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hex = /^[0-9a-f]{64}$/;
const sorted = (values) => [...values].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));

function identityFor(row) {
  const ats = clean(row.ATS).toLowerCase(), board = clean(row.CatalogSlug).toLowerCase();
  const raw = clean(row.RawJobId), value = clean(row.URL || row.RawJobURL);
  if (!ats || !board || !value) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  const identity = getStablePostingIdentity(row);
  if (!identity || !identity.source || !identity.postingId) return null;
  if (ats === "workday") return { provider: ats, board, postingId: identity.postingId, confidence: "provider_scoped" };
  const parts = url.pathname.split("/").filter(Boolean);
  if (ats === "greenhouse") {
    if (!/^\d+$/.test(raw)) return null;
    if (greenhouseBoardHost(url.hostname)) {
      if (parts[0]?.toLowerCase() !== board || greenhouseJobId(url) !== raw) return null;
    } else {
      let boardUrl;
      try { boardUrl = new URL(row.BoardURL); } catch { return null; }
      const ids = url.searchParams.getAll("gh_jid");
      if (boardUrl.protocol !== "https:" || boardUrl.port || boardUrl.username || boardUrl.password ||
          !greenhouseBoardHost(boardUrl.hostname) ||
          boardUrl.pathname.split("/").filter(Boolean)[0]?.toLowerCase() !== board ||
          ids.length !== 1 || ids[0] !== raw) return null;
    }
  } else if (["ashby", "lever"].includes(ats)) {
    const host = ats === "ashby" ? "jobs.ashbyhq.com" : "jobs.lever.co";
    if (url.hostname.toLowerCase() !== host || parts[0]?.toLowerCase() !== board || !uuid.test(raw) || parts[1]?.toLowerCase() !== raw.toLowerCase()) return null;
  } else if (ats === "icims") {
    const boardUrl = clean(row.BoardURL);
    let host;
    try { host = new URL(boardUrl).hostname.toLowerCase(); } catch { return null; }
    if (!host.endsWith(".icims.com") || url.hostname.toLowerCase() !== host || !/^\d+$/.test(raw) || parts[0] !== "jobs" || parts[1] !== raw) return null;
  } else return null;
  return { provider: ats, board, postingId: raw.toLowerCase(), confidence: "provider_scoped" };
}

function identityKey(identity) {
  if (!identity || identity.confidence !== "provider_scoped" || ![identity.provider, identity.board, identity.postingId].every(value => typeof value === "string" && value.trim().length > 0)) return null;
  return JSON.stringify([identity.provider, identity.board, identity.postingId]);
}

function reviewDecision(previous, current, options = {}) {
  const result = (classification, reason) => ({ classification, reason, changesPublicationEligibility: false });
  if (!current || !current.outcome) return result("missing_current_evidence", "Current URL evidence is missing.");
  if (current.conflict || previous?.conflict || current.outcome === "conflicting" || previous?.outcome === "conflicting") return result("conflicting_evidence", "The supplied URL observations conflict.");
  if (current.outcome === "confirmedInvalid") return result("current_confirmed_invalid", "Apply the existing pruning policy; this report does not prune.");
  if (!previous || !previous.outcome) return result("prior_evidence_missing", "Prior URL evidence was not supplied; no conclusion about it is possible.");
  if (previous.outcome !== "confirmedInvalid") return result("no_prior_confirmed_invalid", "Prior evidence is not confirmed invalid.");
  const left = identityKey(previous.identity), right = identityKey(current.identity);
  if (!left || !right) return result("identity_ambiguous", "Posting identity is not established on both observations.");
  if (left !== right) return result("different_posting_identity", "Prior invalidity does not transfer to another posting.");
  const before = Date.parse(previous.checkedAt || ""), after = Date.parse(current.checkedAt || "");
  if (!Number.isFinite(before) || !Number.isFinite(after) || after <= before) return result("evidence_order_unresolved", "Evidence timestamps are missing, equal, or out of order.");
  // These optional records are caller-supplied claims, not authenticated decisions.
  const decision = options.ownerDecision;
  if (decision?.action === "reviewed_clear" && identityKey(decision.identity) === right && clean(decision.reason) && clean(decision.reference) && hex.test(decision.sha256 || "") && Date.parse(decision.decidedAt || "") >= after)
    return result("claimed_owner_review_requires_verification", "A later owner-review record was supplied; its origin and bytes require independent verification.");
  const proof = options.positiveProof;
  if (current.outcome === "passed" && proof?.kind === "provider_specific_posting" && proof.httpStatus === 200 && proof.responsePostingId === right && identityKey(proof.identity) === right && clean(proof.reference) && hex.test(proof.sha256 || "") && Date.parse(proof.observedAt || "") >= after)
    return result("positive_evidence_for_review", "The supplied posting-specific positive requires independent verification; owner review can then clear the finding.");
  if (current.outcome === "passed") return result("positive_not_sufficient", "A generic passing page check does not establish that the same posting is active.");
  return result("previously_invalid_requires_review", "A newer inconclusive check does not resolve prior confirmed-invalid evidence.");
}

function identityIndex(topRows) {
  const byUrl = new Map();
  for (const row of topRows) {
    const identity = identityFor(row), url = clean(getPublicJobUrl(row));
    if (!url) continue;
    for (const key of new Set([url, sha(url)])) {
      const existing = byUrl.get(key) || [];
      existing.push({ row, identity }); byUrl.set(key, existing);
    }
  }
  return byUrl;
}
function sourceIdentityIndex(topRows) {
  const groups = new Map();
  for (const row of topRows) {
    const identity = identityFor(row), key = identityKey(identity);
    if (!key) continue;
    const rows = groups.get(key) || [];
    rows.push({ top: { row, identity } }); groups.set(key, rows);
  }
  return new Map([...groups].filter(([, rows]) => rows.length === 1).map(([key, rows]) => [key, rows[0]]));
}
function findTop(index, value) {
  const key = clean(value).startsWith("sha256:") ? clean(value).slice(7) : clean(value);
  const hits = index.get(key) || [];
  if (hits.length !== 1 || !hits[0].identity) return null;
  return hits[0];
}
function indexReviews(rows, topIndex) {
  const out = new Map();
  for (const row of rows || []) {
    const top = findTop(topIndex, row["Apply Link"]), id = identityKey(top?.identity);
    if (!id) continue;
    const observations = out.get(id) || [];
    const computed = urlOutcome(row), declared = clean(row.UrlCheckOutcome);
    observations.push({ identity: top.identity, outcome: declared && declared !== computed ? "conflicting" : computed, conflict: Boolean(declared && declared !== computed), checkedAt: clean(row.UrlCheckCheckedAt),
      status: clean(row.UrlCheckStatus), httpStatus: clean(row.UrlCheckHttpStatus), issue: clean(row.UrlCheckIssue),
      applicationUrl: clean(row["Apply Link"]) });
    out.set(id, observations);
  }
  return out;
}
function onlyReview(index, key) {
  const rows = index.get(key) || [];
  return rows.length === 1 ? rows[0] : rows.length ? { outcome: "conflicting", conflict: true } : null;
}
// Callers must independently verify the source and completeness of this observation.
function classifyBoardObservation(observation, identity) {
  if (!observation) return "not_supplied";
  if (observation.status !== "success" || observation.complete !== true || !Array.isArray(observation.identities)) return "failed_or_incomplete";
  if (!identityKey(identity)) return "identity_ambiguous";
  return observation.identities.includes(identityKey(identity)) ? "present_on_complete_board" : "complete_board_omission";
}
function makeFinalIndex(rows, index) {
  const groups = new Map(), ambiguous = [];
  for (const row of rows) {
    const top = findTop(index, row["Apply Link"]), key = identityKey(top?.identity);
    if (!key) { ambiguous.push(row); continue; }
    const list = groups.get(key) || []; list.push({ row, top }); groups.set(key, list);
  }
  for (const [key, rowsForKey] of groups) {
    if (rowsForKey.length !== 1) { ambiguous.push(...rowsForKey.map(x => x.row)); groups.delete(key); }
    else groups.set(key, rowsForKey[0]);
  }
  return { groups, ambiguous };
}
const changedFields = ["Title", "Company", "Location", "Work Arrangement", "Salary", "Posted Date", "Apply Link", "Additional Apply Links", "Employment Type"];
function compact(row) {
  if (!row) return null;
  return Object.fromEntries(["Company", "Title", "Apply Link", "Work Arrangement", "Last Checked", "Posted Date", "Source"].map(k => [k, row[k] || ""]));
}
function sourceInfo(entry) {
  if (!entry) return null;
  const row = entry.top.row;
  return { fetchedAt: clean(row.FetchedAt), datePosted: clean(row.DatePosted), title: clean(row.Title),
    workplace: clean(row.RemoteStatus), writerFitTier: clean(row.WriterFitTier), writerFitScore: clean(row.WriterFitScore),
    titleReviewBucket: clean(row.TitleReviewBucket), boardUrl: clean(row.BoardURL), rawJobId: clean(row.RawJobId) };
}

function comparePackages(previous, current) {
  const oldTop = identityIndex(previous.topRows), newTop = identityIndex(current.topRows);
  const oldSources = sourceIdentityIndex(previous.topRows), newSources = sourceIdentityIndex(current.topRows);
  const oldFinal = makeFinalIndex(previous.finalRows, oldTop), newFinal = makeFinalIndex(current.finalRows, newTop);
  const oldChecks = indexReviews(previous.reviewRows, oldTop), newChecks = indexReviews(current.reviewRows, newTop);
  const keys = sorted(new Set([...oldFinal.groups.keys(), ...newFinal.groups.keys()]));
  const events = [];
  for (const key of keys) {
    const oldEntry = oldFinal.groups.get(key), newEntry = newFinal.groups.get(key);
    const previousCheck = onlyReview(oldChecks, key), currentCheck = onlyReview(newChecks, key);
    const changes = {};
    if (oldEntry && newEntry) for (const field of changedFields) if (oldEntry.row[field] !== newEntry.row[field]) changes[field] = { previous: oldEntry.row[field] || "", current: newEntry.row[field] || "" };
    let review = previousCheck?.conflict || currentCheck?.conflict
      ? { classification: "conflicting_evidence", reason: "Multiple row-level checks match the same posting.", changesPublicationEligibility: false }
      : reviewDecision(previousCheck, currentCheck);
    const otherAmbiguous = !oldEntry ? oldFinal.ambiguous : !newEntry ? newFinal.ambiguous : [];
    const possibleUnmatched = otherAmbiguous.some(row => row["Apply Link"] === (newEntry || oldEntry).row["Apply Link"]);
    if (possibleUnmatched) review = { classification: "identity_ambiguous", reason: "An unresolved row on the other side has the same application URL.", changesPublicationEligibility: false };
    const type = possibleUnmatched ? "identity_ambiguous" : !oldEntry ? "added" : !newEntry ? "removed" : Object.keys(changes).length ? "changed" : "continuing";
    if (type === "continuing" && previousCheck?.outcome !== "confirmedInvalid" && !previousCheck?.conflict && !currentCheck?.conflict && currentCheck?.outcome !== "confirmedInvalid") continue;
    const identity = (newEntry || oldEntry).top.identity;
    const board = current.boardObservations?.[JSON.stringify([identity.provider, identity.board])];
    events.push({ type, identity, previous: compact(oldEntry?.row), current: compact(newEntry?.row),
      changes, source: { previous: sourceInfo(oldSources.get(key)), current: sourceInfo(newSources.get(key)) },
      urlEvidence: { previous: previousCheck, current: currentCheck }, review,
      firstDifferingStage: oldEntry && newEntry ? "public_fields" : (!newEntry && currentCheck?.outcome === "confirmedInvalid") || (!oldEntry && previousCheck?.outcome === "confirmedInvalid" && currentCheck && currentCheck.outcome !== "confirmedInvalid") ? "url_pruning" : "not_established",
      sourceSnapshotDisposition: classifyBoardObservation(board, identity), boardEvidence: board ? { reference: board.reference, sha256: board.sha256, indexReference: board.indexReference, indexSha256: board.indexSha256, authority: "caller-supplied interpretation; completeness and membership require independent verification" } : null,
      evidenceReferences: { previous: previous.references, current: current.references } });
  }
  // Equal URLs can suppress identical unresolved rows, but do not prove identity.
  const matchedOld = new Set(), matchedNew = new Set();
  for (const [i, row] of oldFinal.ambiguous.entries()) {
    const oldMatches = oldFinal.ambiguous.filter(r => r["Apply Link"] === row["Apply Link"]);
    const newMatches = newFinal.ambiguous.map((r, j) => ({ r, j })).filter(x => x.r["Apply Link"] === row["Apply Link"]);
    if (oldMatches.length !== 1 || newMatches.length !== 1) continue;
    const { r, j } = newMatches[0]; matchedOld.add(i); matchedNew.add(j);
    if (changedFields.every(field => (row[field] || "") === (r[field] || ""))) continue;
    events.push({ type: "identity_ambiguous", identity: null, previous: compact(row), current: compact(r),
      review: { classification: "identity_ambiguous", reason: "The application URL matches, but posting identity is not established.", changesPublicationEligibility: false },
      firstDifferingStage: "not_established", sourceSnapshotDisposition: "not_supplied", evidenceReferences: { previous: previous.references, current: current.references } });
  }
  for (const [side, rows, matched] of [["previous", oldFinal.ambiguous, matchedOld], ["current", newFinal.ambiguous, matchedNew]]) {
    for (const [i, row] of rows.entries()) { if (matched.has(i)) continue; events.push({ type: "identity_ambiguous", identity: null, previous: side === "previous" ? compact(row) : null,
      current: side === "current" ? compact(row) : null, changes: {}, firstDifferingStage: "not_established", sourceSnapshotDisposition: "not_supplied",
      review: { classification: "identity_ambiguous", reason: "No unique verified provider-scoped identity; records were not merged.", changesPublicationEligibility: false },
      evidenceReferences: { previous: previous.references, current: current.references } }); }
  }
  events.sort((a, b) => {
    const key = event => JSON.stringify([event.identity || {}, event.type, event.previous?.["Apply Link"] || event.current?.["Apply Link"] || ""]);
    return Buffer.compare(Buffer.from(key(a)), Buffer.from(key(b))) || Buffer.compare(Buffer.from(JSON.stringify(a)), Buffer.from(JSON.stringify(b)));
  });
  return { schemaVersion: 1, type: "review_only", previousPackage: previous.packageId, currentPackage: current.packageId,
    acceptanceStatus: "not_assessed_by_comparison", publicationEligibilityChanged: false,
    candidatePublicationRisk: events.some(event => event.review?.classification === "previously_invalid_requires_review") ? "historical_invalidity_contradiction_requires_owner_review" : "no_conclusion_from_this_report_alone",
    proposedPolicyDecision: "owner_review_required_before_any_policy_dependent_decision", uploadAuthorized: false,
    evidenceLimitations: ["Row-level URL reviews are supplemental; the accepted handoff does not authenticate them.", "Source-board disposition is not inferred without separately verified evidence.", "A passing page check is not posting-specific positive proof."], events };
}

module.exports = { identityFor, identityKey, reviewDecision, comparePackages, classifyBoardObservation, findTop, identityIndex, indexReviews, getCanonicalURLKey };
