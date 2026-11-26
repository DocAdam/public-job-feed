function cleanText(value) {
  if (value === null || value === undefined) {
    return "";
  }

  return String(value).trim();
}

function visibleText(value) {
  return cleanText(value)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&ndash;|&#8211;/gi, "–")
    .replace(/&mdash;|&#8212;/gi, "—")
    .replace(/\s+/g, " ")
    .trim();
}

function parseMoneyValue(value, suffix) {
  const numeric = Number(String(value).replace(/,/g, ""));

  if (!Number.isFinite(numeric)) {
    return "";
  }

  if (suffix && suffix.toLowerCase() === "k") {
    return Math.round(numeric * 1000);
  }

  return Math.round(numeric);
}

function getSalaryPeriod(min, max) {
  if ((Number(min) || 0) > 20000 || (Number(max) || 0) > 20000) {
    return "annual";
  }

  return "";
}

function findSalaryMatch(text) {
  const patterns = [
    /(\$)\s*([0-9]{2,3}(?:,[0-9]{3})+|[0-9]{2,3})(k?)\s*(?:-|–|—|to)\s*\$?\s*([0-9]{2,3}(?:,[0-9]{3})+|[0-9]{2,3})(k?)/i,
    /(\$)\s*([0-9]+)(k)\s*(?:-|–|—|to)\s*\$?\s*([0-9]+)(k)/i,
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) {
      return match;
    }
  }

  return null;
}

function detectSalary(job) {
  const text = [job.Salary, job.Compensation, job.PayRange, job.Description]
    .map(visibleText)
    .filter(Boolean)
    .join(" ");
  const match = findSalaryMatch(text);

  if (!match) {
    return {
      SalaryDetected: false,
      SalaryMin: "",
      SalaryMax: "",
      SalaryCurrency: "",
      SalaryPeriod: "",
      SalaryText: "",
      SalaryReviewReason: "No salary range detected",
    };
  }

  const min = parseMoneyValue(match[2], match[3]);
  const max = parseMoneyValue(match[4], match[5]);

  return {
    SalaryDetected: true,
    SalaryMin: min,
    SalaryMax: max,
    SalaryCurrency: match[1] === "$" ? "USD" : "",
    SalaryPeriod: getSalaryPeriod(min, max),
    SalaryText: match[0],
    SalaryReviewReason: "Compensation range detected",
  };
}

function getStatedSalaryUnits(job) {
  const range = visibleText(job.SalaryText);
  if (!range) return {};
  const text = [job.Salary, job.Description].map(visibleText).filter(Boolean).join(" ");
  const index = text.indexOf(range);
  if (index < 0 || text.indexOf(range, index + range.length) >= 0) return {};
  const before = text.slice(Math.max(0, index - 60), index);
  const after = text.slice(index + range.length, index + range.length + 60);
  const Currency = before.match(/\b(USD|CAD|AUD|NZD|SGD|HKD)\s*$/)?.[1];
  const hourly = /\b(?:hourly|per hour)\s+(?:range|rate)\s*:\s*$/i.test(before) || /^\s*(?:\/\s*)?(?:hourly|per hour|an hour)\b/i.test(after);
  const annual = /\bannual\s+(?:range|salary)\s*:\s*$/i.test(before) || /^\s*(?:\/\s*)?(?:annually|annual|per year|a year)\b/i.test(after);
  const Period = hourly === annual ? undefined : hourly ? "hourly" : "annual";
  return {
    ...(Currency ? { Currency } : {}),
    ...(Period ? { Period } : {}),
    ...((Currency || Period) ? { Evidence: `${before}${range}${after}`.trim() } : {}),
  };
}

module.exports = {
  detectSalary,
  getStatedSalaryUnits,
  visibleText,
};
