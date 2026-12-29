const { boardListingCounts, DAY } = require("./board-listing-freshness");
const { enumerateBoardEntries } = require("./board-registry");
const { getAshbySlugFromUrl } = require("./ats/ashby");
const { getBambooHRSlugFromUrl } = require("./ats/bamboohr");
const { getGreenhouseSlugFromUrl } = require("./ats/greenhouse");
const { getICIMSSlugFromUrl } = require("./ats/icims");
const { getLeverSlugFromUrl } = require("./ats/lever");
const { getWorkdaySlugFromUrl } = require("./ats/workday");

const STATUS_INTERVAL_HOURS = {
  GOOD_MATCHES_FOUND: 24,
  JOBS_FOUND: 5 * 24,
  FETCHED_EMPTY: 10 * 24,
  FETCH_FAILED: 24,
  NOT_ATTEMPTED: 0,
  UNSUPPORTED: null,
  CATALOG_ONLY: null,
};

function cleanText(value) {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

function parseTime(value) {
  const timestamp = Date.parse(cleanText(value));
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function isoAfter(timestamp, hours) {
  if (hours === null) return "";
  const base = timestamp || Date.now();
  return new Date(base + hours * 60 * 60 * 1000).toISOString();
}

function getIntervalHours(status, consecutiveFailures = 0) {
  if (status === "FETCH_FAILED") {
    return Math.min(24 * 7, 24 * 2 ** Math.max(0, consecutiveFailures - 1));
  }
  return Object.prototype.hasOwnProperty.call(STATUS_INTERVAL_HOURS, status)
    ? STATUS_INTERVAL_HOURS[status]
    : 7 * 24;
}

function nextCheckAt(status, lastAttemptAt, consecutiveFailures) {
  const hours = getIntervalHours(status, consecutiveFailures);
  if (hours === null) return "";
  if (hours === 0) return new Date(0).toISOString();
  return isoAfter(parseTime(lastAttemptAt), hours);
}

function coverageKey(ats, companyKey) {
  return `${cleanText(ats).toLowerCase()}|${cleanText(companyKey).toLowerCase()}`;
}

function buildCoverageLookup(rows) {
  const byCompany = new Map();
  const byBoard = new Map();
  const slugReaders = {
    ashby: getAshbySlugFromUrl,
    bamboohr: getBambooHRSlugFromUrl,
    greenhouse: getGreenhouseSlugFromUrl,
    icims: getICIMSSlugFromUrl,
    lever: getLeverSlugFromUrl,
    workday: getWorkdaySlugFromUrl,
  };
  for (const row of rows || []) {
    const ats = cleanText(row.ATS).toLowerCase();
    const reader = slugReaders[ats];
    const slug = reader ? reader(row.CareerSiteURL || row.EstimatedFetchURL || "") : "";
    const exactKey = slug ? `${ats}|${cleanText(slug).toLowerCase()}` : "";
    const key = coverageKey(row.ATS, row.CompanyKey);
    const current = byCompany.get(key);
    if (!current || parseTime(row.LastChecked) >= parseTime(current.row.LastChecked)) {
      byCompany.set(key, { row, boardKey: exactKey });
    }
    const exactCurrent = exactKey ? byBoard.get(exactKey) : null;
    if (exactKey && (!exactCurrent || parseTime(row.LastChecked) >= parseTime(exactCurrent.LastChecked))) {
      byBoard.set(exactKey, row);
    }
  }
  return { byBoard, byCompany };
}

function statusFromCoverage(row, fetchEligible) {
  if (!fetchEligible) return "UNSUPPORTED";
  const status = cleanText(row && row.CoverageStatus).toUpperCase();
  return status || "NOT_ATTEMPTED";
}

function newRecord(entry, coverage, now) {
  const status = statusFromCoverage(coverage, entry.FetchEligible);
  const lastAttemptAt = cleanText(coverage && coverage.LastChecked);
  const fetchStatus = cleanText(coverage && coverage.LastFetchStatus).toLowerCase();
  const failures = status === "FETCH_FAILED" ? 1 : 0;
  return {
    BoardKey: entry.BoardKey,
    ATS: entry.ATS,
    CatalogSlug: entry.CatalogSlug,
    Company: entry.Company,
    CompanyKey: entry.CompanyKey,
    BoardURL: entry.BoardURL,
    CrawlPriority: entry.CrawlPriority,
    Active: true,
    FetchEligible: entry.FetchEligible,
    FirstSeenAt: now,
    LastCatalogSeenAt: now,
    CoverageStatus: status,
    LastFetchStatus: fetchStatus,
    LastAttemptAt: lastAttemptAt,
    LastSuccessAt: ["success", "empty"].includes(fetchStatus) ? lastAttemptAt : "",
    LastError: cleanText(coverage && coverage.LastFetchError),
    LastErrorClass: cleanText(coverage && coverage.LastErrorClass),
    JobCount: Number(coverage && coverage.JobsFound) || 0,
    GoodMatchCount: Number(coverage && coverage.GoodMatchesFound) || 0,
    AttemptCount: lastAttemptAt ? 1 : 0,
    ConsecutiveFailures: failures,
    NextCheckAt: nextCheckAt(status, lastAttemptAt, failures),
  };
}

function mergeCoverage(record, coverage) {
  if (!coverage || parseTime(coverage.LastChecked) <= parseTime(record.LastAttemptAt)) return record;
  const status = statusFromCoverage(coverage, record.FetchEligible);
  const fetchStatus = cleanText(coverage.LastFetchStatus).toLowerCase();
  const failures = status === "FETCH_FAILED" ? Math.max(1, record.ConsecutiveFailures || 0) : 0;
  return {
    ...record,
    CoverageStatus: status,
    LastFetchStatus: fetchStatus,
    LastAttemptAt: cleanText(coverage.LastChecked),
    LastSuccessAt: ["success", "empty"].includes(fetchStatus)
      ? cleanText(coverage.LastChecked)
      : record.LastSuccessAt,
    LastError: cleanText(coverage.LastFetchError),
    LastErrorClass: cleanText(coverage.LastErrorClass) || record.LastErrorClass,
    JobCount: Number(coverage.JobsFound) || 0,
    GoodMatchCount: Number(coverage.GoodMatchesFound) || 0,
    ConsecutiveFailures: failures,
    NextCheckAt: nextCheckAt(status, coverage.LastChecked, failures),
  };
}

function syncBoardStateFromEntries(entries, previousState, coverageRows, now = new Date().toISOString()) {
  const previousBoards = Array.isArray(previousState && previousState.Boards) ? previousState.Boards : [];
  const previousByKey = new Map(previousBoards.map((row) => [row.BoardKey, row]));
  const coverage = buildCoverageLookup(coverageRows);
  const activeKeys = new Set(entries.map((entry) => entry.BoardKey));
  const boards = [];

  for (const entry of entries) {
    const companyCoverage = coverage.byCompany.get(coverageKey(entry.ATS, entry.CompanyKey));
    // Keep legacy fallback, but never apply a known different board's coverage.
    const companyCoverageMatches = companyCoverage &&
      (!companyCoverage.boardKey || companyCoverage.boardKey === entry.BoardKey);
    const coverageRow =
      coverage.byBoard.get(entry.BoardKey) ||
      (!["workday", "icims"].includes(entry.ATS) && companyCoverageMatches
        ? companyCoverage.row
        : null);
    const previous = previousByKey.get(entry.BoardKey);
    let record = previous ? { ...previous } : newRecord(entry, coverageRow, now);
    record = {
      ...record,
      ATS: entry.ATS,
      CatalogSlug: entry.CatalogSlug,
      Company: entry.Company,
      CompanyKey: entry.CompanyKey,
      BoardURL: entry.BoardURL,
      CrawlPriority: entry.CrawlPriority,
      Active: true,
      FetchEligible: entry.FetchEligible,
      LastCatalogSeenAt: now,
    };
    if (!entry.FetchEligible) {
      record.CoverageStatus = "UNSUPPORTED";
      record.NextCheckAt = "";
    } else {
      record = mergeCoverage(record, coverageRow);
      if (!record.NextCheckAt) {
        record.NextCheckAt = nextCheckAt(record.CoverageStatus, record.LastAttemptAt, record.ConsecutiveFailures);
      }
    }
    boards.push(record);
  }

  for (const record of previousBoards) {
    if (!activeKeys.has(record.BoardKey)) boards.push({ ...record, Active: false, FetchEligible: false, NextCheckAt: "" });
  }

  boards.sort((a, b) => a.BoardKey.localeCompare(b.BoardKey));
  return {
    Version: 1,
    GeneratedAt: now,
    ActiveBoardCount: boards.filter((row) => row.Active).length,
    FetchEligibleBoardCount: boards.filter((row) => row.Active && row.FetchEligible).length,
    Boards: boards,
  };
}

function syncBoardState(queueRows, previousState, coverageRows, now = new Date().toISOString()) {
  return syncBoardStateFromEntries(
    enumerateBoardEntries(queueRows, { includeIneligible: true }),
    previousState,
    coverageRows,
    now
  );
}

function statusRank(status) {
  const ranks = {
    GOOD_MATCHES_FOUND: 0,
    JOBS_FOUND: 1,
    FETCH_FAILED: 2,
    FETCHED_EMPTY: 3,
    NOT_ATTEMPTED: 4,
  };
  return Object.prototype.hasOwnProperty.call(ranks, status) ? ranks[status] : 9;
}

// Each provider gives two of five places to stale listings. Rotate the first
// place by UTC day so that small caps can also reach each group.
const selectionCycle = ["stale", "oldest", "general", "discovery", "staleCount"];

function planBoardSelection(state, options = {}) {
  const now = parseTime(options.now || new Date().toISOString());
  const keys = options.keys ? new Set(options.keys) : null;
  const total = Number(options.maxTotal) > 0 ? Number(options.maxTotal) : 250;
  const limits = options.perAtsLimits || {};
  const staleDays = Number(options.staleAfterDays ?? 7);
  if (!Number.isFinite(staleDays) || staleDays <= 0) throw new Error("Expected positive stale-after-days");
  const evidence = options.listingEvidence?.byBoard || new Map();
  const groups = new Map();
  const seenEvidence = new Set();
  const summary = {
    StaleAfterDays: staleDays, Sources: options.listingEvidence?.sources || {},
    Providers: {}, StaleDeferred: {}, StaleSelectedBoards: [],
    SelectedListings: { Relevant: 0, Stale: 0, Older7: 0, Older14: 0, StalePublic: 0, StaleFinder: 0 },
  };
  const deferred = (reason, key, stale) => {
    const group = summary.StaleDeferred[reason] ||= { Boards: 0, Listings: 0, Examples: [] };
    group.Boards++;
    group.Listings += stale;
    group.Examples.push(key);
    group.Examples.sort();
    if (group.Examples.length > 5) group.Examples.pop();
  };
  for (const row of state.Boards) {
    if (keys && (!keys.has(row.BoardKey) || (options.keysUnattemptedOnly && Number(row.AttemptCount)))) continue;
    const listings = evidence.get(row.BoardKey);
    const counts = listings && boardListingCounts(listings, parseTime(row.LastSuccessAt), now, staleDays);
    if (listings) seenEvidence.add(row.BoardKey);
    if (!row.Active || !row.FetchEligible) {
      if (counts?.Stale) deferred("inactiveOrIneligible", row.BoardKey, counts.Stale);
      continue;
    }
    const stats = summary.Providers[row.ATS] ||= {
      Due: 0, Candidates: 0, Selected: 0, SelectedDue: 0, SelectedStaleBoards: 0, SelectedStaleListings: 0,
      SelectedNeverAttempted: 0, SelectedRetries: 0, RetryDelayed: 0, OldestUnselectedWaitDays: null, Places: {},
    };
    const next = parseTime(row.NextCheckAt);
    const due = next <= now;
    if (due) stats.Due++;
    const retry = row.CoverageStatus === "FETCH_FAILED";
    if (!due && retry) stats.RetryDelayed++;
    if (!keys && !due && !(options.includeKnownGood === true && row.CoverageStatus === "GOOD_MATCHES_FOUND")) {
      if (counts?.Stale) deferred(retry ? "retryBackoff" : "notDue", row.BoardKey, counts.Stale);
      continue;
    }
    stats.Candidates++;
    const group = groups.get(row.ATS) || [];
    group.push({ row, counts, due, next, rank: statusRank(row.CoverageStatus),
      waitSince: parseTime(row.LastAttemptAt || row.FirstSeenAt), never: !row.LastAttemptAt && !Number(row.AttemptCount) });
    groups.set(row.ATS, group);
  }
  for (const [key, listings] of evidence) {
    if (seenEvidence.has(key) || keys) continue;
    const counts = boardListingCounts(listings, 0, now, staleDays);
    if (counts.Stale) deferred("absentFromRegistry", key, counts.Stale);
  }

  const byKey = (a, b) => a.row.BoardKey.localeCompare(b.row.BoardKey);
  const byWait = (a, b) => a.waitSince - b.waitSince || byKey(a, b);
  const selected = [];
  const chosen = new Set();
  const day = Math.floor(now / DAY);
  const order = [...groups.keys()].sort();
  if (!keys && total < order.length) order.push(...order.splice(0, day % order.length));
  const providers = order.map(ats => {
    const group = groups.get(ats);
    const general = group.sort((a, b) => a.rank - b.rank || a.next - b.next || byKey(a, b));
    const due = keys ? [] : group.filter(item => item.due).sort(byWait);
    const stale = due.filter(item => item.counts?.Stale).sort((a, b) =>
      a.waitSince - b.waitSince || a.counts.Oldest - b.counts.Oldest || byKey(a, b));
    const queues = {
      general,
      discovery: due.filter(item => item.never),
      oldest: due,
      stale,
      // Stable sort retains the wait order for equal counts.
      staleCount: [...stale].sort((a, b) => b.counts.Stale - a.counts.Stale),
    };
    return { queues, cursors: { general: 0, discovery: 0, oldest: 0, stale: 0, staleCount: 0 }, stats: summary.Providers[ats],
      cap: Number(limits[ats]) > 0 ? Number(limits[ats]) : total };
  });
  let progress = true;
  while (selected.length < total && progress) {
    progress = false;
    for (const { queues, cursors, stats, cap } of providers) {
      if (selected.length >= total || stats.Selected >= cap || stats.Selected === stats.Candidates) continue;
      const preferred = keys ? "general" : selectionCycle[(stats.Selected + day) % selectionCycle.length];
      for (const place of preferred === "general" ? ["general"] : [preferred, "general"]) {
        const queue = queues[place];
        while (cursors[place] < queue.length && chosen.has(queue[cursors[place]].row.BoardKey)) cursors[place]++;
        if (cursors[place] === queue.length) continue;
        const item = queue[cursors[place]++];
        chosen.add(item.row.BoardKey);
        selected.push(item.row);
        stats.Selected++;
        stats.Places[place] = (stats.Places[place] || 0) + 1;
        if (item.due) stats.SelectedDue++;
        if (item.never) stats.SelectedNeverAttempted++;
        if (item.row.CoverageStatus === "FETCH_FAILED") stats.SelectedRetries++;
        if (item.counts) {
          if (item.counts.Stale) {
            stats.SelectedStaleBoards++;
            summary.StaleSelectedBoards.push({ BoardKey: item.row.BoardKey, Listings: item.counts.Stale,
              Older7: item.counts.Older7, Older14: item.counts.Older14 });
          }
          stats.SelectedStaleListings += item.counts.Stale;
          for (const key of Object.keys(summary.SelectedListings)) summary.SelectedListings[key] += item.counts[key];
        }
        progress = true;
        break;
      }
    }
  }
  for (const { queues, stats, cap } of providers) {
    for (const item of queues.general) {
      if (chosen.has(item.row.BoardKey)) continue;
      if (item.due && item.waitSince) {
        stats.OldestUnselectedWaitDays = Math.max(stats.OldestUnselectedWaitDays || 0, Math.floor((now - item.waitSince) / DAY));
      }
      if (item.counts?.Stale) deferred(stats.Selected >= cap ? "providerCap" : "totalCap", item.row.BoardKey, item.counts.Stale);
    }
  }
  return { selected, summary };
}

function selectBoards(state, options) {
  return planBoardSelection(state, options).selected;
}

function updateBoardState(state, fetchLogRows, jobRows, now = new Date().toISOString()) {
  const goodCounts = new Map();
  for (const row of jobRows || []) {
    const key = `${cleanText(row.ATS).toLowerCase()}|${cleanText(row.CatalogSlug).toLowerCase()}`;
    if (!key || key.endsWith("|")) continue;
    const current = goodCounts.get(key) || { jobs: 0, good: 0 };
    current.jobs += 1;
    if (row.WriterFitTier === "A" || row.WriterFitTier === "B") current.good += 1;
    goodCounts.set(key, current);
  }

  const byKey = new Map(state.Boards.map((row) => [row.BoardKey, row]));
  for (const log of fetchLogRows || []) {
    const key = `${cleanText(log.ATS).toLowerCase()}|${cleanText(log.CatalogSlug).toLowerCase()}`;
    const record = byKey.get(key);
    if (!record) continue;
    const status = cleanText(log.Status).toLowerCase();
    const counts = goodCounts.get(key) || { jobs: Number(log.JobCount) || 0, good: 0 };
    let coverageStatus = record.CoverageStatus;
    if (status === "success") coverageStatus = counts.good > 0 ? "GOOD_MATCHES_FOUND" : "JOBS_FOUND";
    if (status === "empty") coverageStatus = "FETCHED_EMPTY";
    if (status === "failed") coverageStatus = "FETCH_FAILED";
    if (status === "skipped") coverageStatus = "UNSUPPORTED";
    const failures = status === "failed" ? Number(record.ConsecutiveFailures || 0) + 1 : 0;
    const fetchedAt = cleanText(log.FetchedAt) || now;
    Object.assign(record, {
      CoverageStatus: coverageStatus,
      LastFetchStatus: status,
      LastAttemptAt: fetchedAt,
      LastSuccessAt: ["success", "empty"].includes(status) ? fetchedAt : record.LastSuccessAt,
      LastError: cleanText(log.Error),
      LastErrorClass: cleanText(log.ErrorClass),
      LastDiagnostic: status === "failed" ? (log.Diagnostic || null) : null,
      JobCount: counts.jobs,
      GoodMatchCount: counts.good,
      AttemptCount: Number(record.AttemptCount || 0) + 1,
      ConsecutiveFailures: failures,
      NextCheckAt: nextCheckAt(coverageStatus, fetchedAt, failures),
    });
  }
  state.GeneratedAt = now;
  return state;
}

module.exports = {
  STATUS_INTERVAL_HOURS,
  getIntervalHours,
  nextCheckAt,
  planBoardSelection,
  selectBoards,
  syncBoardState,
  syncBoardStateFromEntries,
  updateBoardState,
};
