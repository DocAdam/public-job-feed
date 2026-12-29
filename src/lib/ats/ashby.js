const { validateBoardPostings } = require("../failure-diagnostics");
const { fetchJson } = require("../http");

function cleanText(value) {
  if (value === null || value === undefined) {
    return "";
  }

  return String(value).trim();
}

function getAshbySlugFromUrl(value) {
  const text = cleanText(value);
  if (!text) {
    return "";
  }

  try {
    const url = new URL(text);
    const parts = url.pathname.split("/").filter(Boolean);
    return parts[0] || "";
  } catch (error) {
    return "";
  }
}

function getAshbyFetchUrl(slug) {
  return `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}`;
}

function validateAshbyResponse(result) {
  return validateBoardPostings(result, {
    listKey: "jobs",
    postingFields: ["title", "jobUrl", "applyUrl"],
  });
}

async function fetchAshbyBoard(slug) {
  const fetchUrl = getAshbyFetchUrl(slug);
  const result = await fetchJson(fetchUrl);
  const jobs = validateAshbyResponse(result);

  return {
    fetchUrl,
    httpStatus: result.status,
    jobs,
    raw: result.data,
  };
}

module.exports = {
  validateAshbyResponse,
  fetchAshbyBoard,
  getAshbyFetchUrl,
  getAshbySlugFromUrl,
};
