#!/usr/bin/env node
"use strict";
// Read-only: all evidence paths and expected hashes are supplied by the operator.
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { verifyHandoff } = require("../lib/publication-handoff-verify");
const { parseCsvRecords } = require("../lib/csv");
const { comparePackages } = require("../lib/publication-quality-review");
const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
async function readFile(filename, expected) {
  if (!path.isAbsolute(filename) || !/^[a-f0-9]{64}$/.test(expected || "")) throw Error("Absolute path and expected SHA-256 required");
  const stat = await fs.lstat(filename);
  if (!stat.isFile() || stat.isSymbolicLink()) throw Error("Evidence must be a regular file: " + filename);
  const bytes = await fs.readFile(filename);
  if (hash(bytes) !== expected) throw Error("Evidence SHA-256 mismatch: " + filename);
  return bytes;
}
async function loadPackage(config) {
  const manifestPath = path.join(config.handoff, "handoff.json");
  const before = await readFile(manifestPath, config.manifestSha256);
  const manifest = await verifyHandoff(config.handoff);
  await readFile(manifestPath, config.manifestSha256);
  if (JSON.parse(before).packageId !== manifest.packageId) throw Error("Conflicting handoff identity");
  const journalBytes = await fs.readFile(path.join(config.handoff, "private/history-journal.json"));
  if (hash(journalBytes) !== manifest.artifacts["private/history-journal.json"].sha256) throw Error("Handoff journal changed during read");
  const journal = JSON.parse(journalBytes);
  const expectedTop = journal.sources.files[manifest.packageId + "/03_top_matches_full.csv"];
  const top = await readFile(config.topCsv, expectedTop);
  const review = await readFile(config.reviewCsv, config.reviewSha256);
  const final = await fs.readFile(path.join(config.handoff, "consumer/01_good_documentation_jobs.csv"));
  const expectedFinal = manifest.artifacts["consumer/01_good_documentation_jobs.csv"].sha256;
  if (hash(final) !== expectedFinal) throw Error("Handoff consumer changed during read");
  let boardObservations;
  if (config.boardEvidence) {
    const bytes = await readFile(config.boardEvidence.path, config.boardEvidence.sha256);
    const rows = JSON.parse(bytes);
    if (!Array.isArray(rows)) throw Error("Board evidence must be an array");
    boardObservations = {};
    for (const row of rows) {
      if (!row.provider || !row.board || typeof row.complete !== "boolean" || !["success", "failed"].includes(row.status) || !Array.isArray(row.identities)) throw Error("Invalid board observation");
      await readFile(row.reference, row.sha256);
      const key = JSON.stringify([row.provider, row.board]);
      if (boardObservations[key]) throw Error("Duplicate board observation");
      boardObservations[key] = { ...row, indexReference: config.boardEvidence.path, indexSha256: config.boardEvidence.sha256 };
    }
  }
  return { packageId: manifest.packageId, topRows: parseCsvRecords(top.toString("utf8")).rows, boardObservations,
    reviewRows: parseCsvRecords(review.toString("utf8")).rows, finalRows: parseCsvRecords(final.toString("utf8")).rows,
    references: { handoff: config.handoff, manifestSha256: config.manifestSha256, topCsv: config.topCsv,
      topSha256: expectedTop, reviewCsv: config.reviewCsv, reviewSha256: config.reviewSha256,
      reviewAuthority: "supplemental row evidence; not bound by accepted history" } };
}
async function main() {
  if (process.argv.length !== 3) throw Error("Usage: node src/scripts/publication-quality-review.js CONFIG.json");
  const config = JSON.parse(await fs.readFile(process.argv[2], "utf8"));
  const previous = await loadPackage(config.previous), current = await loadPackage(config.current);
  const report = comparePackages(previous, current);
  report.acceptanceStatus = "verified_handoff_consistency_not_new_acceptance";
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { loadPackage };
