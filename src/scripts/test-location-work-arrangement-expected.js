const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  normalizeAshbyJob,
  normalizeBambooHRJob,
  normalizeGreenhouseJob,
  normalizeICIMSJob,
  normalizeLeverJob,
  normalizeWorkdayJob,
} = require("../lib/jobs-normalize");
const { publicFeedHeaders } = require("../lib/job-export");
const { buildSimplePublicRow } = require("../lib/simple-public-export");
const { filterConfirmedUsRemote } = require("../lib/us-remote-daily-report");
const { detectWorkArrangement, isInternationalRemote, locationPlaces, readUsRemoteEligibility } = require("../lib/work-arrangement");
const { getSlices } = require("./export-public-slices");
const { getRawSliceNames } = require("../adapters/exports/streaming-slice-definitions");
const { toConsumerJob } = require("../lib/job-finder-consumer");
const { parseCsvRecords, rowsToCsv } = require("../lib/csv");
const { parseICIMSJobs } = require("../lib/ats/icims");
const { detectWorkArrangement: detectLegacyWorkArrangement } = require(
  "../core/classification/work-arrangement"
);

const context = {
  company: "Location Regression Fixture",
  companyKey: "location-regression-fixture",
  catalogSlug: "location-regression-fixture",
  boardUrl: "https://careers.example.test",
  fetchUrl: "https://careers.example.test/jobs",
  fetchedAt: "2026-11-26T12:00:00.000Z",
};

const results = [];

function check(name, actual, expected) {
  try {
    assert.deepEqual(actual, expected);
    results.push({ name, status: "PASS" });
  } catch {
    results.push({ name, status: "FAIL", actual, expected });
  }
}

function compact(job) {
  return {
    Location: job.Location,
    RawLocation: job.RawLocation,
    RemoteStatus: job.RemoteStatus,
    LocationCountrySignal: job.LocationCountrySignal,
    USRemoteEligible: job.USRemoteEligible,
  };
}

function testSourceMappings() {
  const ashby = normalizeAshbyJob(
    {
      id: "ashby-source",
      title: "Technical Writer",
      location: "Remote, United States",
      secondaryLocations: [{ location: "Toronto, Canada" }],
      workplaceType: "Remote",
      isRemote: true,
      descriptionHtml: "<p>Documentation role.</p>",
      jobUrl: "https://careers.example.test/ashby-source",
    },
    context,
    []
  );
  check("Ashby maps primary, secondary, structured arrangement, and country fields", compact(ashby), {
    Location: "Remote, United States | Toronto, Canada",
    RawLocation: "Remote, United States",
    RemoteStatus: "Remote",
    LocationCountrySignal: "United States | Canada",
    USRemoteEligible: true,
  });

  const greenhouse = normalizeGreenhouseJob(
    {
      id: "greenhouse-source",
      title: "Technical Writer",
      location: { name: "Remote, United States" },
      content: "<p>Documentation role.</p>",
      absolute_url: "https://careers.example.test/greenhouse-source",
    },
    context,
    []
  );
  check("Greenhouse maps location.name and text arrangement", compact(greenhouse), {
    Location: "Remote, United States",
    RawLocation: "Remote, United States",
    RemoteStatus: "Remote",
    LocationCountrySignal: "United States",
    USRemoteEligible: true,
  });

  const lever = normalizeLeverJob(
    {
      id: "lever-source",
      text: "Technical Writer",
      categories: { location: "Remote, United States" },
      descriptionPlain: "Documentation role.",
      hostedUrl: "https://careers.example.test/lever-source",
    },
    context,
    []
  );
  check("Lever maps categories.location and text arrangement", compact(lever), {
    Location: "Remote, United States",
    RawLocation: "Remote, United States",
    RemoteStatus: "Remote",
    LocationCountrySignal: "United States",
    USRemoteEligible: true,
  });

  const workday = normalizeWorkdayJob(
    {
      id: "workday-source",
      title: "Technical Writer",
      locations: [
        { city: "Austin", state: "TX" },
        { city: "Denver", state: "CO" },
      ],
      jobDescription: "Documentation role.",
      externalPath: "/workday-source",
    },
    context,
    []
  );
  check("Workday flattens a location array", compact(workday), {
    Location: "Austin, TX | Denver, CO",
    RawLocation: "Austin, TX | Denver, CO",
    RemoteStatus: "Onsite",
    LocationCountrySignal: "",
    USRemoteEligible: false,
  });

  const bamboo = normalizeBambooHRJob(
    {
      id: "bamboo-source",
      jobOpeningName: "Technical Writer",
      location: { city: "Austin", state: "TX", country: "United States" },
      description: "Documentation role.",
    },
    context,
    []
  );
  check("BambooHR maps a nested location object", compact(bamboo), {
    Location: "Austin, TX, United States",
    RawLocation: "Austin, TX, United States",
    RemoteStatus: "Onsite",
    LocationCountrySignal: "United States",
    USRemoteEligible: false,
  });

  const icims = normalizeICIMSJob(
    {
      id: "icims-source",
      title: "Technical Writer",
      location: "Remote, United States",
      description: "Documentation role.",
      url: "https://careers.example.test/icims-source",
    },
    context,
    []
  );
  check("iCIMS maps its emitted location field", compact(icims), {
    Location: "Remote, United States",
    RawLocation: "Remote, United States",
    RemoteStatus: "Remote",
    LocationCountrySignal: "United States",
    USRemoteEligible: true,
  });
}

