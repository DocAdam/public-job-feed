// Bounded evidence for the existing ingestion sidecar. It does not select pay.
const { detectSalary, visibleText } = require("./salary-detect");

const structuredFields = {
  ashby: ["compensation", "salary", "pay"],
  greenhouse: ["pay_ranges", "salary", "compensation"],
  lever: ["salaryRange", "salaryDescription", "salary", "compensation"],
  workday: ["payRate", "salary", "compensation"],
  bamboohr: ["compensation", "salary", "pay"],
  icims: ["compensation", "salary", "pay"],
  talentbrew: ["salary"],
  "direct-employer": ["baseSalary", "estimatedSalary", "salary", "compensation"],
};

function descriptionFields(raw, ats) {
  const first = (...names) => names.find(name => raw[name]) || "";
  const firstText = (...names) => names.find(name => raw[name] !== null && raw[name] !== undefined && String(raw[name]).trim()) || "";
  if (ats === "ashby") return [first("descriptionHtml", "description")].filter(Boolean);
  if (ats === "greenhouse") return [first("content", "description")].filter(Boolean);
  if (ats === "lever") return [first("descriptionPlain", "description"), ...(Array.isArray(raw.lists) && raw.lists.length ? ["lists"] : []), first("additionalPlain", "additional")].filter(Boolean);
  if (ats === "workday") return [firstText("jobDescription", "description")].filter(Boolean);
  if (ats === "bamboohr") return [firstText("description", "jobDescription", "summary")].filter(Boolean);
  if (ats === "icims") return [firstText("description", "jobDescription", "overview")].filter(Boolean);
  if (ats === "talentbrew" || ats === "direct-employer") return [firstText("description")].filter(Boolean);
  return [];
}

function salaryInputField(raw, ats) {
  const candidates = ats === "workday" ? ["payRate", "salary", "compensation"]
    : ats === "ashby" || ats === "bamboohr" || ats === "icims" ? ["compensation", "salary", "pay"]
      : ats === "talentbrew" ? ["salary"] : [];
  const field = candidates.find(name => ats === "ashby" ? Boolean(raw[name]) : raw[name] !== null && raw[name] !== undefined && String(raw[name]).trim());
  if (!field) return "";
  const value = raw[field];
  if (ats === "ashby" && value && typeof value === "object") {
    const part = ["compensationTierSummary", "summary", "range", "value"].find(name => value[name]);
    if (part) return `${field}.${part}`;
  }
  return field;
}

function collectStructured(raw, ats) {
  const fields = [];
  let truncated = false;
  let visited = 0;
  function visit(value, field, depth) {
    if (++visited > 256 || fields.length >= 40 || depth > 6 || field.length > 300) { truncated = true; return; }
    if (value === null || value === undefined) return;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      if (typeof value === "string" && !value.trim()) return;
      const clipped = typeof value === "string" && value.length > 400;
      fields.push({ SourceField: field, RawValue: clipped ? value.slice(0, 400) : value, ...(clipped ? { Truncated: true } : {}) });
      if (clipped) truncated = true;
      return;
    }
    if (Array.isArray(value)) {
      if (value.length > 8) truncated = true;
      value.slice(0, 8).forEach((item, index) => visit(item, `${field}[${index}]`, depth + 1));
    } else if (typeof value === "object") {
      const keys = Object.keys(value);
      if (keys.length > 40) truncated = true;
      for (const key of keys.slice(0, 40)) visit(value[key], `${field}.${key}`, depth + 1);
    }
  }
  for (const field of structuredFields[ats] || []) if (Object.hasOwn(raw, field)) visit(raw[field], field, 0);
  return { Fields: fields, Truncated: truncated };
}

function descriptionWindows(description) {
  const text = visibleText(description);
  const pattern = /(?:[$€£₹]\s*\d|\b(?:USD|CAD|AUD|NZD|SGD|HKD|EUR|GBP|TWD)\s*\d)/gi;
  const windows = [];
  let match, truncated = false, end = -1;
  while ((match = pattern.exec(text))) {
    if (match.index < end) continue;
    if (windows.length === 8) { truncated = true; break; }
    const start = Math.max(0, match.index - 150);
    end = Math.min(text.length, match.index + 270);
    windows.push({ Start: start, Text: text.slice(start, end), BeforeOmitted: start > 0, AfterOmitted: end < text.length });
  }
  return { Windows: windows, Truncated: truncated };
}

function collectCompensationEvidence(raw, row) {
  const fields = collectStructured(raw, row.ATS);
  const inputs = descriptionFields(raw, row.ATS);
  const description = inputs.length ? descriptionWindows(row.Description) : { Windows: [], Truncated: false };
  if (!fields.Fields.length && !fields.Truncated && !description.Windows.length) return undefined;
  const evidence = { Version: 1,
    ...(fields.Fields.length || fields.Truncated ? { Structured: fields } : {}),
    ...(description.Windows.length ? { Description: { SourceField: "normalized.Description", TextRepresentation: "visible_text", InputFields: inputs, ...description } } : {}),
  };
  const selected = visibleText(row.SalaryText);
  if (row.SalaryDetected && selected) {
    const trace = {};
    const replay = detectSalary({ Salary: row.Salary, Description: row.Description }, trace);
    const same = ["SalaryDetected", "SalaryMin", "SalaryMax", "SalaryCurrency", "SalaryPeriod", "SalaryText"]
      .every(name => row[name] === replay[name]);
    const sourceAvailable = trace.SourceField === "normalized.Salary" ? fields.Fields.length > 0
      : trace.SourceField === "normalized.Description" && inputs.length > 0;
    const inputField = trace.SourceField === "normalized.Salary" ? salaryInputField(raw, row.ATS) : "";
    evidence.Selection = { SourceField: same && sourceAvailable ? trace.SourceField : "undetermined",
      ...(same && sourceAvailable && inputField ? { InputField: inputField } : {}), Text: selected.slice(0, 400),
      ...(selected.length > 400 ? { TextTruncated: true } : {}),
      CurrencyBasis: same && sourceAvailable ? trace.CurrencyBasis : "undetermined",
      PeriodBasis: same && sourceAvailable ? trace.PeriodBasis : "undetermined" };
  }
  return evidence;
}

module.exports = { collectCompensationEvidence };
