function cleanText(value) {
  if (value === null || value === undefined) {
    return "";
  }

  return String(value).trim();
}

function getUrlDetails(value) {
  const text = cleanText(value);
  if (!text) {
    return {
      valid: false,
      host: "",
    };
  }

  try {
    const url = new URL(text);
    return {
      valid: ["http:", "https:"].includes(url.protocol),
      host: url.hostname,
    };
  } catch (error) {
    return {
      valid: false,
      host: "",
    };
  }
}

function getMissingRequiredFields(row) {
  return ["Company", "Title", "URL", "ATS"].filter((field) => !cleanText(row[field]));
}

function validateExportRow(row) {
  const missingRequiredFields = getMissingRequiredFields(row);
  const urlDetails = getUrlDetails(row.URL);
  const descriptionLength = cleanText(row.Description).length;
  const issues = [];
  let flag = "OK";

  if (!cleanText(row.Title)) issues.push("Missing Title");
  if (!cleanText(row.URL)) issues.push("Missing URL");
  if (cleanText(row.URL) && !urlDetails.valid) issues.push("Invalid URL");

  if (issues.length > 0) {
    flag = "BAD_ROW";
  } else {
    if (!cleanText(row.Company)) issues.push("Missing Company");
    if (!cleanText(row.Description)) issues.push("Missing Description");
    if (descriptionLength > 0 && descriptionLength < 100) issues.push("Description under 100 characters");
    if (row.RemoteStatus === "Unknown") issues.push("RemoteStatus Unknown");
    if (row.PossibleDuplicate) issues.push("Possible duplicate");

    if (issues.length > 0) {
      flag = "REVIEW";
    }
  }

  return {
    ExportQualityFlag: flag,
    ExportQualityIssues: issues.join(" | "),
    MissingRequiredFields: missingRequiredFields.join(" | "),
    DescriptionLength: descriptionLength,
    URLValid: urlDetails.valid,
    ApplyURLHost: urlDetails.host,
  };
}

function addExportValidationFields(rows) {
  return rows.map((row) => ({
    ...row,
    ...validateExportRow(row),
  }));
}

function getQualitySummaryRows(rows) {
  return ["OK", "REVIEW", "BAD_ROW"].map((flag) => ({
    ExportQualityFlag: flag,
    Count: rows.filter((row) => row.ExportQualityFlag === flag).length,
  }));
}

const spreadsheetNumbers = new Set([
  "Writer Fit Score", "Age (Days)", "Good Documentation Jobs Count",
  "Coverage Percent", "Jobs Found", "Good Matches Found",
]);
const spreadsheetDates = new Set(["Posted Date", "Last Checked", "Report Run Date"]);
const spreadsheetUrls = new Set(["Apply Link", "Additional Apply Links", "Career Site / ATS URL"]);
const numericCell = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const spreadsheetDate = /^\d{4}-\d{2}-\d{2}(?: (?:[01]\d|2[0-3]):[0-5]\d UTC|T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/;

function encodeSheetText(text) {
  // An initial apostrophe is reserved for text protection. Double an original
  // apostrophe so the consumer can distinguish it from the protection marker.
  const startsWithMarker = /^[\s\p{Cc}\p{Cf}'=+\-@\uFF1D\uFF0B\uFF0D\uFF20]/u.test(text);
  const looksTyped = /^(?:true|false|[$€£¥]?\d[\d.,\s]*(?:e[+-]?\d+|%)?|\d{1,4}[-/:]\d.*|\.\d+)$/i.test(text.trim());
  return startsWithMarker || looksTyped ? `'${text}` : text;
}

function isSpreadsheetUrl(value) {
  if (!/^https?:\/\//i.test(value) || /[\s\p{Cc}\p{Cf}]/u.test(value)) return false;
  try {
    const url = new URL(value);
    return Boolean(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
}

function hyperlinkCell(url) {
  return url ? `=HYPERLINK("${url.replace(/"/g, '""')}","Apply")` : "";
}

// Encoding is only for mapped rows in memory. CSV readers validate the saved
// representation without adding a marker or interpreting arbitrary formulas.
function spreadsheetRows(headers, rows, output, { encoded = false, formulaUrls } = {}) {
  return rows.map((row, index) => Object.fromEntries(headers.map((field) => {
    const fail = (reason) => {
      throw new Error(`${output}: row ${index + 2}, ${field}: ${reason}`);
    };
    const raw = row[field] ?? "";
    const text = typeof raw === "string" ? raw : "";
    if (field === "Apply") {
      const url = formulaUrls?.[index];
      if (typeof url !== "string" || (url && !isSpreadsheetUrl(url)) || raw !== hyperlinkCell(url)) {
        fail("expected a generated HYPERLINK for the corresponding application URL");
      }
      return [field, raw];
    }
    if (spreadsheetNumbers.has(field)) {
      if (raw === "") return [field, raw];
      if ((!encoded && typeof raw === "number" && Number.isFinite(raw)) ||
          (numericCell.test(text) && Number.isFinite(Number(text)))) return [field, raw];
      fail("expected a finite number or blank");
    }
    if (typeof raw !== "string") fail("expected text or blank");
    if (spreadsheetDates.has(field)) {
      if (text && (!spreadsheetDate.test(text) || !Number.isFinite(Date.parse(text)))) fail("expected a date or blank");
      return [field, text];
    }
    if (spreadsheetUrls.has(field)) {
      const urls = field === "Additional Apply Links" ? text.split(" | ") : [text];
      if (text && !urls.every(isSpreadsheetUrl)) fail("expected a plain HTTP or HTTPS URL");
      return [field, text];
    }
    if (text.includes("\0")) fail("NUL is not supported in spreadsheet text");
    if (encoded) {
      const original = text.startsWith("'") ? text.slice(1) : text;
      if (encodeSheetText(original) !== text || text.includes("\r")) fail("invalid literal-text representation");
      return [field, text];
    }
    // The shared CSV parser uses LF for all line breaks, including inside cells.
    return [field, encodeSheetText(text.replace(/\r\n?/g, "\n"))];
  })));
}

module.exports = {
  addExportValidationFields,
  getQualitySummaryRows,
  spreadsheetRows,
  validateExportRow,
};
