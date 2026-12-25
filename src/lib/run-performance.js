// Measurements are optional. Only the owner of a new run creates its evidence directory.
const fs = require("node:fs");
const path = require("node:path");

const reports = path.resolve(__dirname, "../../data/jobs/reports");
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const tick = () => Number(process.hrtime.bigint() / 1000n) / 1000;
function optional(fn) { try { return fn(); } catch { return undefined; } }
function directory(kind, id) {
  if (!["refresh", "index"].includes(kind) || !uuid.test(id || "")) return null;
  return path.join(reports, kind + "-runs", id, "timings");
}

function initialize(kind, id) {
  if (process.env.PJF_TIMINGS_OFF === "1") return;
  require("./board-cooperative-pilot").assertTimingWrite();
  return optional(() => {
    const dir = directory(kind, id);
    fs.mkdirSync(dir, { mode: 0o700, recursive: true });
    return tick();
  });
}

function currentDirectory() {
  if (process.env.PJF_TIMINGS_OFF === "1") return null;
  return process.env.FEED_RUN_ID ? directory("refresh", process.env.FEED_RUN_ID) :
    directory("index", process.env.PJF_INDEX_TIMING_ID);
}

// One small append per processing boundary. Processes never rewrite each other's records.
function begin(name, metrics = {}, dir = currentDirectory(), clock = tick) {
  if (!dir) return null;
  require("./board-cooperative-pilot").assertTimingWrite();
  const start = optional(clock);
  if (start === undefined) return null;
  return (status, details) => {
    require("./board-cooperative-pilot").assertTimingWrite();
    return optional(() => {
      const end = clock();
      const row = { Name: name, Process: /\.[cm]?js$/.test(process.argv[1] || "") ? path.basename(process.argv[1]) : "node", PID: process.pid,
        StartMs: start, EndMs: end, DurationMs: Math.max(0, end - start), Status: status,
        PeakProcessRSSKiB: optional(() => process.resourceUsage().maxRSS) ?? null,
        Metrics: { ...metrics, ...optional(() => details?.()) } };
      fs.appendFileSync(path.join(dir, process.pid + ".jsonl"), JSON.stringify(row) + "\n", {
        flag: fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, mode: 0o600,
      });
    });
  };
}

function measure(name, work, metrics, resultMetrics, outcome) {
  const end = begin(name, metrics);
  if (!end) return work();
  const done = value => { end(optional(() => outcome?.(value)) || "complete", () => resultMetrics?.(value)); return value; };
  const fail = error => { end("failed"); throw error; };
  try {
    const result = work();
    return result && typeof result.then === "function" ? result.then(done, fail) : done(result);
  } catch (error) { return fail(error); }
}

function skipped(name, reason) { begin(name, { Reason: reason })?.("skipped"); }

function artifact(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs].join("/");
}

function canonicalRead(file, stream, operation) {
  if (!/^public-job-feed-latest\.(csv|json)$/.test(path.basename(file))) return null;
  const info = { File: file, Operation: operation };
  const end = begin("canonical.read", info);
  if (!end) return null;
  stream.once("open", fd => {
    info.FileIdentity = optional(() => artifact(fs.fstatSync(fd, { bigint: true }))) ?? null;
  });
  return (status, count) => end(status, () => ({
    BytesRead: stream.bytesRead, ...(count === undefined ? {} : { RecordsParsed: count }),
  }));
}

function copyDatabase(source, work) {
  return measure("history.databaseCopy", work, { Source: path.basename(source) },
    () => ({ LogicalDatabaseBytesCopied: fs.statSync(source).size }));
}