function testExpectedArrangementCases() {
  const negativeRemoteCases = [
    [
      "Lever",
      normalizeLeverJob(
        {
          id: "lever-negation",
          text: "Technical Writer",
          categories: { location: "Austin, TX" },
          descriptionPlain: "This is not a remote role.",
          hostedUrl: "https://careers.example.test/lever-negation",
        },
        context,
        []
      ),
    ],
    [
      "Workday",
      normalizeWorkdayJob(
        {
          id: "workday-negation",
          title: "Technical Writer",
          locationsText: "Austin, TX",
          jobDescription: "This is not a remote role.",
          externalPath: "/workday-negation",
        },
        context,
        []
      ),
    ],
    [
      "BambooHR",
      normalizeBambooHRJob(
        {
          id: "bamboo-negation",
          jobOpeningName: "Technical Writer",
          location: { city: "Austin", state: "TX" },
          description: "This is not a remote role.",
        },
        context,
        []
      ),
    ],
    [
      "iCIMS",
      normalizeICIMSJob(
        {
          id: "icims-negation",
          title: "Technical Writer",
          location: "Austin, TX",
          description: "This is not a remote role.",
          url: "https://careers.example.test/icims-negation",
        },
        context,
        []
      ),
    ],
  ];

  for (const [source, job] of negativeRemoteCases) {
    check(source + " remote negation does not create a Remote result", job.RemoteStatus, "Onsite");
  }

  const countryOnly = normalizeWorkdayJob(
    {
      id: "workday-country-only",
      title: "Technical Writer",
      locationsText: "United States",
      jobDescription: "Documentation role.",
      externalPath: "/workday-country-only",
    },
    context,
    []
  );
  check("A country-only location does not prove an Onsite arrangement", countryOnly.RemoteStatus, "Unknown");

  const greenhouseBareUs = normalizeGreenhouseJob(
    {
      id: "greenhouse-bare-us",
      title: "Technical Writer",
      location: { name: "Remote (US)" },
      content: "<p>Documentation role.</p>",
      absolute_url: "https://careers.example.test/greenhouse-bare-us",
    },
    context,
    []
  );
  check("Greenhouse bare US text sets US remote eligibility", greenhouseBareUs.USRemoteEligible, true);

  const ashbyRemoteFlag = normalizeAshbyJob(
    {
      id: "ashby-remote-flag",
      title: "Technical Writer",
      location: "Anywhere",
      workplaceType: "Distributed",
      isRemote: true,
      descriptionHtml: "<p>Documentation role.</p>",
      jobUrl: "https://careers.example.test/ashby-remote-flag",
    },
    context,
    []
  );
  check("Ashby isRemote=true supplies a Remote fallback", ashbyRemoteFlag.RemoteStatus, "Remote");

  const ashbyCountryConflict = normalizeAshbyJob(
    {
      id: "ashby-country-conflict",
      title: "Technical Writer",
      location: "Remote (US)",
      workplaceType: "Remote",
      isRemote: true,
      address: { postalAddress: { addressCountry: "Canada" } },
      descriptionHtml: "<p>Documentation role.</p>",
      jobUrl: "https://careers.example.test/ashby-country-conflict",
    },
    context,
    []
  );
  check(
    "Conflicting US and non-US country evidence does not create positive US eligibility",
    ashbyCountryConflict.USRemoteEligible,
    "unknown"
  );

  const modernGreenhouseNegation = normalizeGreenhouseJob(
    {
      id: "greenhouse-classifier-consistency",
      title: "Technical Writer",
      location: { name: "Austin, TX" },
      content: "<p>This is not a remote role.</p>",
      absolute_url: "https://careers.example.test/greenhouse-classifier-consistency",
    },
    context,
    []
  );
  const legacyGreenhouseNegation = detectLegacyWorkArrangement({
    ATS: "greenhouse",
    Title: "Technical Writer",
    Location: "Austin, TX",
    RawLocation: "Austin, TX",
    Description: "This is not a remote role.",
  });
  check(
    "Provider and compatibility classifiers return the same arrangement",
    legacyGreenhouseNegation.RemoteStatus,
    modernGreenhouseNegation.RemoteStatus
  );
}

