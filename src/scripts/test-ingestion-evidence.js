const outbound = require("../lib/outbound-http");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { collectDateEvidence, collectIngestionEvidence, linkCanonicalDateEvidence, mergeIngestionEvidence } = require("../lib/ingestion-evidence");
const { reviewPostingDetail } = require("../lib/posting-detail-review");
const { buildJobExportArtifacts } = require("../lib/job-export");
const { normalizeAshbyJob, normalizeGreenhouseJob, normalizeLeverJob, normalizeWorkdayJob, normalizeBambooHRJob, normalizeICIMSJob } = require("../lib/jobs-normalize");
const { detectSalary, getStatedSalaryUnits, visibleText } = require("../lib/salary-detect");
const { fetchOneAtsRow, getOutputPaths, writeBatchOutputs, mergeJobs } = require("./fetch-batch-jobs");

async function main() {
  const observedAt = "2026-11-26T13:11:40Z";
  const dateEvidence = collectDateEvidence({ postedOn: "Posted 30+ Days Ago", startDate: "2026-10-15", updated: "Tempe, AZ" }, "workday", "https://example.test/job", observedAt);
  assert.deepEqual(dateEvidence.map(({ Meaning, Precision }) => [Meaning, Precision]), [["publication", "relative"], ["start", "day"], ["edit", "unrecognized"]]);
  assert.equal(dateEvidence[0].MaxDaysAgo, null);
  assert.equal(dateEvidence[0].ObservedAt, observedAt);
  assert.equal(collectDateEvidence({ postedOn: "Vor mehr als 30 Tagen ausgeschrieben" }, "workday", "", observedAt)[0].MinDaysAgo, 31);
  assert.equal(collectDateEvidence({ postedOn: "2026-02-31" }, "workday", "", observedAt)[0].Precision, "unrecognized");
  assert.deepEqual(collectDateEvidence({}, "workday", "", observedAt), []);
  // The selected flat date stays unchanged; the sidecar identifies its source
  // only when one recognized source value supports the link.
  const dateContext = { company: "Fixture", companyKey: "fixture", catalogSlug: "fixture",
    fetchedAt: "2026-12-31T23:59:59-05:00", fetchUrl: "https://example.test/api", boardUrl: "https://example.test/jobs" };
  const dateCases = [
    [normalizeGreenhouseJob, { title: "Writer", absolute_url: "https://example.test/1", updated_at: "2026-12-31T23:59:59-05:00" }, "edit", "timestamp", "updated_at"],
    [normalizeGreenhouseJob, { title: "Writer", absolute_url: "https://example.test/1", created_at: "2026-02-28", updated_at: "2026-03-01" }, "creation", "date", "created_at"],
    [normalizeWorkdayJob, { title: "Writer", externalPath: "/job/1", startDate: "2026-02-28" }, "start", "date", "startDate"],
    [normalizeWorkdayJob, { title: "Writer", externalPath: "/job/1", updated: "2026-12-31T23:59:59Z" }, "edit", "timestamp", "updated"],
    [normalizeLeverJob, { text: "Writer", hostedUrl: "https://example.test/1", createdAt: 1767225600000 }, "creation", "timestamp", "createdAt"],
    [normalizeAshbyJob, { title: "Writer", jobUrl: "https://example.test/1", publishedAt: "2026-02-28" }, "publication", "date", "publishedAt"],
  ];
  for (const [normalize, raw, meaning, precision, field] of dateCases) {
    const row = normalize(raw, dateContext, []);
    const before = JSON.stringify(row);
    const evidence = collectIngestionEvidence(raw, row, dateContext);
    assert.equal(JSON.stringify(row), before);
    assert.deepEqual([evidence.DateSelection.Status, evidence.DateSelection.Meaning, evidence.DateSelection.Precision], ["linked", meaning, precision]);
    assert.equal(evidence.Dates[evidence.DateSelection.EvidenceIndexes[0]].SourceField, field);
    assert.equal(evidence.ObservedAt, dateContext.fetchedAt);
    assert.equal(evidence.Dates[evidence.DateSelection.EvidenceIndexes[0]].ObservedAt, dateContext.fetchedAt);
  }
  for (const [rawValue, min, max, precision] of [["Posted Today", 0, 0, "relative_age"], ["Posted Yesterday", 1, 1, "relative_age"],
    ["Posted 7 Days Ago", 7, 7, "relative_age"], ["Posted 30+ Days Ago", 30, null, "lower_bound_age"],
    ["Vor mehr als 30 Tagen ausgeschrieben", 31, null, "lower_bound_age"]]) {
    for (const time of [dateContext.fetchedAt, "2027-01-01T05:00:01Z"]) {
      const raw = { title: "Writer", externalPath: "/job/1", postedOn: rawValue };
      const context = { ...dateContext, fetchedAt: time };
      const row = normalizeWorkdayJob(raw, context, []);
      const evidence = collectIngestionEvidence(raw, row, context);
      assert.equal(row.DatePosted, rawValue);
      assert.deepEqual([evidence.DateSelection.Status, evidence.DateSelection.Meaning, evidence.DateSelection.Precision], ["linked", "publication", precision]);
      assert.deepEqual([evidence.Dates[0].MinDaysAgo, evidence.Dates[0].MaxDaysAgo, evidence.Dates[0].ObservedAt], [min, max, time]);
      assert.equal(Object.hasOwn(evidence.Dates[0], "Value"), false);
    }
  }
  for (const rawValue of ["Tempe, AZ", "2026-02-31"]) {
    const raw = { title: "Writer", externalPath: "/job/1", postedOn: rawValue };
    const row = normalizeWorkdayJob(raw, dateContext, []);
    const evidence = collectIngestionEvidence(raw, row, dateContext);
    assert.equal(row.DatePosted, rawValue);
    assert.deepEqual(evidence.DateSelection, { Status: "unrecognized", Meaning: "unknown", Precision: "unknown", EvidenceIndexes: [0] });
  }
  const ambiguousRaw = { title: "Writer", absolute_url: "https://example.test/1", first_published: "2026-02-28", updated_at: "2026-02-28" };
  const ambiguousRow = normalizeGreenhouseJob(ambiguousRaw, dateContext, []);
  assert.deepEqual(collectIngestionEvidence(ambiguousRaw, ambiguousRow, dateContext).DateSelection,
    { Status: "ambiguous", Meaning: "unknown", Precision: "unknown", EvidenceIndexes: [0, 1] });
  const ignoredRaw = { title: "Writer", externalPath: "/job/1", datePosted: "2026-02-28" };
  const ignoredRow = normalizeWorkdayJob(ignoredRaw, dateContext, []);
  assert.deepEqual(collectIngestionEvidence(ignoredRaw, ignoredRow, dateContext).DateSelection,
    { Status: "not_selected", Meaning: "unknown", Precision: "unknown", EvidenceIndexes: [] });
  assert.equal(linkCanonicalDateEvidence({ ATS: "workday", DatePosted: "2026-02-28" }, []), undefined);
  assert.equal(collectIngestionEvidence({}, { ...ignoredRow, DatePosted: "2026-02-28" }, dateContext).DateSelection, undefined);
  assert.equal(linkCanonicalDateEvidence({ ATS: "workday", DatePosted: "other" }, dateEvidence).Status, "unresolved");
  assert.equal(linkCanonicalDateEvidence({ ATS: "workday", DatePosted: "Posted Today" }, [{ SourceField: "postedOn", RawValue: "Posted Today", Precision: "relative" }]).Meaning, "unknown");
  const unanchoredRaw = { title: "Writer", externalPath: "/job/1", postedOn: "Posted Today" };
  const unanchoredContext = { ...dateContext, fetchedAt: "" };
  const unanchored = collectIngestionEvidence(unanchoredRaw, normalizeWorkdayJob(unanchoredRaw, unanchoredContext, []), unanchoredContext);
  assert.equal(unanchored.Dates[0].ObservedAt, "");
  assert.equal(Object.hasOwn(unanchored.Dates[0], "Value"), false);
  const cadPay = getStatedSalaryUnits({ SalaryText: "$100,000- $120,000", Description: "The typical base salary range for this position is CAD $100,000- $120,000 annually." });
  assert.deepEqual([cadPay.Currency, cadPay.Period], ["CAD", "annual"]);
  assert.equal(getStatedSalaryUnits({ SalaryText: "$80-100", Description: "This position is paid on an hourly basis, at a rate of $80-100 per hour." }).Period, "hourly");
  assert.deepEqual(getStatedSalaryUnits({ SalaryText: "$20-30", Description: "Interviews in CA. Range $20-30." }), {});

  const salaryCases = [
    ["CAD $80,000 - $100,000 per year", 80000, 100000, "CAD", "annual"],
    ["$80 - $100 per hour", 80, 100, "USD", "hourly"],
    ["USD $80,000 - $100,000 annually", 80000, 100000, "USD", "annual"],
    ["AUD $80,000 - $100,000 per year", 80000, 100000, "AUD", "annual"],
    ["NZD $80,000 - $100,000 per year", 80000, 100000, "NZD", "annual"],
    ["SGD $80,000 - $100,000 per year", 80000, 100000, "SGD", "annual"],
    ["HKD $80,000 - $100,000 per year", 80000, 100000, "HKD", "annual"],
    ["$80,000 - $100,000", 80000, 100000, "USD", "annual"],
    ["$80 - $100", 80, 100, "USD", ""],
    ["CAD $80,000 - $100,000 USD per year", 80000, 100000, "", "annual"],
    ["annual salary: $80,000 - $100,000 per hour", 80000, 100000, "USD", ""],
    ["$80,000 - $100,000 per month", 80000, 100000, "USD", ""],
    ["$80,000 - $100,000 monthly.", 80000, 100000, "USD", ""],
    ["Base salary USD $80,000 - $100,000 annually. Bonus CAD $10,000 - $20,000 per hour.", 80000, 100000, "USD", "annual"],
    ["Base $80,000 - $100,000. Equity CAD $10,000 - $20,000 per hour.", 80000, 100000, "USD", "annual"],
    ["$70k - $90k per year Monthly performance bonus opportunities", 70000, 90000, "USD", "annual"],
    ["$85,000 - $100,000 Monthly clinical and leadership bonus opportunities", 85000, 100000, "USD", "annual"],
    ["New York City: $90,000 - $105,000 A Day in the Life: Write documentation", 90000, 105000, "USD", "annual"],
    ["Salary Range $120,000 - $250,000 USD Hourly Range $21 - $121 USD", 120000, 250000, "USD", "annual"],
    ["Salary/Hourly Rate: $95,000 - $110,000", 95000, 110000, "USD", ""],
    ["$98,000 - $118,960 annually/per hour", 98000, 118960, "USD", ""],
  ];
  for (const [Salary, min, max, currency, period] of salaryCases) {
    const result = detectSalary({ Salary });
    assert.deepEqual([result.SalaryMin, result.SalaryMax, result.SalaryCurrency, result.SalaryPeriod],
      [min, max, currency, period], Salary);
    assert.ok(Salary.includes(result.SalaryText), Salary);
  }
  assert.equal(detectSalary({ Salary: "$80 - $100", Description: "Bonus CAD $80 - $100 per hour." }).SalaryPeriod, "");
  assert.equal(detectSalary({ Salary: "$80 - $100", Description: "Bonus CAD $80 - $100 per hour." }).SalaryCurrency, "USD");
  assert.equal(detectSalary({ Salary: "CAD", Compensation: "$80 - $100 per hour" }).SalaryCurrency, "USD");
  // Saved description excerpts: the amounts describe sales and a benefit.
  const incident = "Deals typically land in the $40k–$50k range with a clear path into six figures.";
  const studentLoan = "Student loan repayment assistance or 529 college savings plan (full-time attorneys after one year with the firm) $100-$200/month Paid parental leave at base pay";
  for (const Description of [incident, studentLoan, "Customer contracts range from $40k–$50k.", "Technology reimbursement: $100-$200.",
    "Typical deals are $20K - 40K ACV. Proven success closing $20K–$40K ACV deals.",
    "Typical deals range from $5K to $15K. Manage a portfolio of $5K–$15K deals.",
    "Deals run $100K to $500K. Base $100-140,000."]) {
    assert.equal(detectSalary({ Description }).SalaryDetected, false, Description);
  }
  const contextCases = [
    ["Deals typically land in the $40k–$50k range. The annual base salary is $120k–$160k.", 120000, 160000],
    ["Annual base salary is $120k–$160k. Benefits include student loan assistance of $100-$200 per month.", 120000, 160000],
    ["We close customer contracts worth $40k–$50k, and pay a base salary of $120k–$160k.", 120000, 160000],
    ["Sales commission: $40k–$50k annually.", 40000, 50000],
    ["On-target earnings (OTE): $120k–$160k annually.", 120000, 160000],
    ["The role pays $80 - $100 per hour.", 80, 100],
    ["Tuition reimbursement and student loan repayment Pay rate: $33-41/hr.", 33, 41],
    ["Guide Through the Sales Transaction Process Pay: $27-$33 per hour.", 27, 33],
    ["Impact: driving $500K+ ACV enterprise deals Reward: $80,000–$100,000 base with $110,000–$130,000 OTE.", 80000, 100000],
    ["Close enterprise deals. SDR comp: base $55k-$60k, OTE $85k-$90k.", 55000, 60000],
  ];
  for (const [Description, min, max] of contextCases) {
    const result = detectSalary({ Description });
    assert.deepEqual([result.SalaryDetected, result.SalaryMin, result.SalaryMax], [true, min, max], Description);
  }
  for (const Description of [
    "Deals run $50k-$100k. OTE: $200k-$300k annually.",
    "Deals run $50k-$100k. Compensation is $200k-$300k OTE.",
    "Deals run $50k-$100k. On-target earnings range is $200k-$300k.",
  ]) {
    const result = detectSalary({ Description });
    assert.deepEqual([result.SalaryMin, result.SalaryMax], [200000, 300000]);
    assert.match(result.SalaryText, /OTE|on-target earnings/i);
    assert.ok(Description.includes(result.SalaryText));
  }
  const separateOte = detectSalary({ Description: "Deals run $50k-$100k. Base pay of $120,000-$180,000 OTE $300,000 to $350,000." });
  assert.equal(separateOte.SalaryText, "$120,000-$180,000");
  const commission = detectSalary({ Description: "Deals run $50k-$100k. Commission: $20k-$30k." });
  assert.equal(commission.SalaryText, "Commission: $20k-$30k");
  // Saved SpaceX, Robots and Pencils, and Cascade Management formats.
  const formattedRanges = [
    ["Pay Range: Level 1: $100,000.00 - $135,000.00 Level 2: $115,000.00 - $165,000.00", 100000, 135000, "USD", "", "$100,000.00 - $135,000.00"],
    ["The salary range for this role is $126,000. USD - $174,000. USD", 126000, 174000, "USD", "", "$126,000. USD - $174,000. USD"],
    ["Compensation: $19.00-26.00 Schedule: Monday-Friday", 19, 26, "USD", "", "$19.00-26.00"],
    ["Hourly pay $19.25 – $26.75 per hour", 19.25, 26.75, "USD", "hourly", "$19.25 – $26.75"],
    ["Hourly pay $19.25 – $26.75/hr", 19.25, 26.75, "USD", "hourly", "$19.25 – $26.75"],
    ["Salary $100,000.00 – $135,000.00/year", 100000, 135000, "USD", "annual", "$100,000.00 – $135,000.00"],
    ["Salary: USD $20.25 - USD $25.50 per hour", 20.25, 25.5, "USD", "hourly", "$20.25 - USD $25.50"],
    ["Salary: CAD $100,000.00 – $125,000.00 CAD per year", 100000, 125000, "CAD", "annual", "$100,000.00 – $125,000.00 CAD"],
    ["Salary: USD $20.25 - CAD $25.50 per hour", 20.25, 25.5, "", "hourly", "$20.25 - CAD $25.50"],
    ["Salary: $20.25 - $25.50 per day", 20.25, 25.5, "USD", "", "$20.25 - $25.50"],
    ["Salary: $20.25 - $25.50/hr and per year", 20.25, 25.5, "USD", "", "$20.25 - $25.50"],
    ["Salary: $20.25 - $25.50/hr or monthly", 20.25, 25.5, "USD", "", "$20.25 - $25.50"],
    ["Salary: $19-$22.50 per hour", 19, 22.5, "USD", "hourly", "$19-$22.50"],
    ["Deals $40.00-$50.00. Salary $80.00-$100.00 per hour", 80, 100, "USD", "hourly", "$80.00-$100.00"],
  ];
  for (const [Description, min, max, currency, period, text] of formattedRanges) {
    const result = detectSalary({ Description });
    assert.deepEqual([result.SalaryMin, result.SalaryMax, result.SalaryCurrency, result.SalaryPeriod, result.SalaryText],
      [min, max, currency, period, text], Description);
  }
  for (const [Description, currency, period] of [
    ["Pay: $110,000.00 - $130,000.00/per year", "USD", "annual"],
    ["The annual base salary range for this position is $88,000.00 - $115,000.00", "USD", "annual"],
    ["The target hourly range is $46.15 - $50.71", "USD", "hourly"],
    ["Salary: CAD $20.25 - $25.50/hour", "CAD", "hourly"],
    ["Salary: $20 - $30/hr", "USD", "hourly"],
    ["Salary: $20 - $30/yr", "USD", "annual"],
    ["Salary: $20 - $30 per annum", "USD", "annual"],
    ["Salary: $20 - $30 per month", "USD", ""],
    ["Salary: $100,000 - $200,000/month", "USD", ""],
    ["Salary: $85,000 - $110,000 PHP/month", "", ""],
    ["Mexico Monthly Pay Range $147,000 — $183,000 MXN", "", ""],
    ["Base salary $43,500 - $45,000 PLN gross per month", "", ""],
    ["Compensation $20,950 - $24,174 GBP for the duration of the program", "", ""],
    ["Salary: $20 - $30/hour and per year", "USD", ""],
    ["Salary: USD $20.25 - CAD $25.50 per hour", "", "hourly"],
    ["Salary: $20.25 - $25.50 TWD", "", ""],
    ["NPR Pay Range $102,500 — $102,500 USD NPR is an Equal Opportunity Employer", "USD", "annual"],
    ["Time commitment: 40 hours per week Target rate: $60–$80 per hour", "USD", "hourly"],
    ["Weekly pay $45-$55 per hour", "USD", "hourly"],
    ["Hourly position, paid bi-weekly $88.00 to $89.87/hr", "USD", "hourly"],
    ["Pay Rate for direct therapy: $21.50 - $22.50 per hour Pay Rate for supervision: $25.50 - $26.50 per hour", "USD", "hourly"],
    ["T05 / Senior Technician: $66.89 - $80.27 per hour Pay Range $57.90 - $80.27 USD", "USD", "hourly"],
    ["Estimated Hourly Pay Range $130,000 — $260,000 USD Annual Pay Range At Company", "USD", "hourly"],
    ["5 days per week The compensation for this position is $40,000-$50,000 plus overtime", "USD", "annual"],
    ["Salary: EUR $20.25 - $25.50", "", ""],
    ["Salary: eur $20.25 - $25.50", "", ""],
    ["Salary: $85,000 - $110,000 php/month", "", ""],
    ["Salary: $20 - $30 all applicants qualify", "USD", ""],
    ["Salary: $20.25 - $25.50", "USD", ""],
  ]) {
    const result = detectSalary({ Description });
    assert.deepEqual([result.SalaryCurrency, result.SalaryPeriod], [currency, period], Description);
  }
  assert.equal(getStatedSalaryUnits({ SalaryText: "$20 - $30", Description: "Salary $20 - $30 per annum" }).Period, "annual");
  assert.equal(getStatedSalaryUnits({ SalaryText: "$20 - $30", Description: "Salary $20 - $30/hr" }).Period, "hourly");
  const mixedUnsupported = getStatedSalaryUnits({ SalaryText: "$20 - $30", Description: "EUR $20 - $30 USD" });
  assert.equal(mixedUnsupported.Currency, undefined);
  assert.equal(mixedUnsupported.UnsupportedCurrency, true);
  assert.equal(detectSalary({ Description: "Customer deals total $40.00-$50.00 ACV." }).SalaryDetected, false);
  assert.deepEqual([detectSalary({ Salary: "$19.25 - $26.75" }).SalaryMin, detectSalary({ Salary: "$19.25 - $26.75" }).SalaryCurrency], [19.25, "USD"]);
  assert.equal(detectSalary({ Salary: "$19.25", Description: "- $26.75 per hour" }).SalaryDetected, false);
  assert.equal(detectSalary({ Salary: "OTE", Description: "Compensation: $19.25 - $26.75" }).SalaryText, "$19.25 - $26.75");
  assert.equal(detectSalary({ Salary: "CAD", Description: "Compensation: $19.25 - $26.75" }).SalaryCurrency, "USD");
  assert.equal(detectSalary({ Salary: "$19.25 - $26.75", Description: "OTE" }).SalaryText, "$19.25 - $26.75");
  assert.equal(detectSalary({ Description: "Salary $20.00-$30.123." }).SalaryDetected, false);
  assert.equal(detectSalary({ Description: "Salary $80k-$100k. Pay range $100,000.00-$135,000.00." }).SalaryText, "$80k-$100k");
  assert.equal(detectSalary({ Description: "The US base salary range (this does not include bonus, equity and benefits): $27.69 — $27.69 USD" }).SalaryText, "$27.69 — $27.69 USD");
  assert.equal(detectSalary({ Description: "Annual OTE Salary $97,877.50 — $148,050 USD" }).SalaryText, "OTE Salary $97,877.50 — $148,050 USD");
  assert.equal(detectSalary({ Description: "OTE (On Target Earning) $212,004.29 — $294,450.54 USD" }).SalaryText, "OTE (On Target Earning) $212,004.29 — $294,450.54 USD");
  assert.equal(detectSalary({ Description: "On-target Earnings OR Base Salary range (Nashville, TN) $20.68 — $25.95 USD" }).SalaryText, "On-target Earnings OR Base Salary range (Nashville, TN) $20.68 — $25.95 USD");
  assert.equal(detectSalary({ Description: "Additional benefits: overtime $21.50- $30.00/hr., shift incentives, travel fees, and mileage pay." }).SalaryText, "overtime $21.50- $30.00");
  assert.equal(detectSalary({ Description: "Our expected cash compensation (salary + commission if applicable) range for this role is: $105,400.00 - $124,000.00" }).SalaryText, "cash compensation (salary + commission if applicable) range for this role is: $105,400.00 - $124,000.00");
  assert.equal(detectSalary({ Description: "The total annual remuneration range is $1.7 - $2.0 MM TWD." }).SalaryDetected, false);
  assert.equal(detectSalary({ Description: "Pay: $17-17.50 M-F Location: Taneytown" }).SalaryMax, 17.5);
  assert.equal(detectSalary({ Description: "Compensation $7000 - $12000 USD per month" }).SalaryDetected, false);
  for (const Salary of ["", null, undefined, "not a salary", "$--", {}]) {
    const result = detectSalary({ Salary });
    assert.deepEqual([result.SalaryDetected, result.SalaryMin, result.SalaryMax, result.SalaryCurrency, result.SalaryPeriod],
      [false, "", "", "", ""]);
  }

  // Compensation provenance stays in the sidecar and never changes salary selection.
  const evidenceContext = { company: "Fixture", companyKey: "fixture", catalogSlug: "fixture", fetchedAt: observedAt,
    fetchUrl: "https://example.test/api", boardUrl: "https://example.test/jobs" };
  const providers = [
    ["ashby", normalizeAshbyJob, { title: "Technical Writer", jobUrl: "https://example.test/1", compensation: { compensationTierSummary: "CAD $80,000 - $100,000 per year", tiers: [{ currency: "CAD", min: 80000, max: 100000, interval: "year" }] }, description: "Salary USD $120,000 - $140,000 per year" }, "compensation.tiers[0].currency"],
    ["greenhouse", normalizeGreenhouseJob, { title: "Technical Writer", absolute_url: "https://example.test/2", pay_ranges: [{ min_cents: 8000000, max_cents: 10000000, currency_type: "USD" }], content: "Base salary $80,000 - $100,000 per year" }, "pay_ranges[0].currency_type"],
    ["lever", normalizeLeverJob, { text: "Technical Writer", hostedUrl: "https://example.test/3", salaryRange: { min: 80000, max: 100000, currency: "USD", interval: "yearly" }, descriptionPlain: "Base salary $80,000 - $100,000 per year", additionalPlain: "OTE $140,000 - $180,000 including commission" }, "salaryRange.currency"],
    ["workday", normalizeWorkdayJob, { title: "Technical Writer", externalPath: "/job/4", payRate: "$80,000 - $100,000", jobDescription: "Base salary $120,000 - $140,000 per year" }, "payRate"],
    ["bamboohr", normalizeBambooHRJob, { id: "5", jobOpeningName: "Technical Writer", compensation: "$80,000 - $100,000", description: "Base salary $120,000 - $140,000 per year" }, "compensation"],
    ["icims", normalizeICIMSJob, { id: "6", title: "Technical Writer", salary: "$80,000 - $100,000", description: "Base salary $120,000 - $140,000 per year" }, "salary"],
  ];
  for (const [ats, normalize, raw, expectedPath] of providers) {
    const row = normalize(raw, evidenceContext, []);
    const before = JSON.stringify(row);
    const sidecar = collectIngestionEvidence(raw, row, evidenceContext);
    assert.equal(JSON.stringify(row), before, `${ats}: source row changed`);
    assert.equal(sidecar.ObservedAt, observedAt);
    assert.equal(sidecar.Compensation.Structured.Fields.some(field => field.SourceField === expectedPath), true, ats);
    assert.ok(sidecar.Compensation.Description.Windows.some(window => window.Text.includes("$")), ats);
    assert.equal(sidecar.Compensation.Selection.SourceField, ats === "greenhouse" || ats === "lever" ? "normalized.Description" : "normalized.Salary", ats);
    if (ats === "ashby") assert.equal(sidecar.Compensation.Selection.InputField, "compensation.compensationTierSummary");
    if (ats === "workday") assert.equal(sidecar.Compensation.Selection.InputField, "payRate");
    assert.equal(sidecar.Compensation.Selection.PeriodBasis, ats === "ashby" || ats === "greenhouse" || ats === "lever" ? "stated" : "inferred", ats);
    assert.equal(sidecar.Compensation.Selection.CurrencyBasis, ats === "ashby" ? "stated" : "inferred", ats);
    assert.equal(Object.hasOwn(row, "CompensationEvidence"), false);
  }
  const descriptionOnlyRaw = { text: "Technical Writer", hostedUrl: "https://example.test/7", descriptionPlain: "New York base salary $100,000.00 - $120,000.00 per year. California base salary $130,000.00 - $150,000.00 per year. Bonus, commission and equity may apply." };
  const descriptionOnly = normalizeLeverJob(descriptionOnlyRaw, evidenceContext, []);
  const descriptionEvidence = collectIngestionEvidence(descriptionOnlyRaw, descriptionOnly, evidenceContext).Compensation;
  assert.equal(descriptionEvidence.Structured, undefined);
  assert.equal(descriptionEvidence.Selection.CurrencyBasis, "inferred");
  assert.equal(descriptionEvidence.Selection.PeriodBasis, "stated");
  assert.match(descriptionEvidence.Description.Windows[0].Text, /New York.*California.*Bonus, commission and equity/);
  assert.equal(descriptionEvidence.Description.TextRepresentation, "visible_text");
  const entityRaw = { ...descriptionOnlyRaw, descriptionPlain: "Salary $100,000 &ndash; $120,000 per year" };
  const entityRow = normalizeLeverJob(entityRaw, evidenceContext, []);
  const entityWindow = collectIngestionEvidence(entityRaw, entityRow, evidenceContext).Compensation.Description.Windows[0];
  assert.equal(entityWindow.Text, visibleText(entityRow.Description).slice(entityWindow.Start, entityWindow.Start + entityWindow.Text.length));
  const structuredOnlyRaw = { title: "Technical Writer", jobUrl: "https://example.test/8", salary: "CAD $80,000 - $100,000 per year" };
  const structuredOnly = normalizeAshbyJob(structuredOnlyRaw, evidenceContext, []);
  const structuredOnlyEvidence = collectIngestionEvidence(structuredOnlyRaw, structuredOnly, evidenceContext).Compensation;
  assert.equal(structuredOnlyEvidence.Description, undefined);
  assert.equal(structuredOnlyEvidence.Selection.SourceField, "normalized.Salary");
  assert.equal(collectIngestionEvidence({}, structuredOnly, evidenceContext).Compensation, undefined, "Legacy rows cannot create raw provenance");
  const explicitUnknownRaw = { title: "Technical Writer", jobUrl: "https://example.test/9", description: "Salary $100,000.00 - $120,000.00" };
  const explicitUnknown = normalizeAshbyJob(explicitUnknownRaw, evidenceContext, []);
  const unknownEvidence = collectIngestionEvidence(explicitUnknownRaw, explicitUnknown, evidenceContext).Compensation;
  assert.deepEqual([unknownEvidence.Selection.CurrencyBasis, unknownEvidence.Selection.PeriodBasis], ["inferred", "unknown"]);
  const many = { ...explicitUnknownRaw, compensation: { values: Array.from({ length: 50 }, (_, i) => ({ min: i, text: "x".repeat(500) })) } };
  const limited = collectIngestionEvidence(many, normalizeAshbyJob(many, evidenceContext, []), evidenceContext).Compensation;
  assert.equal(limited.Structured.Truncated, true);
  assert.ok(limited.Structured.Fields.length <= 40);
  assert.ok(limited.Structured.Fields.every(field => typeof field.RawValue !== "string" || field.RawValue.length <= 400));
  assert.equal(limited.Selection.SourceField, "normalized.Description");
  const conflicting = { ...structuredOnly, SalaryCurrency: "USD" };
  assert.equal(collectIngestionEvidence(structuredOnlyRaw, conflicting, evidenceContext).Compensation.Selection.CurrencyBasis, "undetermined");

  // Saved provider captures exercise the actual listing input shapes. Detail-only
  // fixtures are not represented as data returned by the listing endpoint.
  const fixtureDir = path.join(__dirname, "fixtures/employment-type");
  const loadFixture = async name => JSON.parse(await fs.readFile(path.join(fixtureDir, name), "utf8"));
  const savedFixtures = [
    [normalizeAshbyJob, await loadFixture("01-ashby-selected-source.json")],
    [normalizeGreenhouseJob, await loadFixture("04-greenhouse-selected-source.json")],
    [normalizeLeverJob, await loadFixture("07-lever-selected-source.json")],
    [normalizeWorkdayJob, (await loadFixture("10-workday-search.body")).jobPostings[0]],
    [normalizeBambooHRJob, await loadFixture("13-bamboohr-selected-source.json")],
    [normalizeICIMSJob, require("../lib/ats/icims").parseICIMSJobs(await fs.readFile(path.join(fixtureDir, "17-icims-selected-card.html"), "utf8"))[0]],
  ];
  for (const [normalize, raw] of savedFixtures) {
    assert.ok(raw, "Saved listing fixture must contain a posting");
    const row = normalize(raw, evidenceContext, []);
    const before = JSON.stringify(row);
    const observation = collectIngestionEvidence(raw, row, evidenceContext);
    assert.equal(JSON.stringify(row), before);
    if (observation.Compensation?.Description) {
      assert.ok(observation.Compensation.Description.InputFields.every(field => Object.hasOwn(raw, field)));
      assert.equal(observation.Compensation.SourceURL, "https://example.test/api");
    }
  }
  const whitespaceRaw = { title: "Writer", description: "  ", jobDescription: "Salary $80,000 - $100,000 per year" };
  const whitespaceRow = normalizeBambooHRJob(whitespaceRaw, evidenceContext, []);
  assert.deepEqual(collectIngestionEvidence(whitespaceRaw, whitespaceRow, evidenceContext).Compensation.Description.InputFields, ["jobDescription"]);
  const euroRaw = { ...descriptionOnlyRaw, descriptionPlain: "Compensation in London: £90,000–£110,000 per year" };
  const euro = collectIngestionEvidence(euroRaw, normalizeLeverJob(euroRaw, evidenceContext, []), evidenceContext).Compensation;
  assert.match(euro.Description.Windows[0].Text, /£90,000/);
  const excessiveEmpty = { ...explicitUnknownRaw, compensation: { values: Array.from({ length: 8 }, () => Array.from({ length: 8 }, () => Array.from({ length: 8 }, () => ({})))) } };
  const emptyEvidence = collectIngestionEvidence(excessiveEmpty, normalizeAshbyJob(excessiveEmpty, evidenceContext, []), evidenceContext).Compensation;
  assert.equal(emptyEvidence.Structured.Truncated, true);

  const queryUrl = "https://example.com/careers?gh_jid=45&token=private";
  const rawPosting = { id: 45, title: "Technical Writer", absolute_url: queryUrl, company_name: "Northstar Docs",
    location: { name: "Remote (US)" }, first_published: "2026-11-01" };
  const originalFetch = outbound.request;
  let batch;
  try {
    outbound.request = async () => new Response(JSON.stringify({ jobs: [rawPosting] }), { headers: { "content-type": "application/json" } });
    batch = await fetchOneAtsRow({ GreenhouseSlug: "northstardocs", PreferredCompanyName: "Northstardocs", CompanyKey: "northstardocs" }, "greenhouse", []);
  } finally { outbound.request = originalFetch; }
  assert.equal(batch.fetchLogRow.Status, "success");
  const [job] = batch.jobRows;
  const [observation] = batch.ingestionEvidence;
  assert.equal(job.URL, queryUrl);
  assert.equal(job.Company, "Northstar Docs");
  assert.equal(observation.Employer.SourceKind, "structured_field");
  assert.equal(observation.Employer.Evidence.at(-1).SourceField, "company_name");
  assert.equal(observation.BoardKey, "greenhouse|northstardocs");
  assert.match(observation.ListingURL, /gh_jid=45/);
  assert.ok(!observation.ListingURL.includes("private"));
  const updatedObservation = { ...observation, ObservedAt: observedAt };
  assert.deepEqual(mergeIngestionEvidence([observation], [updatedObservation], [{ ...job, FetchedAt: observedAt }]), [updatedObservation]);
  assert.equal(mergeJobs([job], [{ ...job, CatalogSlug: "another" }]).length, 2);

  const context = { company: "Feldinc", companyKey: "feldinc", catalogSlug: "feldinc", fetchedAt: observedAt,
    fetchUrl: "https://api.lever.co/v0/postings/feldinc", boardUrl: "https://jobs.lever.co/feldinc" };
  const feldRaw = { id: "2b53eb78-f78e-408f-977f-7d67621a4595", text: "Multimedia Content Manager",
    hostedUrl: "https://jobs.lever.co/feldinc/2b53eb78-f78e-408f-977f-7d67621a4595", applyUrl: "https://jobs.lever.co/feldinc/example/apply" };
  const feld = normalizeLeverJob(feldRaw, context, []);
  const feldEvidence = collectIngestionEvidence(feldRaw, feld, context);
  assert.equal(feldEvidence.Employer.Name, "Feld Entertainment");
  assert.equal(feldEvidence.Employer.Evidence.at(-1).SourceKind, "reviewed_board");
  assert.match(feldEvidence.Employer.Evidence.at(-1).SourceURL, /jobs\.lever\.co\/feldinc/);
  assert.equal(feldEvidence.ApplyLinks[0].URL, feldRaw.applyUrl);
  const paid = normalizeLeverJob({ ...feldRaw, descriptionPlain: "Salary: CAD $80,000 - $100,000 per year" }, context, []);
  assert.deepEqual([paid.SalaryMin, paid.SalaryMax, paid.SalaryCurrency, paid.SalaryPeriod], [80000, 100000, "CAD", "annual"]);
  assert.equal(paid.RawJobId, feld.RawJobId);
  const legacy = { ...paid, SalaryCurrency: "USD", SalaryPeriod: "" };
  const legacyExport = buildJobExportArtifacts([legacy], [], [], observedAt).jobRows[0];
  assert.deepEqual([legacyExport.SalaryMin, legacyExport.SalaryMax, legacyExport.SalaryCurrency, legacyExport.SalaryPeriod, legacyExport.SalaryText],
    [legacy.SalaryMin, legacy.SalaryMax, "USD", "", legacy.SalaryText]);
  assert.equal(legacyExport.RawJobId, legacy.RawJobId);

  const workdayDetail = require("./fixtures/employment-type/11-workday-selected-source.json");
  const listing = { ATS: "workday", CatalogSlug: "harriscomputer|wd3|altera", RawJobId: "R0044842",
    Company: "Harriscomputer", URL: workdayDetail.jobPostingInfo.externalUrl, FetchedAt: observedAt,
    Title: workdayDetail.jobPostingInfo.title, Description: workdayDetail.jobPostingInfo.title, Location: "Louisiana, United States" };
  const sample = { ATS: listing.ATS, CatalogSlug: listing.CatalogSlug, ObservedAt: "2026-10-23T14:36:48.867Z",
    SourceURL: "https://harriscomputer.wd3.myworkdayjobs.com/wday/cxs/harriscomputer/altera/job/Louisiana-United-States/Associate-Technical-Writer_R0044842", Payload: workdayDetail };
  const detail = reviewPostingDetail(listing, sample);
  assert.equal(detail.Status, "matched");
  assert.equal(detail.DetailPredatesListing, true);
  assert.equal(detail.Description.Status, "available_for_review");
  assert.equal(detail.Employment.EmploymentSchedule, "Full-time");
  assert.match(detail.Employer.ReviewReason, /differs/);
  assert.equal(reviewPostingDetail({ ...listing, RawJobId: "other" }, sample).Status, "unmatched");
  assert.equal(reviewPostingDetail(listing, { ...sample, SourceURL: sample.SourceURL.replace("/altera/job", "/other/job") }).Status, "unmatched");

  const fixture = require("./fixtures/workday-requisition-identity.json");
  const pair = fixture.postings.map((posting, index) => ({
    ...fixture.common, ...posting, RawJobId: index ? 0 : "0", Company: "Fixture", JobKey: "workday:0",
    DatePosted: "Posted Today", Description: "Fixture description", FetchURL: "https://ffive.wd5.myworkdayjobs.com/wday/cxs/ffive/f5jobs/jobs",
  }));
  const observe = row => collectIngestionEvidence({ postedOn: row.DatePosted }, row, { company: row.Company });
  for (const rows of [pair, [...pair].reverse()]) {
    const [left, right] = rows;
    const observations = rows.map(observe);
    const resumed = mergeJobs(mergeJobs([], [left]), [right]);
    assert.deepEqual(resumed, rows);
    assert.deepEqual(mergeJobs(resumed, rows), rows);
    const retained = mergeIngestionEvidence(observations.slice(0, 1), observations.slice(1), resumed);
    assert.deepEqual(retained, observations);
    assert.deepEqual(mergeIngestionEvidence(retained, observations, resumed), observations);
    assert.deepEqual(retained.map(e => [e.RawJobId, e.ListingURL, e.Dates[0].ObservedAt]),
      rows.map(r => [r.RawJobId, r.URL, r.FetchedAt]));
  }
  const newer = { ...pair[0], RawJobId: "RP1037989-1", URL: pair[0].URL.replace("/Addlestone/", "/New/"), FetchedAt: observedAt };
  const resumed = mergeJobs(pair, [newer]);
  assert.deepEqual(resumed, [newer, pair[1]]);
  assert.deepEqual(mergeIngestionEvidence(pair.map(observe), [observe(newer)], resumed), [observe(pair[1]), observe(newer)]);
  const otherBoard = { ...newer, CatalogSlug: "other|wd5|f5jobs", URL: newer.URL.replace("ffive.", "other.") };
  assert.deepEqual(mergeJobs([newer], [otherBoard]), [newer, otherBoard]);
  const uncertain = ["one", "two"].map(id => ({ ...pair[0], URL: pair[0].URL + "?jobId=" + id }));
  assert.deepEqual(mergeJobs(uncertain.slice(0, 1), uncertain.slice(1)), uncertain);
  const sidecars = uncertain.map(observe);
  assert.equal(sidecars[0].ListingURL, sidecars[1].ListingURL, "Query values must stay redacted");
  assert.deepEqual(mergeIngestionEvidence(sidecars.slice(0, 1), sidecars.slice(1), uncertain), sidecars);
  const sharedSafeUrl = [pair[0], { ...pair[0], URL: pair[0].URL + "#job=two" }];
  const fragmentEvidence = sharedSafeUrl.map(observe);
  assert.equal(fragmentEvidence[0].ListingURL, fragmentEvidence[1].ListingURL);
  assert.deepEqual(mergeIngestionEvidence([], fragmentEvidence, sharedSafeUrl), fragmentEvidence);

  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "ingestion-evidence-test-"));
  try {
    const output = getOutputPaths(temp);
    const artifacts = buildJobExportArtifacts(batch.jobRows, [batch.fetchLogRow], [], observedAt);
    artifacts.fetchLogRows = [batch.fetchLogRow];
    artifacts.ingestionEvidence = batch.ingestionEvidence;
    await writeBatchOutputs(output, artifacts);
    const persisted = JSON.parse(await fs.readFile(output.ingestionEvidenceJson, "utf8"));
    const feed = JSON.parse(await fs.readFile(output.publicFeedJson, "utf8"));
    assert.deepEqual(persisted, batch.ingestionEvidence);
    assert.ok(!Object.hasOwn(feed[0], "Employer"));
    assert.equal(feed[0].CanonicalURLKey, "https://example.com/careers?gh_jid=45");
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
  console.log("Ingestion evidence tests passed.");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
