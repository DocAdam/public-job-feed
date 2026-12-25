const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { boardListingCounts, readListingEvidence, DAY } = require("../lib/board-listing-freshness");
const { planBoardSelection, updateBoardState } = require("../lib/board-state");

const now = "2026-12-03T12:00:00.000Z";
const observed = "2026-11-01T10:00:43.000Z";
const generated = "2026-12-01T12:00:00.000Z";

async function testEvidence(temp) {
  const root = path.join(temp, "packages");
  const dated = path.join(root, "20261201-0600");
  const latest = path.join(root, "latest");
  const file = "01_good_documentation_jobs.csv";
  await fs.mkdir(dated, { recursive: true });
  await fs.mkdir(latest);
  await fs.writeFile(path.join(latest, "gsheet-package-manifest.json"), JSON.stringify([{ FileName: file, OutputPath: path.join(dated, file) }]));
  await fs.writeFile(path.join(dated, "README_GSHEET_PACKAGE.md"), "Generated: " + generated);
  await fs.writeFile(path.join(dated, file), [
    "Apply Link,Last Checked",
    ...["one", "ambiguous", "absent", "wrong-time"].map(u => u + ",2026-11-01 10:00 UTC"),
  ].join("\n"));
  await fs.writeFile(path.join(dated, "03_top_matches_full.csv"), [
    "URL,ATS,CatalogSlug,FetchedAt",
    ...["one,Workday,small", "ambiguous,lever,a", "ambiguous,lever,b", "extra,workday,small"].map(r => r + "," + observed),
    "wrong-time,lever,a,2026-11-01T10:02:00Z",
  ].join("\n"));
  const consumerFile = path.join(temp, "finder.json");
  const job = { ats: "workday", catalogSlug: "Small", url: "one", fetchedAt: observed };
  const consumer = { schemaVersion: 1, generatedAt: generated, source: { feedGeneratedAt: generated },
    jobs: [job, job, { ...job, url: "two" }, { ...job, url: "after-feed", fetchedAt: now }, { ...job, catalogSlug: "" }] };
  await fs.writeFile(consumerFile, JSON.stringify(consumer));
  const read = (asOf = now) => readListingEvidence({ packageRoot: root, consumerFile, now: asOf });
  const evidence = await read();
  assert.equal(evidence.sources.GoodDocJobs.Mapped, 1);
  assert.equal(evidence.sources.JobFinder.Mapped, 3);
  assert.deepEqual([...evidence.byBoard.keys()], ["workday|small"]);
  const listings = evidence.byBoard.get("workday|small");
  const count = (at, success = 0) => boardListingCounts(listings, success, at, 7);
  assert.deepEqual(count(Date.parse(now)), { Relevant: 2, Stale: 2, StalePublic: 1, StaleFinder: 2,
    Older7: 2, Older14: 2, Oldest: Date.parse(observed) });
  assert.equal(count(Date.parse(now), Date.parse(observed) + 1).Relevant, 0);
  assert.equal(count(Date.parse(observed) + 7 * DAY).Stale, 0);
  assert.equal(count(Date.parse(observed) + 14 * DAY).Older14, 0);
  const future = await read(observed);
  assert.equal(future.byBoard.size, 0);
  assert.deepEqual(Object.values(future.sources).map(s => s.Status), ["future", "future"]);
  await fs.writeFile(consumerFile, "{");
  const damaged = await read();
  assert.equal(damaged.sources.JobFinder.Status, "unavailable");
  assert.equal(damaged.byBoard.get("workday|small").size, 1);
  await fs.unlink(path.join(latest, "gsheet-package-manifest.json"));
  assert.equal((await read()).sources.GoodDocJobs.Status, "missing");
}