function testDownstreamConsistency() {
  check(
    "The public projection keeps calculated country evidence",
    publicFeedHeaders.includes("LocationCountrySignal"),
    true
  );

  const greenhouseBareUs = normalizeGreenhouseJob(
    {
      id: "downstream-bare-us",
      title: "Technical Writer",
      location: { name: "Remote (US)" },
      content: "<p>Documentation role.</p>",
      absolute_url: "https://careers.example.test/downstream-bare-us",
    },
    context,
    []
  );
  const simpleRow = buildSimplePublicRow(greenhouseBareUs, context.fetchedAt);
  const remoteSlice = (rows) => getSlices(rows).find((slice) => slice.name === "remote-us-likely").rows;
  const publicSliceIncludes = remoteSlice([greenhouseBareUs]).length === 1;
  const dailyReportIncludes = filterConfirmedUsRemote([simpleRow]).length === 1;
  check(
    "The public remote-US slice and daily US report use the same eligibility result",
    publicSliceIncludes,
    dailyReportIncludes
  );
  check("Both slice paths include the same US-eligible record", [
    publicSliceIncludes,
    getRawSliceNames(greenhouseBareUs, true).includes("remote-us-likely"),
  ], [true, true]);
  check("US eligibility survives the existing Job Finder fields", [
    toConsumerJob(greenhouseBareUs).remoteStatus,
    toConsumerJob(greenhouseBareUs).usRemoteEligible,
  ], ["Remote", true]);

  const disputed = normalizeAshbyJob({
    id: "disputed",
    title: "Technical Writer",
    location: "Remote (US)",
    workplaceType: "Remote",
    address: { postalAddress: { addressCountry: "Canada" } },
    jobUrl: greenhouseBareUs.URL,
  }, context, []);
  const detail = parseCsvRecords(rowsToCsv(publicFeedHeaders, [disputed])).rows[0];
  check("Conflicting address and location evidence remains unknown in both consumers", [
    remoteSlice([detail]).length,
    filterConfirmedUsRemote([simpleRow], [detail]).length,
  ], [0, 0]);
  check("Detailed CSV keeps structured metadata with the existing display", [
    detail.Location, JSON.parse(detail.LocationMetadata).countryCodes,
  ], ["Remote (US)", ["CA", "US"]]);

  const canadianRemote = { ...greenhouseBareUs, Location: "Remote, Canada", URL: "https://example.test/ca", USRemoteEligible: false, LocationMetadata: undefined };
  const usaOnsite = { ...greenhouseBareUs, Location: "Boston, MA, US", URL: "https://example.test/us", WorkArrangement: "Onsite", RemoteStatus: "Onsite", USRemoteEligible: false, LocationMetadata: undefined };
  const grouped = { ...buildSimplePublicRow(canadianRemote, context.fetchedAt), Location: "Multiple locations (2 postings): Remote, Canada; Boston, MA, US", "Additional Apply Links": usaOnsite.URL };
  check("A grouped sheet row cannot borrow US eligibility from its onsite variant",
    filterConfirmedUsRemote([grouped], [canadianRemote, usaOnsite]).length, 0);
  check("A grouped row can match an eligible separate application link",
    filterConfirmedUsRemote([{ ...grouped, "Additional Apply Links": greenhouseBareUs.URL }], [canadianRemote, greenhouseBareUs]).length, 1);
  check("A combined display cannot confirm US eligibility when variants are unavailable",
    filterConfirmedUsRemote([grouped]).length, 0);

  const cases = [
    ["US display with stale unknown", "Remote (US)", "Writer", "", "unknown", true],
    ["US state without remote eligibility", "Westminster, CO", "Writer - Remote", "", true, "unknown"],
    ["a US salary", "Remote", "Writer", "This salary range is based off of market pay in the United States.", true, "unknown"],
    ["a US headquarters", "Remote", "Writer", "We are headquartered in the United States.", true, "unknown"],
    ["US work authorization", "Remote", "Writer", "Candidates must be authorized to work in the United States.", true, "unknown"],
    ["US clients", "Remote", "Writer (US)", "Experience with clients in the US is mandatory.", true, "unknown"],
    ["a body location label", "Remote", "Writer", "<p>About the company</p><p><strong>Location:</strong>&nbsp; Remote, USA</p>", "unknown", true],
    ["an encoded location label separate from salary", "Remote", "Writer",
      "&lt;p&gt;&lt;strong&gt;Location:&lt;/strong&gt; Remote (US)&lt;/p&gt;&lt;p&gt;Salary: market rate&lt;/p&gt;", "unknown", true],
    ["an explicit title label", "Remote", "Writer (Remote, US Based)", "", "unknown", true],
    ["a candidate location requirement", "Remote", "Writer", "Candidates must be based in the United States.", "unknown", true],
    ["an eligible US location label", "Remote - eligible US locations", "Writer", "", "unknown", true],
    ["a US alternative in an explicit location field", "Westminster, CO", "Writer (Remote)",
      "<p>Location: Remote within USA or Westminster, CO</p><p>Salary: market rate</p>", "unknown", true],
    ["a location exclusion", "Remote", "Writer", "Location: Remote, not available in Canada or the US.", true, "unknown"],
    ["an exclusion in the display location", "Remote - excluding Canada, United States", "Writer", "", true, "unknown"],
    ["a candidate requirement with nested qualifiers", "Remote", "Writer",
      "Candidates must be based in one of our talent hub countries (UK, Spain, USA (East Coast), Canada, Kenya and Ghana) or in one of our operating markets.", "unknown", true],
    ["a role location separate from salary text", "Remote", "Writer", "This role is remote within the U.S. Salary depends on experience.", "unknown", true],
    ["explicit work locations qualified by US time zones", "Remote", "Senior Systems Engineer",
      "<p>Location: Remote — United States Pacific, Mountain, and Central Time zones (Open to all applicants within Pacific, Mountain, or Central time zones located within the United States)</p>", "unknown", true],
    ["US business hours without US work eligibility", "Remote", "Writer", "Location: Remote — work US business hours.", true, "unknown"],
    ["a saved explicit country before a remote qualifier", "New York, US - Remote (East Coast), Toronto",
      "Staff Product Manager, Sail Core", "", "unknown", true],
    ["Americas scope", "Remote", "Writer", "<p>Location: Remote – Americas</p>", true, "unknown"],
    ["an explicitly non-US role", "Remote", "Writer", "This role is available only in Canada.", true, false],
    ["conflicting title and posting location", "Remote", "Writer (Remote, US)", "This role is available only in Canada.", true, "unknown"],
  ];
  for (const [label, Location, Title, Description, USRemoteEligible, effective] of cases) {
    const row = Object.freeze({ ...greenhouseBareUs, Location, RawLocation: Location, Title, Description, USRemoteEligible, LocationMetadata: undefined });
    const sheet = buildSimplePublicRow(row, context.fetchedAt);
    const expectedMember = Number(effective === true);
    check("Legacy replay checks " + label, [
      detectWorkArrangement(row).USRemoteEligible,
      readUsRemoteEligibility(row),
      remoteSlice([row]).length,
      Number(getRawSliceNames(row, true).includes("remote-us-likely")),
      filterConfirmedUsRemote([sheet], [row]).length,
      row.USRemoteEligible,
    ], [effective, effective, expectedMember, expectedMember, expectedMember, USRemoteEligible]);
  }
  const olderMetadata = { ...disputed, LocationMetadata: { ...disputed.LocationMetadata, version: 1 } };
  check("Prior metadata retains the original address for conflict checks", readUsRemoteEligibility(olderMetadata), "unknown");
  check("US subdivisions do not enter the international report",
    ["Georgia, United States", "Westminster, CO"].map(Location => isInternationalRemote({ Location, RemoteStatus: "Remote" })), [false, false]);
  const denied = { ...greenhouseBareUs, Location: "Bangkok", RawLocation: "Bangkok", ATS: "greenhouse",
    Description: "Location: Bangkok or Tokyo based. Remote or other locations aren't possible for this position.",
    LocationMetadata: undefined };
  check("An explicit role-specific remote denial prevents promotion of a legacy record", [
    detectWorkArrangement(denied).RemoteStatus,
    readUsRemoteEligibility(denied),
    isInternationalRemote(denied),
  ], ["Unknown", "unknown", false]);
}

