const configuration = require("../config/public-feed-board-exclusions.json");
const { boardKey } = require("./board-registry");

function cleanText(value) {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

function normalizeBoardKey(value) {
  const [ats, slug, ...extra] = cleanText(value).split("|");
  if (extra.length > 0) return "";
  return boardKey(ats, slug);
}

const excludedBoards = new Map();
for (const entry of configuration.ExcludedBoards || []) {
  const key = normalizeBoardKey(entry.BoardKey);
  if (!key) throw new Error(`Invalid public feed board exclusion: ${entry.BoardKey}`);
  if (excludedBoards.has(key)) throw new Error(`Duplicate public feed board exclusion: ${key}`);
  excludedBoards.set(key, { ...entry, BoardKey: key });
}

function getRowBoardKey(row, atsHint = "") {
  if (typeof row === "string") return normalizeBoardKey(row);
  if (!row || typeof row !== "object") return "";

  const savedKey = normalizeBoardKey(row.BoardKey);
  if (savedKey) return savedKey;

  const ats = cleanText(atsHint || row.ATS || row.BestATS || row.Source).toLowerCase();
  const atsSlugFields = {
    ashby: "AshbySlug",
    greenhouse: "GreenhouseSlug",
    lever: "LeverSlug",
    workday: "WorkdaySlug",
    bamboohr: "BambooHRSlug",
    icims: "ICIMSSlug",
  };
  const slug = cleanText(row.CatalogSlug || row[atsSlugFields[ats]]).toLowerCase();
  return boardKey(ats, slug);
}

function getBoardExclusion(row, atsHint = "") {
  return excludedBoards.get(getRowBoardKey(row, atsHint)) || null;
}

function isBoardExcluded(row, atsHint = "") {
  return Boolean(getBoardExclusion(row, atsHint));
}

function filterExcludedBoards(rows, atsHint = "") {
  const included = [];
  const excluded = [];
  for (const row of rows || []) {
    if (isBoardExcluded(row, atsHint)) excluded.push(row);
    else included.push(row);
  }
  return { included, excluded };
}

module.exports = {
  excludedBoards,
  filterExcludedBoards,
  getBoardExclusion,
  getRowBoardKey,
  isBoardExcluded,
};
