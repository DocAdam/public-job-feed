const fs = require("fs/promises");
const { decodeHtmlEntities } = require("./html-entities");

function cleanText(value) {
  if (value === null || value === undefined) {
    return "";
  }

  return String(value).trim();
}

function normalizeTitle(value) {
  return cleanText(value)
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[-_/]/g, " ")
    .replace(/[!"#$%'()*+,.:;<=>?@[\\\]^`{|}~]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// The saved batch title remains the source for identity. This value is for release.
function cleanDisplayTitle(value, { decodeEntities = true } = {}) {
  let title = cleanText(value);
  // Preserve nested entities so a second cleanup cannot decode another layer.
  if (decodeEntities) title = title.replace(/&(?:#(?:\d+|x[0-9a-f]+)|[a-z]+);/gi, (entity, offset, source) => {
    const decoded = decodeHtmlEntities(entity);
    if (decoded === "&" && /^(?:#[0-9]+|#x[0-9a-f]+|amp|quot|apos|nbsp|ndash|mdash|lt|gt);/i.test(source.slice(offset + entity.length))) return entity;
    return decoded;
  });
  title = title.replace(/\s+/g, " ").trim();
  let previous;
  do {
    previous = title;
    title = title.replace(/^\(\d{1,8}\)\s+(?=\S)/, "").replace(/^\[WEBTOON\]\s+/i, "");
    if (/^\*\*[^*]+\*\*$/.test(title)) title = title.slice(2, -2).trim();
    else if (/^\*[^*]+\*$/.test(title)) title = title.slice(1, -1).trim();
  } while (title !== previous);
  return title;
}

function getTokenList(normalizedTitle) {
  return cleanText(normalizedTitle).split(" ").filter(Boolean);
}

function parseJobTitlesMarkdown(markdown) {
  const records = [];
  let currentCategory = "";

  for (const line of markdown.split(/\r?\n/)) {
    const headingMatch = line.match(/^#{1,6}\s+(.+?)\s*$/);
    if (headingMatch) {
      currentCategory = cleanText(headingMatch[1]);
      continue;
    }

    const bulletMatch = line.match(/^\s*[-*+]\s+(.+?)\s*$/);
    if (!bulletMatch) {
      continue;
    }

    const title = cleanText(bulletMatch[1]);
    const normalizedTitle = normalizeTitle(title);

    if (!title || !normalizedTitle) {
      continue;
    }

    records.push({
      Category: currentCategory,
      Title: title,
      NormalizedTitle: normalizedTitle,
      TokenList: getTokenList(normalizedTitle),
    });
  }

  return records;
}

async function readJobTitles(filePath) {
  const markdown = await fs.readFile(filePath, "utf8");
  return parseJobTitlesMarkdown(markdown);
}

function getJobTitleSummary(records, generatedAt) {
  const categories = new Set(records.map((record) => record.Category).filter(Boolean));
  const normalizedTitles = new Set(records.map((record) => record.NormalizedTitle).filter(Boolean));
  const duplicateTitles = records.length - normalizedTitles.size;
  const summary = {
    GeneratedAt: generatedAt,
    TotalTitles: records.length,
    UniqueCategories: categories.size,
    UniqueNormalizedTitles: normalizedTitles.size,
    DuplicateNormalizedTitles: duplicateTitles,
  };

  for (const category of Array.from(categories).sort((a, b) => a.localeCompare(b))) {
    const key = `${category.replace(/[^A-Za-z0-9]+/g, "")}Count`;
    summary[key] = records.filter((record) => record.Category === category).length;
  }

  return summary;
}

function toCsvTitleRows(records) {
  return records.map((record) => ({
    ...record,
    TokenList: record.TokenList.join(" | "),
  }));
}

module.exports = {
  cleanDisplayTitle,
  getJobTitleSummary,
  normalizeTitle,
  parseJobTitlesMarkdown,
  readJobTitles,
  toCsvTitleRows,
};