function testGeography() {
  const cases = [
    ["Remote (US)", "Remote", true, "country", ["US"], []],
    ["Remote - United States", "Remote", true, "country", ["US"], []],
    ["Remote", "Remote", "unknown", "global", [], []],
    ["Hybrid (Boston, MA)", "Hybrid", false, "city", ["US"], []],
    ["Hybrid - NYC / Remote - US", "Hybrid", false, "multi_location", ["US"], []],
    ["EMEA", "Unknown", "unknown", "macro_region", [], ["EMEA"]],
    ["Remote - AMER", "Remote", "unknown", "macro_region", [], ["AMER"]],
    ["Remote - LATAM", "Remote", false, "macro_region", [], ["LATAM"]],
    ["Remote - APAC", "Remote", false, "macro_region", [], ["APAC"]],
    ["London, UK", "Onsite", false, "city", ["GB"], []],
    ["Austin, TX; Toronto, ON | London, UK / New York, NY", "Onsite", false, "multi_location", ["US", "CA", "GB"], []],
    ["Paris, TX", "Onsite", false, "subdivision", ["US"], []],
    ["Georgia, United States", "Onsite", false, "subdivision", ["US"], []],
    ["Westminster, CO", "Onsite", false, "subdivision", ["US"], []],
    ["Poland - Warsaw", "Unknown", "unknown", "country", ["PL"], []],
    ["Germany - Berlin", "Onsite", false, "city", ["DE"], []],
    ["Spain - Barcelona", "Unknown", "unknown", "country", ["ES"], []],
    ["United Kingdom - London", "Onsite", false, "city", ["GB"], []],
    ["Canada - Remote BC", "Remote", false, "subdivision", ["CA"], []],
    ["USA-NY-New York", "Onsite", false, "city", ["US"], []],
  ];
  for (const [Location, arrangement, eligible, scope, countryCodes, macroRegionCodes] of cases) {
    const input = Object.freeze({ Location });
    const { WorkArrangement, USRemoteEligible, LocationMetadata } = detectWorkArrangement(input);
    check("Normalize " + Location, [
      input.Location, WorkArrangement, USRemoteEligible, LocationMetadata.scope,
      LocationMetadata.countryCodes, LocationMetadata.macroRegionCodes,
    ], [Location, arrangement, eligible, scope, countryCodes, macroRegionCodes]);
  }
  const mixed = detectWorkArrangement({ Location: "Hybrid - NYC / Remote - US" }).LocationMetadata;
  check("Mixed clauses keep their own labels and stripped geography",
    mixed.clauses.map(clause => [clause.arrangements, clause.geographyText]), [[["Hybrid"], "NYC"], [["Remote"], "US"]]);
  check("Daily geography uses detailed metadata over the combined display",
    locationPlaces({ Location: "US", ...detectWorkArrangement({ Location: "London, UK" }) }).map(place => place.code),
    ["GB"]);
}