function testPolicy() {
  const row = (slug, changes = {}) => ({
    BoardKey: "workday|" + slug, ATS: "workday", CatalogSlug: slug, Active: true, FetchEligible: true,
    FirstSeenAt: "2026-06-01T00:00:00Z", LastAttemptAt: "2026-11-25T00:00:00Z", LastSuccessAt: observed,
    NextCheckAt: "2026-12-01T00:00:00Z", CoverageStatus: "FETCH_FAILED", AttemptCount: 1, ...changes,
  });
  const small = row("small", { LastAttemptAt: "2026-11-15T12:00:00Z" });
  const large = row("large");
  const oldest = row("oldest", { LastAttemptAt: "2026-09-01T00:00:00Z", LastSuccessAt: "" });
  const discovery = row("new", { LastAttemptAt: "", AttemptCount: 0, LastSuccessAt: "", CoverageStatus: "NOT_ATTEMPTED", FirstSeenAt: generated });
  const good = row("good", { CoverageStatus: "GOOD_MATCHES_FOUND" });
  const delayed = row("backoff", { NextCheckAt: "2026-12-18T00:00:00Z" });
  const early = row("early", { CoverageStatus: "JOBS_FOUND", NextCheckAt: delayed.NextCheckAt });
  const disabled = row("off", { Active: false });
  const state = { Boards: [small, large, oldest, discovery, good, delayed, early, disabled, row("other")] };
  const original = structuredClone(state);
  const byBoard = new Map([small, large, early, delayed, disabled, row("absent"), row("other")].map(r => [
    r.BoardKey, new Map(Array.from({ length: r === large ? 8 : 1 }, (_, i) => [String(i), { public: Date.parse(observed) }])),
  ]));
  const options = { now, perAtsLimits: { workday: 5 }, maxTotal: 9, listingEvidence: { byBoard } };
  const { selected, summary } = planBoardSelection(state, options);
  assert.deepEqual(new Set(selected), new Set([small, large, oldest, discovery, good]));
  assert.deepEqual(planBoardSelection({ Boards: [...state.Boards].reverse() }, options), { selected, summary });
  assert.deepEqual(state, original);
  assert.equal(summary.Providers.workday.SelectedNeverAttempted, 1);
  assert.equal(summary.Providers.workday.SelectedRetries, 3);
  assert.equal(summary.Providers.workday.RetryDelayed, 1);
  assert.equal(summary.SelectedListings.Stale, 9);
  for (const reason of ["providerCap", "notDue", "retryBackoff", "absentFromRegistry", "inactiveOrIneligible"]) {
    assert.equal(summary.StaleDeferred[reason].Boards, 1);
  }
  const limited = planBoardSelection(state, { ...options, maxTotal: 1, staleAfterDays: 100 });
  assert.equal(limited.selected.length, 1);
  assert.equal(limited.summary.SelectedListings.Stale, 0);
  assert(planBoardSelection(state, { ...options, maxTotal: 1 }).summary.StaleDeferred.totalCap.Boards >= 1);
  assert.throws(() => planBoardSelection(state, { ...options, staleAfterDays: "invalid" }), /stale-after-days/);
  const acrossDays = new Set();
  for (let day = 0; day < 5; day++) {
    const time = new Date(Date.parse(now) + day * DAY).toISOString();
    const plan = planBoardSelection(state, { ...options, now: time, maxTotal: 1 });
    acrossDays.add(plan.selected[0].BoardKey);
  }
  assert.deepEqual(acrossDays, new Set([small, large, oldest, discovery, good].map(r => r.BoardKey)));
  const log = { ATS: small.ATS, CatalogSlug: small.CatalogSlug, FetchedAt: now, Status: "failed" };
  updateBoardState(state, [log], [], now);
  const failed = planBoardSelection(state, options);
  assert(!failed.selected.includes(small));
  assert.equal(small.LastSuccessAt, observed);
  assert.equal(failed.summary.StaleDeferred.retryBackoff.Boards, 2);
  updateBoardState(state, [{ ...log, Status: "empty" }], [], now);
  assert.equal(planBoardSelection(state, options).summary.StaleDeferred.notDue.Boards, 1);
}

async function main(temp) {
  await testEvidence(temp);
  testPolicy();
}

module.exports = { main };