function summarize(start, end, stages, unreadable = 0) {
  stages = stages.filter(row => row.StartMs >= start && row.EndMs <= end)
    .sort((a, b) => a.StartMs - b.StartMs || a.PID - b.PID);
  const reads = new Map();
  const groups = new Map();
  for (const stage of stages) {
    const group = groups.get(stage.Name) || { Name: stage.Name, Calls: 0, ActiveMs: null, lastEnd: -Infinity };
    group.Calls++;
    if (stage.Status !== "skipped") {
      // Union of observed intervals for this name, including overlapping workers.
      group.ActiveMs = (group.ActiveMs || 0) + Math.max(0, stage.EndMs - Math.max(group.lastEnd, stage.StartMs));
      group.lastEnd = Math.max(group.lastEnd, stage.EndMs);
    }
    groups.set(stage.Name, group);
    if (stage.Name !== "canonical.read") continue;
    const m = stage.Metrics;
    // Unknown file identities must never be grouped as repeat reads.
    const id = m.FileIdentity || Symbol();
    const artifactReads = reads.get(id) || { FileIdentity: m.FileIdentity || null, Paths: [], Reads: 0, BytesRead: 0 };
    if (!artifactReads.Paths.includes(m.File)) artifactReads.Paths.push(m.File);
    artifactReads.Reads++;
    artifactReads.BytesRead += m.BytesRead;
    reads.set(id, artifactReads);
  }
  const measured = stages.filter(s => s.Status !== "skipped");
  const memory = measured.map(s => s.PeakProcessRSSKiB).filter(Number.isFinite);
  return { TotalElapsedMs: Math.max(0, end - start), UnreadableRecords: unreadable,
    StageSummary: [...groups.values()].map(({ lastEnd, ...group }) => group),
    LargestInclusiveStages: [...measured].sort((a, b) => b.DurationMs - a.DurationMs).slice(0, 5)
      .map(({ Name, DurationMs, PID }) => ({ Name, DurationMs, PID })),
    MaxObservedProcessRSSKiB: memory.length ? Math.max(...memory) : null, CanonicalArtifacts: [...reads.values()],
    Stages: stages.map(({ StartMs, EndMs, ...stage }) => ({ ...stage, OffsetMs: StartMs - start })) };
}

function collect(kind, id, start) {
  if (!Number.isFinite(start)) return undefined;
  return optional(() => {
    const end = tick();
    if (end < start) return undefined;
    const dir = directory(kind, id);
    const stages = [];
    let unreadable = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !/^\d+\.jsonl$/.test(entry.name)) continue;
      const text = optional(() => fs.readFileSync(path.join(dir, entry.name), "utf8"));
      if (text === undefined) { unreadable++; continue; }
      for (const line of text.trimEnd().split("\n")) {
        const row = optional(() => JSON.parse(line));
        if (row?.Metrics && Number.isFinite(row.StartMs) && Number.isFinite(row.EndMs)) stages.push(row);
        else unreadable++;
      }
    }
    return summarize(start, end, stages, unreadable);
  });
}

function markdown(report) {
  return optional(() => formatMarkdown(report)) || "";
}

function formatMarkdown(report) {
  if (!report) return "";
  const seconds = ms => (ms / 1000).toFixed(2) + " s";
  const rows = report.Stages;
  const counts = status => rows.filter(s => s.Status === status).length;
  const top = report.LargestInclusiveStages.map(s => s.Name + " " + seconds(s.DurationMs)).join(", ");
  const volume = rows.filter(s => ["index.maintenance", "index.release", "shortlist", "consumer.export"].includes(s.Name))
    .map(s => "- " + s.Name + " " + seconds(s.DurationMs) + " " + JSON.stringify(s.Metrics));
  return ["", "## Performance", "", "Recorded run elapsed " + seconds(report.TotalElapsedMs) + ". Stage times include nested and parallel work.",
    "Times for different stage names can overlap. The table combines overlapping intervals within each name.",
    "Largest observed stages (inclusive) — " + (top || "unavailable"),
    "Measured stages — " + counts("complete") + " complete, " + counts("failed") + " failed, " + counts("skipped") + " skipped.",
    "Highest observed process peak RSS (KiB) — " + (report.MaxObservedProcessRSSKiB ?? "unavailable"),
    "",
    "| Stage | Calls | Observed active time |", "| --- | ---: | ---: |",
    ...report.StageSummary.map(s => `| ${s.Name} | ${s.Calls} | ${s.ActiveMs === null ? "skipped" : seconds(s.ActiveMs)} |`),
    "",
    ...volume,
    ...rows.filter(s => ["jobs.classifyAndScore", "jobs.exportValidation", "jobs.writerFit", "consumer.titlePolicy", "consumer.serialize", "release.validateIndex", "release.indexDecision", "index.reuseCheck", "index.maintenanceProof", "history.update", "backup.createPayload"].includes(s.Name))
      .map(s => "- " + s.Name + " " + JSON.stringify(s.Metrics)),
    ...report.CanonicalArtifacts.map(a => "- " + path.basename(a.Paths[0]) + " — " + a.Reads + " recorded reads, " + a.BytesRead + " bytes, file identity " + (a.FileIdentity || "unavailable")),
    ...rows.filter(s => s.Status !== "complete").map(s => "- " + s.Name + " — " + s.Status),
    ...(report.UnreadableRecords ? ["Unreadable timing records — " + report.UnreadableRecords] : []), ""].join("\n");
}

module.exports = { currentDirectory, tick, optional, initialize, measure, begin, skipped, collect, summarize, markdown, canonicalRead, copyDatabase };