function testSavedATSExamples() {
  const read = (name) => fs.readFileSync(path.join(__dirname, "fixtures", "employment-type", name), "utf8");
  const json = (name) => JSON.parse(read(name));
  const examples = [
    ["Ashby", normalizeAshbyJob, json("01-ashby-selected-source.json"), "Paris", "Onsite", ["FR"]],
    ["Greenhouse", normalizeGreenhouseJob, json("04-greenhouse-selected-source.json"), "Remote", "Remote", []],
    ["Lever", normalizeLeverJob, json("07-lever-selected-source.json"), "Alameda, CA", "Onsite", ["US"]],
    ["Workday", normalizeWorkdayJob, json("10-workday-search.body").jobPostings[0], "Remote/Nationwide, USA", "Remote", ["US"]],
    ["BambooHR", normalizeBambooHRJob, json("13-bamboohr-selected-source.json"), "Washington, District of Columbia, United States", "Onsite", ["US"]],
    ["iCIMS", normalizeICIMSJob, parseICIMSJobs(read("17-icims-selected-card.html"))[0], "US-", "Remote", ["US"]],
  ];
  for (const [ats, normalize, raw, location, arrangement, countries] of examples) {
    const row = normalize(raw, context, []);
    check("Saved " + ats + " example", [row.Location, row.WorkArrangement, row.LocationMetadata.countryCodes],
      [location, arrangement, countries]);
  }
  const fueled = normalizeGreenhouseJob(json("04-greenhouse-selected-source.json"), context, []);
  check("Saved Greenhouse encoded location label resolves Americas without inferring US eligibility", [
    fueled.Location, fueled.RawLocation, fueled.LocationMetadata.scope,
    fueled.LocationMetadata.macroRegionCodes, fueled.USRemoteEligible, isInternationalRemote(fueled),
  ], ["Remote", "Remote", "macro_region", ["AMER"], "unknown", true]);
  // Fueled Greenhouse posts 5424791008 and 5173502008 in the November 26 batch.
  const regionalLabels = [
    ["Remote – Central or South America (Open to applicants anywhere in Central or South America)",
      ["CAMER", "SAMER"], false],
    ["Remote — Americas Team (Open to applicants located in North &amp;amp; South America, with the ability to primarily work within US business hours/time zones)",
      ["NAMER", "SAMER"], "unknown"],
  ];
  for (const [locationLabel, regions, usEligible] of regionalLabels) {
    const row = normalizeGreenhouseJob({ ...json("04-greenhouse-selected-source.json"),
      content: "&lt;p&gt;Location: " + locationLabel + "&lt;/p&gt;" }, context, []);
    check("Greenhouse keeps the stated regions in " + locationLabel, [
      row.Location, row.LocationMetadata.scope, row.LocationMetadata.macroRegionCodes,
      row.LocationMetadata.countryCodes, row.USRemoteEligible, isInternationalRemote(row),
    ], ["Remote", "macro_region", regions, [], usEligible, true]);
  }
  // ERPA Workday location labels in the November 26 batch, including R970 and R1088.
  for (const [locationsText, scope, subdivisions] of [
    ["USA National Remote", "country", []],
    ["USA IL Remote", "subdivision", ["US-IL"]],
  ]) {
    const row = normalizeWorkdayJob({ title: "Technical Writer", locationsText }, context, []);
    check("Workday resolves " + locationsText, [
      row.Location, row.RawLocation, row.WorkArrangement, row.USRemoteEligible,
      row.LocationMetadata.scope, row.LocationMetadata.subdivisionCodes,
    ], [locationsText, locationsText, "Remote", true, scope, subdivisions]);
  }
  const lever = normalizeLeverJob({
    ...json("07-lever-selected-source.json"),
    categories: { location: "Remote (US)", allLocations: ["Remote (US)", "Toronto, ON"] },
    workplaceType: "hybrid",
  }, context, []);
  check("Lever keeps additional locations and uses the explicit workplace type", [
    lever.Location, lever.LocationMetadata.countryCodes, lever.WorkArrangement, lever.USRemoteEligible,
  ], ["Remote (US)", ["US", "CA"], "Hybrid", false]);
}

testSourceMappings();
testExpectedArrangementCases();
testDownstreamConsistency();
testGeography();
testSavedATSExamples();

for (const result of results) {
  if (result.status === "PASS") {
    console.log("PASS: " + result.name);
    continue;
  }

  console.error("FAIL: " + result.name);
  console.error("  expected: " + JSON.stringify(result.expected));
  console.error("  actual:   " + JSON.stringify(result.actual));
}

const failures = results.filter((result) => result.status === "FAIL");
console.log(
  "\nExpected-case summary: "
    + (results.length - failures.length)
    + " passed, "
    + failures.length
    + " failed."
);
if (failures.length > 0) {
  process.exitCode = 1;
}
