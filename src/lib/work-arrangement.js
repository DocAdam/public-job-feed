function cleanText(value) {
  if (value === null || value === undefined) {
    return "";
  }

  return String(value).trim();
}

function normalizeText(value) {
  return cleanText(value).toLowerCase().replace(/\s+/g, " ").trim();
}

function getHaystack(job) {
  return normalizeText([job.Title, job.Location, job.RawLocation, job.Description].join(" "));
}

function getRemoteSignal(text) {
  const signals = [];

  if (/\bremote\b/.test(text)) signals.push("remote");
  if (/\bdistributed (team|company|workforce|organization|org)\b/.test(text)) signals.push("distributed");
  if (/\bwork from home\b|\bwork-from-home\b/.test(text)) signals.push("work from home");
  if (/\bhybrid\b/.test(text)) signals.push("hybrid");
  if (/\boffice days\b|\bin-office\b|\bin office\b|\bonsite days\b/.test(text)) signals.push("office days");
  if (/\bonsite\b|\bon-site\b|\boffice-based\b/.test(text)) signals.push("onsite");
  if (/\bmust be located in\b/.test(text)) signals.push("must be located in");
  if (/\bbased in\b/.test(text)) signals.push("based in");

  return Array.from(new Set(signals));
}

const locationRemoteDenial = /\bremote(?:\s+work)?\s+or\s+other\s+locations\s+(?:are\s+not|aren['’]t)\s+(?:possible|allowed|available)\s+for\s+this\s+(?:role|position|job)\b/i;

const greenhouseRemoteWorkDenialPatterns = [
  locationRemoteDenial,
  /\b(?:do|does|did|will)\s+not\s+(?:offer|allow|support|permit)\s+remote(?![- ]only)(?:\s+work(?:ing)?)?\b/i,
  /\bno\s+(?:option\s+for\s+)?remote(?![- ]only)(?:\s+work(?:ing)?)?\b/i,
  /\bremote(?:\s+work(?:ing)?)?\s+(?:is|are|will be)\s+not\s+(?:available|offered|allowed|supported|permitted)\b/i,
  /\bremote(?:\s+work(?:ing)?)?\s+options?\s+(?:is|are)\s+currently\s+unavailable\b/i,
  /\bnot\s+(?:a\s+)?remote\s+(?:role|position|job|opportunity)\b/i,
  /\bnot\s+remote\b(?![- ]only)/i,
];

const greenhouseRemoteNegationPatterns = [
  ...greenhouseRemoteWorkDenialPatterns,
  /\b(?:do|does|did|will)\s+not\s+(?:offer|allow|support|permit)\s+fully\s+remote(?:\s+work(?:ing)?)?\b/i,
  /\bno\s+(?:option\s+for\s+)?fully\s+remote(?:\s+work(?:ing)?)?\b/i,
  /\b(?:do|does|did|will)\s+not\s+(?:offer|allow|support|permit)\s+remote[- ]only(?:\s+(?:roles?|positions?|jobs?))?\b/i,
  /\bno\s+remote[- ]only(?:\s+(?:roles?|positions?|jobs?))?\b/i,
  /\bnot\s+fully\s+remote\b/i,
  /\bnot\s+remote[- ]only\b/i,
];

const greenhouseFullTimeOfficePatterns = [
  /\bmonday\s*(?:-|–|—|to|through)\s*friday\b[^.]{0,160}\b(?:we|you|employees?|team|this role|the role)\b[^.]{0,80}\b(?:work(?:s|ing)?|thrive(?:s|d|ing)?)\s+(?:from|in|at)\b[^.]{0,80}\boffice\b/i,
  /\bfull[- ]time\b[^.]{0,60}\bin[- ]office\s+(?:presence|attendance)\b/i,
  /\b(?:five|5)\s+days?\s+(?:a|per|each)\s+week\b[^.]{0,160}\b(?:in|at|from)\b[^.]{0,80}\boffice\b/i,
  /\b(?:in|at|from)\b[^.]{0,80}\boffice\b[^.]{0,100}\b(?:every\s+(?:workday|weekday)|(?:five|5)\s+days?\s+(?:a|per|each)\s+week)\b/i,
];

const greenhouseExplicitHybridPatterns = [
  /\bthis\s+(?:is\s+)?(?:a\s+)?hybrid\s+(?:role|position|job)\b/i,
  /\bthis\s+(?:role|position|job)\s+(?:is|will be)\s+(?:a\s+)?hybrid\b/i,
  /\bhybrid\s+(?:role|position|job|schedule|model|work(?:ing)?(?:\s+arrangement)?)\b/i,
  /\b[23]\s*x\s+(?:in|at)\s+(?:the\s+)?office\s*(?:,|;|\/|\band\b)\s*[23]\s*x\s+(?:wfh|(?:work(?:ing)?\s+)?from\s+home|remote)\b/i,
  /\b(?:two|three|2|3)\s+days?\b[^.]{0,100}\boffice\b[^.]{0,120}\b(?:two|three|2|3)\s+days?\b[^.]{0,80}\b(?:home|remote)\b/i,
  /\b(?:two|three|2|3)\s+days?\b[^.]{0,80}\b(?:home|remote)\b[^.]{0,120}\b(?:two|three|2|3)\s+days?\b[^.]{0,100}\boffice\b/i,
];

const greenhouseExplicitRemoteArrangementPatterns = [
  /\bfully\s+remote\b/i,
  /\bremote\s+(?:role|position|job|work|working|setting|environment)\b/i,
  /\bwork(?:ing)?\s+remotely\b/i,
];

const greenhouseConditionalOfficePattern =
  /\b(?:candidates?|employees?|team members?|people|new hires?)\b[^.]{0,100}\b(?:hired|based|located|living|working)\s+(?:in|within)\s+(?:these|those|the\s+(?:above|listed|named))\s+(?:locations|areas|metros|regions)\b[^.]{0,140}\b(?:will be\s+)?(?:expected|required)\s+to\s+(?:work|be)\b[^.]{0,100}\b(?:from|in|at)\b[^.]{0,80}\boffice\b[^.]{0,100}\b(?:at least\s+)?(?:one|two|three|four|1|2|3|4)\s+days?\s+(?:a|per|each)\s+week\b/i;

const greenhouseQualifyingGeographyPatterns = [
  /\b(?:primarily\s+)?(?:seeking|hiring|considering)\s+(?:qualified\s+)?candidates?\s+(?:who\s+are\s+)?(?:based|located|living)\s+in\b/i,
  /\bcandidates?\b[^.]{0,80}\b(?:must|should|need to)\s+be\s+(?:based|located|living)\s+in\b/i,
];

const greenhouseRemoteOutsideNamedLocationsPatterns = [
  /\b(?:candidates?|employees?|team members?|people)\s+(?:who\s+are\s+)?(?:based|located|living)\s+outside\s+(?:of\s+)?(?:these|those|the\s+(?:above|listed|named))\s+(?:locations|areas|metros|regions)\b[^.]{0,120}\b(?:may|can|are\s+(?:allowed|permitted|eligible)\s+to)\s+(?:work|be)\s+(?:fully\s+)?remote(?:ly)?\b/i,
  /\b(?:candidates?|employees?|team members?|people)\s+outside\s+(?:of\s+)?(?:these|those|the\s+(?:above|listed|named))\s+(?:locations|areas|metros|regions)\b[^.]{0,120}\b(?:may|can|are\s+(?:allowed|permitted|eligible)\s+to)\s+(?:work|be)\s+(?:fully\s+)?remote(?:ly)?\b/i,
  /\boutside\s+(?:of\s+)?(?:these|those|the\s+(?:above|listed|named))\s+(?:locations|areas|metros|regions)\b[^.]{0,120}\b(?:fully\s+remote|work\s+remotely)\b/i,
];

function getGreenhouseSentences(value) {
  return cleanText(value)
    .replace(/\s+/g, " ")
    .match(/[^.!?]+(?:[.!?]+|$)/g)
    ?.map((sentence) => sentence.trim())
    .filter(Boolean) || [];
}

function getGreenhouseConditionalOfficeEvidence(description) {
  const sentences = getGreenhouseSentences(description);
  const officeIndex = sentences.findIndex((sentence) => greenhouseConditionalOfficePattern.test(sentence));

  if (officeIndex < 0) {
    return {
      hasConditionalOfficeRequirement: false,
      qualifyingGeography: "",
      officeRequirement: "",
      explicitlyPermitsRemoteOutside: false,
      remoteOutsideEvidence: "",
    };
  }

  const qualifyingGeography = sentences
    .slice(Math.max(0, officeIndex - 2), officeIndex)
    .reverse()
    .find((sentence) => greenhouseQualifyingGeographyPatterns.some((pattern) => pattern.test(sentence))) || "";

  if (!qualifyingGeography) {
    return {
      hasConditionalOfficeRequirement: false,
      qualifyingGeography: "",
      officeRequirement: "",
      explicitlyPermitsRemoteOutside: false,
      remoteOutsideEvidence: "",
    };
  }

  const remoteOutsideEvidence = sentences.find((sentence) =>
    greenhouseRemoteOutsideNamedLocationsPatterns.some((pattern) => pattern.test(sentence))
  ) || "";

  return {
    hasConditionalOfficeRequirement: true,
    qualifyingGeography,
    officeRequirement: sentences[officeIndex],
    explicitlyPermitsRemoteOutside: Boolean(remoteOutsideEvidence),
    remoteOutsideEvidence,
  };
}

// Keep employer conditions as source evidence. These are not candidate
// eligibility decisions, and a distance never establishes remote permission.
function getConditionalWorkPolicy(description, greenhouseConditional) {
  const text = cleanText(description);
  if (!text || !/\b(?:within|near|metro(?:politan)?|outside|elsewhere|only|(?:these|those)\s+(?:locations|areas|regions|metros))\b/i.test(text)) return null;
  const sentences = text.match(/[^.!?]+[.!?]?/g)?.map(value => value.trim()).filter(Boolean) || [];
  const offices = [];
  const remoteCandidates = [];
  const geographicRestrictions = [];
  for (let i = 0; i < sentences.length; i++) {
    const sentence = sentences[i];
    // Do not attach a long unstructured paragraph as a condition.
    if (sentence.length > 400) continue;
    const office = /\b(?:office|offices|headquarters|workplace)\b/i.test(sentence) ||
      (/\bhybrid\b/i.test(sentence) && /\bmetro(?:politan)?\b/i.test(sentence));
    const condition = /\bwithin\s+\d+(?:\.\d+)?\s*(?:miles?|kilomet(?:er|re)s?|km)\s+of\s+[^.!?]{0,100}\b(?:office|offices)\b/i.test(sentence) ||
      /\bnear(?:by)?\s+[^.!?]{0,80}\b(?:office|offices|headquarters)\b/i.test(sentence) ||
      /\bwithin\s+(?:a\s+)?(?:commuting|commutable)\s+distance\s+(?:of|to)\b[^.!?]{0,80}\b(?:office|offices)\b/i.test(sentence) ||
      /\bmetro(?:politan)?(?:\s+area)?\b/i.test(sentence) ||
      /\b(?:these|those)\s+(?:locations|areas|regions|metros)\b/i.test(sentence) ||
      (/\bhybrid\b/i.test(sentence) && /\b(?:based|living|located)\s+outside\b/i.test(sentence));
    const attendance = /\b(?:hybrid|on[ -]?site|in[ -]office|office attendance)\b/i.test(sentence) ||
      (/\b(?:must|required|expected|ask(?:ed)?|need to)\b/i.test(sentence) &&
       /\b(?:work|attend|join|report|presence|in person)\b/i.test(sentence));
    const preferenceOnly = /\b(?:prefer|preference|preferred|preferably)\b/i.test(sentence) &&
      !/\b(?:must|required|expected)\b/i.test(sentence);
    const candidateCondition = /\b(?:candidates?|employees?|applicants?|people|those|hires?|workers?)\s+(?:who\s+are\s+)?(?:hired|based|living|located|residing|within|near|in)\b/i.test(sentence) ||
      /\bif\s+(?:(?:your|a)\s+home\s+is\s+)?(?:based|living|located|within|near)\b/i.test(sentence) ||
      /\bhybrid\s+(?:role\s+|position\s+)?(?:in|within)\b/i.test(sentence);
    const radiusPhrase = /\bwithin\s+\d+(?:\.\d+)?\s*(?:miles?|kilomet(?:er|re)s?|km)\s+of\s+[^.!?]{0,100}\b(?:office|offices)\b/i;
    const radiusLinksAttendance = !radiusPhrase.test(sentence) ||
      /\bwithin\s+\d+(?:\.\d+)?\s*(?:miles?|kilomet(?:er|re)s?|km)\s+of\s+[^.!?]{0,100}\b(?:office|offices)\b[^.!?]{0,120}\b(?:must|required|expected|ask(?:ed)?|need to|hybrid|on[ -]?site|in[ -]office)\b/i.test(sentence) ||
      /\b(?:hybrid|on[ -]?site)\s+within\s+\d/i.test(sentence);
    if (office && condition && attendance && candidateCondition && radiusLinksAttendance && !preferenceOnly) {
      const radii = [...sentence.matchAll(/\bwithin\s+(\d+(?:\.\d+)?)\s*(miles?|kilomet(?:er|re)s?|km)\s+of\s+[^.!?]{0,100}\b(?:office|offices)\b/gi)];
      const radius = radii.length === 1 ? { value: Number(radii[0][1]), unit: /^mi/i.test(radii[0][2]) ? "miles" : "kilometers" } : null;
      const unresolvedArea = /\b(?:these|those)\s+(?:locations|areas|regions|metros)\b/i.test(sentence) &&
        !greenhouseConditional?.hasConditionalOfficeRequirement;
      offices.push({ index: i, evidence: { sourceText: sentence, ...(radius ? { radius } : {}),
        ...(greenhouseConditional?.hasConditionalOfficeRequirement &&
          sentence === greenhouseConditional.officeRequirement &&
          text.includes(greenhouseConditional.qualifyingGeography)
          ? { qualifyingGeographyText: greenhouseConditional.qualifyingGeography } : {}),
        ...(unresolvedArea ? { unresolvedArea: true } : {}) } });
    }
    const remoteLocationCondition = /\belsewhere\b/i.test(sentence) ||
      /\b(?:based|living|located|work(?:ing)?|remote(?:ly)?)\s+outside\b/i.test(sentence) ||
      /\bremote(?:ly)?\b[^.!?]{0,100}\bother\s+(?:states|countries|regions|locations)\b/i.test(sentence) ||
      /\b(?:candidates?|employees?|people|workers?|applicants?)\s+(?:who\s+are\s+)?outside\b/i.test(sentence) ||
      /\boutside\s+(?:of\s+)?(?:this|that|these|those|the)\s+(?:(?:named|listed|above|office)\s+)?(?:radius|area|areas|location|locations|office|offices|market|markets|metro|metros|region|regions)\b/i.test(sentence);
    if (/\bremote(?:ly)?\b/i.test(sentence) && remoteLocationCondition &&
        (/\b(?:may|can|could|allowed|permitted|eligible|work|working|position|role|fully)\b/i.test(sentence) || /\bremote\s+elsewhere\b/i.test(sentence)) &&
        !greenhouseRemoteWorkDenialPatterns.some(pattern => pattern.test(sentence)) &&
        !/\bnot\s+fully\s+remote\b/i.test(sentence) &&
        !/\b(?:cannot|can['’]?t|may not|not allowed|not permitted|not eligible)\b[^.!?]{0,60}\bremote/i.test(sentence)) {
      remoteCandidates.push({ index: i, sourceText: sentence,
        relation: /\bother\s+(?:states|countries|regions|locations)\b/i.test(sentence) && !/\boutside\b/i.test(sentence)
          ? "alternative_geography" : "outside_office_area" });
    }
    if (/\b(?:remote(?:\s+(?:work|employment|positions?|jobs?))?|work(?:ing)?\s+remotely)\s+(?:(?:is|are)\s+)?(?:(?:available|permitted|allowed)\s+)?only\s+(?:in|within|from)\s+[a-z]/i.test(sentence) &&
        !/\bnot\s+only\b/i.test(sentence)) {
      geographicRestrictions.push({ sourceText: sentence, ...getExplicitRemoteGeography(sentence) });
    }
  }
  if (greenhouseConditional?.hasConditionalOfficeRequirement && !offices.length) {
    offices.push({ index: sentences.indexOf(greenhouseConditional.officeRequirement),
      evidence: { sourceText: greenhouseConditional.officeRequirement,
        qualifyingGeographyText: greenhouseConditional.qualifyingGeography } });
  }
  const officeRequirements = offices.map(item => item.evidence);
  // Link adjacent sentences only when they refer back to the office area.
  // An unrelated use of "outside" elsewhere in a posting is not a branch.
  const remoteOptions = remoteCandidates.filter(candidate => offices.some(office =>
    candidate.index === office.index || (candidate.index > office.index && candidate.index - office.index <= 2 &&
      (/\belsewhere\b/i.test(candidate.sourceText) ||
       /\boutside\s+(?:of\s+)?(?:this|that|these|those|the)\s+(?:(?:named|listed|above|office)\s+)?(?:radius|area|areas|location|locations|office|offices|market|markets|metro|metros|region|regions)\b/i.test(candidate.sourceText)))
  )).map(candidate => ({ sourceText: candidate.sourceText, relation: candidate.relation }));
  if (!officeRequirements.length && !geographicRestrictions.length) return null;
  const conflictingEvidence = remoteOptions.length || geographicRestrictions.length ? sentences.filter(sentence => sentence.length <= 400 &&
    (greenhouseRemoteWorkDenialPatterns.some(pattern => pattern.test(sentence)) ||
      /\b(?:cannot|can['’]?t|may not)\s+work\s+remotely\b/i.test(sentence))) : [];
  for (const office of officeRequirements) {
    if (/\bhybrid\b/i.test(office.sourceText) &&
        greenhouseFullTimeOfficePatterns.some(pattern => pattern.test(office.sourceText))) {
      conflictingEvidence.push(office.sourceText);
    }
  }
  const status = officeRequirements.length
    ? conflictingEvidence.length ? "conflicting" : remoteOptions.length ?
      (officeRequirements.some(item => item.unresolvedArea) ? "incomplete" : "conditional") : "incomplete"
    : conflictingEvidence.length ? "conflicting" : "restricted";
  return { sourceField: "Description", status, officeRequirements, remoteOptions, geographicRestrictions,
    ...(conflictingEvidence.length ? { conflictingEvidence } : {}) };
}

// Resolve a complete list only when every stated name maps unambiguously to
// the existing reference data. Unrecognized or ambiguous lists stay as text.
function getExplicitRemoteGeography(sentence) {
  const match = sentence.match(/\b(?:remote(?:\s+(?:work|employment|positions?|jobs?))?|work(?:ing)?\s+remotely)\s+(?:(?:is|are)\s+)?(?:(?:available|permitted|allowed)\s+)?only\s+(?:in|within|from)\s+([A-Za-z][A-Za-z, -]*?)(?:[.!?]|$)/i);
  if (!match) return {};
  const parts = match[1].split(/\s*,\s*|\s+and\s+|\s+or\s+/i).map(value => value.trim()).filter(Boolean);
  const allowedCountries = [], allowedSubdivisions = [];
  if (!parts.length) return {};
  for (const part of parts) {
    if (part.length < 3) return {};
    const key = geographyKey(part.replace(/^the\s+/i, ""));
    const country = countryLookup.get(key);
    const subdivisions = subdivisionReference.filter(([, name]) => geographyKey(name) === key).map(([code]) => code);
    if (Number(Boolean(country)) + subdivisions.length !== 1) return {};
    if (country) allowedCountries.push(country);
    else allowedSubdivisions.push(subdivisions[0]);
  }
  return { allowedCountries: [...new Set(allowedCountries)], allowedSubdivisions: [...new Set(allowedSubdivisions)] };
}

function locationMatchesQualifyingGeography(job, qualifyingGeography) {
  const rawLocation = cleanText(job.Location || job.RawLocation);
  if (!rawLocation || /\bremote\b|\banywhere\b|\bglobal\b|\bworldwide\b/i.test(rawLocation)) {
    return false;
  }

  const normalizeLocation = (value) => normalizeText(value)
    .replace(/\./g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  const geography = normalizeLocation(qualifyingGeography);
  const locationCandidates = Array.from(new Set([
    normalizeLocation(rawLocation),
    normalizeLocation(rawLocation.split(",")[0]),
  ])).filter((value) => value.length >= 5);

  return locationCandidates.some((location) => geography.includes(location));
}

function getGreenhouseRoleEvidence(job) {
  const description = normalizeText(job.Description);
  const conditionalOffice = getGreenhouseConditionalOfficeEvidence(job.Description);

  return {
    hasRemoteNegation: greenhouseRemoteNegationPatterns.some((pattern) => pattern.test(description)),
    deniesRemoteWork: greenhouseRemoteWorkDenialPatterns.some((pattern) => pattern.test(description)),
    hasExplicitHybrid: greenhouseExplicitHybridPatterns.some((pattern) => pattern.test(description)),
    hasExplicitRemoteArrangement: greenhouseExplicitRemoteArrangementPatterns.some((pattern) => pattern.test(description)),
    requiresFullTimeOffice: greenhouseFullTimeOfficePatterns.some((pattern) => pattern.test(description)),
    conditionalOffice,
  };
}

function removeRemoteNegations(text) {
  return greenhouseRemoteNegationPatterns.reduce(
    (result, pattern) => result.replace(new RegExp(pattern.source, "gi"), " "),
    text
  );
}

const referenceFiles = [
  "work-arrangement-aliases", "location-aliases", "location-countries", "location-subdivisions", "location-cities",
].map((file) => "data/config/" + file + ".json");
const [arrangementAliases, locationAliases, { countries: countryReference },
  { subdivisions: subdivisionReference }, { cities: cityReference }] = referenceFiles.map((file) => require("../../" + file));
const { getPublicJobUrl } = require("./public-job-url-overrides");

const unique = (values) => [...new Set(values.filter(Boolean))];
const geographyKey = (value) => normalizeText(value).normalize("NFKD")
  .replace(/\p{M}/gu, "").replace(/\./g, "").replace(/[–—]/g, "-");
const countries = countryReference.map(([code, , name, region]) => ({ code, name, region }));
const countryByCode = new Map(countries.map((country) => [country.code, country]));
const regions = Object.fromEntries(unique(countries.map(({ region }) => region)).map((region) => [
  region, countries.filter((country) => country.region === region).map(({ code }) => code).join(" "),
]));
const countryLookup = new Map(countryReference.flatMap(([code, alpha3, name]) =>
  [code, alpha3, name, ...(locationAliases.countries[code] || [])].map((alias) => [geographyKey(alias), code])
));
const subdivisionLookup = new Map(subdivisionReference.map(([code]) => [geographyKey(code), code]));
const subdivisionNames = new Map(subdivisionReference.map(([code, name]) => [geographyKey(name), code]));
const cityLookup = new Map(cityReference.flatMap(([id, name, countryCode, subdivisionCode, sourceName]) =>
  unique([name, sourceName, ...(locationAliases.cities[id] || [])]).map((alias) => [
    geographyKey(alias), { id, name, countryCode, subdivisionCode },
  ])
));
const macroRegions = locationAliases.macroRegions;
const macroLookup = new Map(Object.entries(macroRegions).flatMap(([code, region]) =>
  region.aliases.map((alias) => [geographyKey(alias), code])
));
const macroCombinationLookup = new Map(Object.entries(locationAliases.macroRegionCombinations)
  .map(([label, codes]) => [geographyKey(label), codes]));
const globalLookup = new Set(locationAliases.global.map(geographyKey));
const arrangementLookup = new Map(Object.entries(arrangementAliases).flatMap(([arrangement, aliases]) =>
  aliases.map((alias) => [normalizeText(alias), arrangement])
));
const arrangementPattern = new RegExp(
  "(?<![\\p{L}\\p{N}])(" + [...arrangementLookup.keys()].sort((a, b) => b.length - a.length)
    .map(RegExp.escape).join("|") + ")(?![\\p{L}\\p{N}])",
  "giu"
);
const arrangementPriority = ["Hybrid", "Remote", "Onsite", "Unknown"];

function preferredArrangement(values) {
  return arrangementPriority.find((arrangement) => values.includes(arrangement));
}

function extractArrangement(rawText) {
  const arrangements = [];
  const geographyText = removeRemoteNegations(rawText).replace(arrangementPattern, (alias) => {
    arrangements.push(arrangementLookup.get(normalizeText(alias)));
    return " ";
  })
    .replace(/^[\s,():–—-]+|[\s,():–—-]+$/g, "")
    .replace(/^(?:anywhere in|within|based in|in|from)\s+(?:the\s+)?/i, "")
    .replace(/^eligible\s+(.+?)\s+(?:locations|states)$/i, "$1")
    .trim();
  return { rawText, geographyText, arrangements: unique(arrangements) };
}

function findCountry(part, { allowLowercaseCodes = false } = {}) {
  const key = geographyKey(part);
  if (/^[a-z]{2,3}$/.test(key) && !allowLowercaseCodes &&
      !/^[A-Z.]{2,5}$/.test(part) && !["us", "usa", "uk"].includes(key)) return undefined;
  return countryLookup.get(key);
}

function findSubdivision(part, index, parts, explicitCountries, city) {
  const key = geographyKey(part);
  const exact = subdivisionLookup.get(key) || (!city || index > 0 ? subdivisionNames.get(key) : undefined);
  if (exact && (!explicitCountries.size || explicitCountries.has(exact.slice(0, 2)))) return exact;
  if (index === 0 || !/^[A-Z]{2,3}$/.test(part)) return undefined;

  const qualifiers = [...explicitCountries];
  if (qualifiers.length) {
    return qualifiers.map((code) => subdivisionLookup.get(code.toLowerCase() + "-" + key)).find(Boolean);
  }

  // A bare suffix in a city/state pair is useful only with known context.
  // US and Canadian postal suffixes are mutually exclusive in this reference.
  const candidates = [city?.countryCode, "US", "CA"].filter(Boolean);
  if (parts.length > 1) {
    return candidates.map((code) => subdivisionLookup.get(code.toLowerCase() + "-" + key)).find(Boolean);
  }
  return undefined;
}

function resolveLocationClause(clause) {
  const { geographyText, arrangements } = clause;
  // Keep the original clause while withholding geography that the text excludes.
  if (geographicExclusion.test(geographyText)) {
    return { ...clause, scope: "unknown", countryCodes: [], explicitCountryCodes: [],
      subdivisionCodes: [], macroRegionCodes: [], explicitGlobal: false, cities: [] };
  }
  const encoded = geographyText.match(/^([A-Z]{2,3})-([A-Z0-9]{1,3})-(.+)$/);
  const encodedCountry = encoded && findCountry(encoded[1]);
  const encodedSubdivision = encodedCountry && subdivisionLookup.get(geographyKey(encodedCountry + "-" + encoded[2]));
  const textParts = geographyText.split(/[,()]+/).flatMap((text) => {
    const part = text.replace(/^\s*open to (?:all )?(?:applicants|candidates) (?:(?:located|based|anywhere) )?in\s+(?:the\s+)?/i, "");
    // A country qualifies a time-zone restriction only if the location is explicit.
    const timeZoneCountry = part.trim().match(/\btime zones? located within (?:the )?(.+)$/i)?.[1];
    if (timeZoneCountry && findCountry(timeZoneCountry)) return [timeZoneCountry];
    const qualifiedCountry = arrangements.includes("Remote") && part.trim().match(/^(.+?)\s+(national|nationwide|[a-z]{2,3})$/i);
    const code = qualifiedCountry && findCountry(qualifiedCountry[1]);
    if (code) {
      const [, label, qualifier] = qualifiedCountry;
      if (/^nation(?:al|wide)$/i.test(qualifier)) return [label];
      const subdivision = /^[A-Z]{2,3}$/.test(qualifier) && subdivisionLookup.get(geographyKey(code + "-" + qualifier));
      if (subdivision) return [label, subdivision];
    }
    const pieces = part.split(/\s+-\s+/).map(cleanText);
    if (pieces.length > 1 && pieces.some((piece) => findCountry(piece))) return pieces;
    const countries = part.split(/\s+(?:and|or)\s+/i).map((name) => cleanText(name).replace(/^the\s+/i, ""));
    if (!findCountry(cleanText(part)) && countries.length > 1 && countries.every((name) => findCountry(name))) return countries;
    return [part];
  });
  const parts = (encodedSubdivision ? [encoded[3], encodedSubdivision, encodedCountry] : textParts)
    .map(cleanText).filter(Boolean);
  const explicitCountryCodes = new Set();
  const subdivisionCodes = new Set();
  const macroRegionCodes = new Set();
  let explicitGlobal = false;
  let city = parts.map((part) => findCountry(part) ? undefined : cityLookup.get(geographyKey(part))).find(Boolean);
  const countryCandidates = parts.map((part) => findCountry(part));

  for (const [index, part] of parts.entries()) {
    const code = findCountry(part);
    const key = geographyKey(part);
    if (globalLookup.has(key)) explicitGlobal = true;
    if (macroLookup.has(key)) macroRegionCodes.add(macroLookup.get(key));
    for (const region of macroCombinationLookup.get(key) || []) macroRegionCodes.add(region);
    if (subdivisionLookup.has(key)) {
      explicitCountryCodes.add(subdivisionLookup.get(key).slice(0, 2));
    }
    if (!code) continue;

    // A same-named subdivision takes the explicitly stated parent country.
    const namedSubdivision = subdivisionNames.get(key);
    if (namedSubdivision && countryCandidates.some((candidate, otherIndex) =>
      otherIndex !== index && candidate === namedSubdivision.slice(0, 2))) continue;

    // "CA" is a country alone, and usually a state in a US city/state pair.
    const contextualSubdivision = index > 0 && findSubdivision(part, index, parts, new Set(), city);
    if (!contextualSubdivision || city?.countryCode === code || part.length > 3) explicitCountryCodes.add(code);
  }

  const codeCountries = new Set(parts.flatMap((part, index) => {
    if (!subdivisionLookup.has(geographyKey(part)) && (index === 0 || !/^[A-Z]{2,3}$/.test(part))) return [];
    const code = findSubdivision(part, index, parts, explicitCountryCodes, city);
    return code ? [code.slice(0, 2)] : [];
  }));
  const subdivisionContext = explicitCountryCodes.size ? explicitCountryCodes : codeCountries;
  for (const [index, part] of parts.entries()) {
    const code = findSubdivision(part, index, parts, subdivisionContext, city);
    if (code) subdivisionCodes.add(code);
  }
  const constrainedCountries = unique([...explicitCountryCodes, ...[...subdivisionCodes].map((code) => code.slice(0, 2))]);
  if (city && (constrainedCountries.length > 0 && !constrainedCountries.includes(city.countryCode) ||
      city.subdivisionCode && subdivisionCodes.size > 0 && !subdivisionCodes.has(city.subdivisionCode))) city = undefined;

  const countryCodes = unique([...constrainedCountries, city?.countryCode]);
  const scope = city ? "city" : subdivisionCodes.size ? "subdivision" : countryCodes.length ? "country"
    : macroRegionCodes.size ? "macro_region" : explicitGlobal || (!geographyText && arrangements.includes("Remote")) ? "global" : "unknown";

  return {
    ...clause,
    scope,
    countryCodes,
    explicitCountryCodes: [...explicitCountryCodes],
    subdivisionCodes: [...subdivisionCodes],
    macroRegionCodes: [...macroRegionCodes],
    explicitGlobal,
    cities: city ? [city] : [],
  };
}

function splitLocation(value) {
  return String(value ?? "").replace(/^\s*Multiple locations(?: \(\d+ postings\))?:\s*/i, "")
    .split(/[;|/\n]+/).filter((part) => cleanText(part));
}

function parseLocation(value) {
  // Finish extracting arrangement tokens before looking up any geography.
  const clauses = splitLocation(value).map(extractArrangement);
  return clauses.map(resolveLocationClause);
}

function getAddressClauses(values) {
  return (Array.isArray(values) ? values : [values]).flatMap((value) => splitLocation(value)).map((part) => {
    const clause = resolveLocationClause(extractArrangement(part));
    const code = findCountry(cleanText(part), { allowLowercaseCodes: true });
    if (!code) return clause;
    return { ...clause, countryCodes: [code], explicitCountryCodes: [code], scope: "country" };
  });
}

const locationMetadataVersion = 2;
const locationLabel = /^(?:job|role|work|posting)?\s*location\s*:\s*(.+)$/i;
const roleLocation = /^(?:this|the)\s+(?:role|position|job|posting)\s+(?:is|will be|can be|may be)\s+(?:available(?:\s+only)?\s+in|open(?:\s+only)?\s+to\s+(?:candidates|applicants)\s+(?:in|based in)|based in|located in|(?:fully\s+)?remote\s+(?:in|within|from))\s+(.+)$/i;
const candidateLocation = /^(?:(?:qualified|successful|selected|eligible)\s+)?(?:candidates?|applicants?|you)\s+(?:must|are required to|need to|may|can)\s+(?:be\s+(?:based|located)\s+(?:in|within)|(?:live|reside)\s+(?:in|within)|work\s+(?:remotely\s+)?from|work\s+remotely\s+in)\s+(.+)$/i;
const unrelatedGeography = /\b(?:salary|compensation|pay range|base pay|pay transparency|work authorization|authori[sz]ed to work|visa sponsorship|citizenship|headquarters?|headquartered|clients?)\b/i;
const geographicExclusion = /\b(?:except|excluding|outside|other than|ineligible|not (?:eligible|available|located|based|open|including))\b/i;

function locationEvidenceClauses(value) {
  const text = cleanText(value).replace(/^the\s+/i, "").replace(/[.!?]+$/, "")
    .replace(/(?:\s+|-)based$|\s+only$/i, "").trim();
  if (geographicExclusion.test(text)) return [];
  // Keep a parenthesized list in an explicit candidate geography requirement.
  const list = text.match(/^one of (?:the|our)\s+(?:[\w-]+\s+){0,5}countries\s*\(/i);
  if (!list) {
    return splitLocation(text).flatMap((rawText) => {
      const clause = extractArrangement(rawText);
      const label = clause.geographyText.split("(", 1)[0];
      const alternatives = rawText.split(/\s+or\s+(?![^()]*\))/i);
      if (alternatives.length === 1 || macroCombinationLookup.has(geographyKey(label))) return [resolveLocationClause(clause)];
      return alternatives.map((part) => resolveLocationClause(extractArrangement(part.replace(/^the\s+/i, ""))));
    });
  }
  let depth = 1;
  for (let i = list[0].length; i < text.length; i++) {
    if (text[i] === "(") depth++;
    if (text[i] === ")" && --depth === 0) return parseLocation(text.slice(list[0].length, i));
  }
  return [];
}

function getTitleClauses(value) {
  const title = cleanText(value);
  const labels = title.split(/\s+[-–—|]\s+/).slice(1);
  for (const match of title.matchAll(/(\bremote\s*)?\(([^()]*)\)|\[([^[\]]*)\]/gi)) {
    labels.push((match[1] || "") + (match[2] || match[3] || ""));
  }
  return labels.filter((label) => /^(?:fully\s+)?remote\b|\bremote$/i.test(cleanText(label))).flatMap(locationEvidenceClauses);
}

function getDescriptionClauses(description) {
  // Greenhouse can return HTML markup as entities. Recover block boundaries first.
  const text = cleanText(description)
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/?(?:p|div|li|br|h[1-6]|tr)\b[^>]*>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(?:amp;)+/gi, "&")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/\b(?:[a-z]\.){2,3}(?=\W|$)/gi, (value, index, input) => {
      const next = input.slice(index + value.length);
      const startsSentence = /^\s+(?:This|The|Candidates|Applicants|You|We|Our|Salary|Compensation|Benefits)\b/.test(next);
      return value.replace(/\./g, "") + (startsSentence ? "." : "");
    });
  const clauses = [];
  for (const segment of text.split(/(?<=[.!?])\s+|\n+/)) {
    const sentence = cleanText(segment).replace(/[ \t]+/g, " ");
    if (unrelatedGeography.test(sentence)) continue;
    const match = sentence.match(locationLabel) || sentence.match(roleLocation) || sentence.match(candidateLocation);
    if (match) clauses.push(...locationEvidenceClauses(match[1]));
  }
  return clauses;
}

function summarizeGeography(clauses) {
  return {
    countryCodes: unique(clauses.flatMap((clause) => clause.countryCodes)),
    explicitCountryCodes: unique(clauses.flatMap((clause) => clause.explicitCountryCodes)),
    subdivisionCodes: unique(clauses.flatMap((clause) => clause.subdivisionCodes)),
    macroRegionCodes: unique(clauses.flatMap((clause) => clause.macroRegionCodes)),
    explicitGlobal: clauses.some((clause) => clause.explicitGlobal),
  };
}

function getLocationEvidence(locationClauses, structuredCountries, job, remoteStatus) {
  const addressClauses = getAddressClauses(structuredCountries);
  const fromAddress = summarizeGeography(addressClauses);
  const fromLocation = summarizeGeography(locationClauses);
  const hasGeography = (geography) => geography.countryCodes.length || geography.macroRegionCodes.length || geography.explicitGlobal;
  const remoteLocationDenied = remoteStatus === "Remote" && locationRemoteDenial.test(cleanText(job.Description));
  const usePostingText = remoteStatus === "Remote" && !remoteLocationDenied && !hasGeography(fromAddress) &&
    !fromLocation.explicitCountryCodes.length && !fromLocation.macroRegionCodes.length && !fromLocation.explicitGlobal &&
    fromLocation.countryCodes.every((code) => code === "US");
  const titleClauses = usePostingText ? getTitleClauses(job.Title) : [];
  const descriptionClauses = usePostingText ? getDescriptionClauses(job.Description) : [];
  const haveDisjointCountries = (left, right) =>
    left.length && right.length && !left.some((code) => right.includes(code));
  const addressConflict = haveDisjointCountries(fromAddress.explicitCountryCodes, fromLocation.explicitCountryCodes);
  const titleCountries = summarizeGeography(titleClauses).explicitCountryCodes;
  const descriptionCountries = summarizeGeography(descriptionClauses).explicitCountryCodes;
  const textConflict = haveDisjointCountries(titleCountries, descriptionCountries);
  const summary = summarizeGeography([...addressClauses, ...locationClauses, ...titleClauses, ...descriptionClauses]);
  const countryNames = (codes) => codes.map((code) => countryByCode.get(code).name);
  const diagnostics = addressConflict ? [
    "Country evidence conflict: structured address=" + countryNames(fromAddress.explicitCountryCodes).join("|") +
    " differs from posting location=" + countryNames(fromLocation.explicitCountryCodes).join("|"),
  ] : [];
  if (textConflict) {
    diagnostics.push("Country evidence conflict: posting title=" + countryNames(titleCountries).join("|") +
      " differs from posting description=" + countryNames(descriptionCountries).join("|"));
  }
  const scopes = unique(locationClauses.map((clause) => clause.scope));
  const fallbackScope = summary.countryCodes.length ? "country" : summary.macroRegionCodes.length ? "macro_region"
    : remoteStatus === "Remote" && (!locationClauses.length || scopes.includes("global")) ? "global" : "unknown";
  const scope = locationClauses.length > 1 ? "multi_location"
    : hasGeography(fromLocation) ? scopes[0] : fallbackScope;
  return {
    metadata: { version: locationMetadataVersion, scope, clauses: locationClauses, addressClauses, titleClauses, descriptionClauses,
      ...summary, countryConflict: Boolean(addressConflict || textConflict), remoteLocationDenied },
    countrySignals: [...countryNames(summary.explicitCountryCodes), ...summary.macroRegionCodes.map((code) => macroRegions[code].name)],
    diagnostics,
  };
}

function hasPhysicalLocation(clauses) {
  return clauses.some((clause) => ["city", "subdivision"].includes(clause.scope));
}

function getRemoteStatus(signals, clauses, options = {}) {
  const locationArrangements = unique(clauses.flatMap((clause) => clause.arrangements));
  const locationArrangement = preferredArrangement(locationArrangements);
  // A mixed listing retains its clause-level arrangements. The flat feed has
  // one status, so it retains the existing Hybrid-first order.
  if (locationArrangements.filter((value) => value !== "Unknown").length > 1) return locationArrangement;
  if (locationArrangement === "Onsite") return "Onsite";
  if (signals.some((signal) => ["hybrid", "office days"].includes(signal))) {
    return "Hybrid";
  }

  if (locationArrangement === "Remote" ||
      signals.some((signal) => ["remote", "anywhere in the us", "distributed", "work from home"].includes(signal))) {
    return "Remote";
  }

  if (signals.some((signal) => ["onsite", "must be located in"].includes(signal))) {
    return "Onsite";
  }

  if (options.allowCityFallback !== false && hasPhysicalLocation(clauses)) {
    return "Onsite";
  }

  return "Unknown";
}

function getRecognizedWorkplaceType(value) {
  const text = normalizeText(value).replace(/_/g, " ");
  return arrangementLookup.get(text) || arrangementLookup.get(text.replace(/[\s-]+/g, "")) || "";
}

function getStructuredWorkArrangement(workplaceType, isRemote) {
  const rawWorkplaceType = cleanText(workplaceType);
  const recognizedWorkplaceType = getRecognizedWorkplaceType(rawWorkplaceType);
  const hasIsRemote = typeof isRemote === "boolean";
  const remoteStatus = recognizedWorkplaceType === "Unknown" ? "" : recognizedWorkplaceType;
  const evidence = [];
  const diagnostics = [];

  if (rawWorkplaceType) evidence.push(`workplaceType=${rawWorkplaceType}`);
  if (hasIsRemote) evidence.push(`isRemote=${isRemote}`);

  if (rawWorkplaceType && !recognizedWorkplaceType) {
    diagnostics.push(`Unrecognized workplaceType=${rawWorkplaceType}`);
  }

  const expectedIsRemote = remoteStatus
    ? recognizedWorkplaceType !== "Onsite"
    : null;

  if (hasIsRemote && expectedIsRemote !== null && expectedIsRemote !== isRemote) {
    diagnostics.push(`Work arrangement conflict: workplaceType=${rawWorkplaceType} conflicts with isRemote=${isRemote}`);
  }

  return {
    remoteStatus,
    evidence,
    diagnostics,
  };
}

function hasExplicitRoleOfficeRequirement(job) {
  const description = normalizeText(job.Description);
  if (!description) return false;

  return (
    /\bthis (is )?(a )?hybrid (role|position|job)\b/.test(description) ||
    /\bthis (role|position|job) (is|will be) hybrid\b/.test(description) ||
    /\b(this (role|position|job)|you) (requires?|will be required|will be expected|are expected)\b[^.]{0,160}\b(in[- ]office|from [^.]{0,80}\boffice|at [^.]{0,80}\boffice)\b/.test(description) ||
    /\b\d+\s+days?\s+(a|per|each)\s+week\b[^.]{0,100}\b(in|at|from)\b[^.]{0,80}\boffice\b/.test(description)
  );
}

function getArrangementConflictDiagnostic(job, structuredStatus, textStatus) {
  if (structuredStatus === "Remote" && ["Hybrid", "Onsite"].includes(textStatus)) {
    if (hasExplicitRoleOfficeRequirement(job)) {
      return `Work arrangement review: explicit role-specific office requirement conflicts with structured Remote (text classification=${textStatus})`;
    }

    if (textStatus === "Hybrid") {
      return "Work arrangement note: structured Remote overrides hybrid text with no explicit role-specific office-day requirement";
    }
  }

  return `Work arrangement conflict: structured ${structuredStatus} overrides text classification=${textStatus}`;
}

function getRemoteConfidence(remoteStatus, signals, countrySignals) {
  if (remoteStatus === "Unknown") {
    return "none";
  }

  if (remoteStatus === "Remote" && countrySignals.length > 0) {
    return "high";
  }

  if (remoteStatus === "Remote") {
    return "medium";
  }

  if (remoteStatus === "Hybrid" || remoteStatus === "Onsite") {
    return signals.length > 0 ? "high" : "medium";
  }

  return "low";
}

function getUSRemoteEligible(remoteStatus, geography) {
  if (remoteStatus === "Onsite" || remoteStatus === "Hybrid") {
    return false;
  }
  if (remoteStatus !== "Remote" || geography.countryConflict || geography.remoteLocationDenied) return "unknown";
  if (geography.explicitCountryCodes.includes("US")) return true;
  if (geography.explicitGlobal || geography.countryCodes.includes("US") ||
      geography.macroRegionCodes.some((code) => macroRegions[code].includesUS)) return "unknown";
  if (geography.countryCodes.length || geography.macroRegionCodes.length) return false;
  return "unknown";
}

function getLocationRisk(remoteStatus, usRemoteEligible, countrySignals) {
  if (remoteStatus === "Remote" && usRemoteEligible === true) {
    return "LOW";
  }

  if (remoteStatus === "Remote" && usRemoteEligible === false) {
    return "HIGH";
  }

  if (
    remoteStatus === "Remote" &&
    (usRemoteEligible === "unknown" ||
      countrySignals.some((signal) => ["North America", "Americas"].includes(signal)))
  ) {
    return "MEDIUM";
  }

  if (remoteStatus === "Onsite" || remoteStatus === "Hybrid") {
    return "HIGH";
  }

  return "UNKNOWN";
}

function getReviewReason(remoteStatus, usRemoteEligible, signals, countrySignals) {
  if (remoteStatus === "Remote" && usRemoteEligible === true) {
    return "Remote role with US eligibility signal";
  }

  if (remoteStatus === "Remote" && usRemoteEligible === false) {
    return "Remote signal found, but location appears non-US or location-limited";
  }

  if (remoteStatus === "Remote") {
    return "Remote role but country eligibility is unclear";
  }

  if (remoteStatus === "Hybrid") {
    return "Hybrid or office-days signal found";
  }

  if (remoteStatus === "Onsite") {
    return signals.includes("must be located in") || signals.includes("based in")
      ? "Location-specific requirement found"
      : "City-specific or onsite location signal found";
  }

  if (countrySignals.length > 0) {
    return "Country or region signal found, but work arrangement is unclear";
  }

  return "Insufficient location/work arrangement signal";
}

function detectWorkArrangement(job, structuredEvidence = {}, options = {}) {
  const text = getHaystack(job);
  const isGreenhouse = normalizeText(options.ats || job.ATS) === "greenhouse";
  const locations = unique([job.Location || job.RawLocation,
    ...(Array.isArray(structuredEvidence.additionalLocations) ? structuredEvidence.additionalLocations : [])]);
  const locationClauses = [...new Map(locations.flatMap(parseLocation)
    .map((clause) => [cleanText(clause.rawText), clause])).values()];
  const greenhouseEvidence = isGreenhouse
    ? getGreenhouseRoleEvidence(job)
    : {
      hasRemoteNegation: false,
      deniesRemoteWork: false,
      hasExplicitHybrid: false,
      hasExplicitRemoteArrangement: false,
      requiresFullTimeOffice: false,
      conditionalOffice: {
        hasConditionalOfficeRequirement: false,
        qualifyingGeography: "",
        officeRequirement: "",
        explicitlyPermitsRemoteOutside: false,
        remoteOutsideEvidence: "",
      },
    };
  const signalText = removeRemoteNegations(text);
  const remoteSignals = getRemoteSignal(signalText);
  const hasUsLocation = locationClauses.some((clause) => clause.explicitCountryCodes.includes("US"));
  if (hasUsLocation && remoteSignals.includes("remote")) remoteSignals.splice(1, 0, "remote us");
  if (hasUsLocation && /\banywhere in\b/.test(signalText)) remoteSignals.push("anywhere in the us");
  if (isGreenhouse && greenhouseEvidence.hasExplicitHybrid && !remoteSignals.includes("hybrid")) {
    remoteSignals.push("hybrid");
  }
  const greenhouseFullWeekOnsite = (
    greenhouseEvidence.deniesRemoteWork &&
    greenhouseEvidence.requiresFullTimeOffice &&
    !greenhouseEvidence.hasExplicitHybrid
  );
  const greenhouseConditionalOfficeApplies = (
    greenhouseEvidence.conditionalOffice.hasConditionalOfficeRequirement &&
    locationMatchesQualifyingGeography(
      job,
      greenhouseEvidence.conditionalOffice.qualifyingGeography
    )
  );
  const greenhouseConditionalHybrid = (
    greenhouseConditionalOfficeApplies &&
    (greenhouseEvidence.hasExplicitRemoteArrangement || greenhouseEvidence.hasExplicitHybrid)
  );
  const greenhouseConditionalOfficeUnresolved = (
    greenhouseEvidence.conditionalOffice.hasConditionalOfficeRequirement &&
    !greenhouseEvidence.conditionalOffice.explicitlyPermitsRemoteOutside &&
    !greenhouseEvidence.hasExplicitHybrid &&
    !greenhouseConditionalOfficeApplies
  );
  const statusSignals = isGreenhouse && greenhouseEvidence.hasRemoteNegation && !greenhouseFullWeekOnsite
    ? remoteSignals.filter((signal) => !["onsite", "must be located in"].includes(signal))
    : remoteSignals;
  const textRemoteStatus = greenhouseFullWeekOnsite
    ? "Onsite"
    : greenhouseConditionalHybrid
      ? "Hybrid"
      : greenhouseConditionalOfficeUnresolved
        ? "Unknown"
        : getRemoteStatus(statusSignals, locationClauses, {
          allowCityFallback: !(isGreenhouse && greenhouseEvidence.hasRemoteNegation),
        });
  const structured = getStructuredWorkArrangement(
    structuredEvidence.workplaceType,
    structuredEvidence.isRemote
  );
  const labeledTextStatus = getRemoteStatus(statusSignals, locationClauses, { allowCityFallback: false });
  const remoteFlagFallback = structuredEvidence.isRemote === true &&
    labeledTextStatus === "Unknown" && signalText === text;
  const remoteStatus = structured.remoteStatus || (remoteFlagFallback ? "Remote" : textRemoteStatus);
  const countryEvidence = getLocationEvidence(locationClauses, structuredEvidence.addressCountries,
    { Title: job.Title, Description: structuredEvidence.locationDescription ?? job.Description }, remoteStatus);
  const { metadata, countrySignals } = countryEvidence;
  const conditionalPolicy = getConditionalWorkPolicy(job.Description, greenhouseEvidence.conditionalOffice);
  if (conditionalPolicy) metadata.conditionalWorkPolicy = conditionalPolicy;
  const sourceLocations = Object.entries(structuredEvidence.sourceLocations || {}).filter(([, value]) => value !== undefined);
  if (sourceLocations.length) metadata.sourceLocations = Object.fromEntries(sourceLocations);
  const usRemoteEligible = getUSRemoteEligible(remoteStatus, geographyForRemote(metadata));
  const diagnostics = [...structured.diagnostics, ...countryEvidence.diagnostics];

  if (greenhouseFullWeekOnsite) {
    remoteSignals.push("full-time office attendance", "remote work denied");
    diagnostics.push("Greenhouse role evidence: full-time office attendance and remote work denied");
  } else if (
    greenhouseEvidence.deniesRemoteWork &&
    greenhouseEvidence.requiresFullTimeOffice &&
    greenhouseEvidence.hasExplicitHybrid
  ) {
    diagnostics.push(
      "Work arrangement conflict: explicit Hybrid evidence conflicts with full-time office attendance and remote-work denial; Hybrid retained"
    );
  } else if (greenhouseEvidence.hasRemoteNegation && textRemoteStatus === "Unknown") {
    diagnostics.push(
      "Work arrangement review: remote wording is negated, but full-week office attendance is not established"
    );
  }

  if (greenhouseEvidence.conditionalOffice.hasConditionalOfficeRequirement) {
    remoteSignals.push("conditional office requirement");
    const qualifyingGeography = greenhouseEvidence.conditionalOffice.qualifyingGeography;
    const officeRequirement = greenhouseEvidence.conditionalOffice.officeRequirement;

    if (greenhouseConditionalOfficeApplies) {
      remoteSignals.push("office days in qualifying location");
      diagnostics.push(
        `Greenhouse role evidence: recurring office requirement applies to this posting location (posting location: ${cleanText(job.Location || job.RawLocation)}; qualifying geography: ${qualifyingGeography}; office requirement: ${officeRequirement})`
      );
    } else if (greenhouseEvidence.conditionalOffice.explicitlyPermitsRemoteOutside) {
      remoteSignals.push("fully remote outside named locations");
      diagnostics.push(
        `Greenhouse role evidence: recurring office requirement applies to named candidate locations, and the source explicitly permits fully remote work outside them (qualifying geography: ${qualifyingGeography}; office requirement: ${officeRequirement}; remote evidence: ${greenhouseEvidence.conditionalOffice.remoteOutsideEvidence})`
      );
    } else if (greenhouseEvidence.hasExplicitHybrid) {
      diagnostics.push(
        `Work arrangement note: explicit Hybrid evidence retained; a recurring office requirement is tied to named candidate locations (qualifying geography: ${qualifyingGeography}; office requirement: ${officeRequirement})`
      );
    } else {
      diagnostics.push(
        `Work arrangement review: recurring office requirement applies to named candidate locations, but fully remote eligibility outside them is not stated (qualifying geography: ${qualifyingGeography}; office requirement: ${officeRequirement})`
      );
    }
  }

  if (structured.remoteStatus && textRemoteStatus !== "Unknown" && textRemoteStatus !== structured.remoteStatus) {
    diagnostics.push(getArrangementConflictDiagnostic(job, structured.remoteStatus, textRemoteStatus));
  }

  const locationReviewReason = getReviewReason(remoteStatus, usRemoteEligible, remoteSignals, countrySignals);

  return {
    WorkArrangement: remoteStatus,
    RemoteStatus: remoteStatus,
    RemoteSignal: [...structured.evidence, ...remoteSignals].join(" | "),
    RemoteConfidence: structured.remoteStatus
      ? "high"
      : getRemoteConfidence(remoteStatus, remoteSignals, countrySignals),
    LocationCountrySignal: countrySignals.join(" | "),
    LocationMetadata: metadata,
    USRemoteEligible: usRemoteEligible,
    LocationRisk: getLocationRisk(remoteStatus, usRemoteEligible, countrySignals),
    LocationReviewReason: [locationReviewReason, ...diagnostics].join("; "),
  };
}

function geographyForRemote(metadata) {
  const explicitRemoteClauses = metadata.clauses.filter((clause) => clause.arrangements.includes("Remote"));
  const hasOtherArrangement = metadata.clauses.some((clause) =>
    clause.arrangements.some((arrangement) => ["Hybrid", "Onsite"].includes(arrangement)));
  if (!hasOtherArrangement) return metadata;
  return {
    ...summarizeGeography([...explicitRemoteClauses, ...metadata.addressClauses]),
    countryConflict: metadata.countryConflict,
    remoteLocationDenied: metadata.remoteLocationDenied,
  };
}

function readWorkArrangement(row) {
  return getRecognizedWorkplaceType(row.WorkArrangement || row.RemoteStatus || row["Work Arrangement"]);
}

function readLocationMetadata(row, remoteStatus = readWorkArrangement(row)) {
  let metadata = row.LocationMetadata;
  if (typeof metadata === "string" && metadata) {
    try { metadata = JSON.parse(metadata); } catch { metadata = null; }
  }
  if (Array.isArray(metadata?.clauses) && Array.isArray(metadata.addressClauses)) {
    if (metadata.version === locationMetadataVersion) return metadata;
    if (metadata.version === 1) {
      // Reuse retained source text. The previous geographical conclusions and
      // the saved eligibility flag are historical observations.
      const locationTexts = unique([row.Location || row.RawLocation, ...metadata.clauses.map((clause) => clause.rawText)]);
      const clauses = [...new Map(locationTexts.flatMap(parseLocation)
        .map((clause) => [cleanText(clause.rawText), clause])).values()];
      const addresses = metadata.addressClauses.map((clause) => clause.rawText);
      return getLocationEvidence(clauses, addresses, row, remoteStatus).metadata;
    }
  }
  return getLocationEvidence(parseLocation(row.Location || row.RawLocation), [], row, remoteStatus).metadata;
}

function readConditionalWorkPolicy(row) {
  const metadata = readLocationMetadata(row);
  const policy = metadata.conditionalWorkPolicy;
  return policy && typeof policy === "object" && Array.isArray(policy.remoteOptions) ? policy : null;
}

// Candidate review can change eligibility without changing the saved arrangement.
// Return null when the arrangement excludes this row from candidate review.
function reviewCandidateWorkArrangement(row) {
  const policy = readConditionalWorkPolicy(row);
  const description = typeof row.Description === "string" ? row.Description : "";
  const supported = item => typeof item?.sourceText === "string" && item.sourceText && description.includes(item.sourceText);
  const office = ["conditional", "conflicting", "incomplete"].includes(policy?.status) &&
    Array.isArray(policy.officeRequirements) && policy.officeRequirements.some(supported);
  const remoteOption = office && policy.remoteOptions.some(item =>
    ["outside_office_area", "alternative_geography"].includes(item?.relation) && supported(item));
  if (!["Remote", "Unknown"].includes(String(row.RemoteStatus || "")) && !remoteOption) return null;

  const reasons = [];
  if (office) {
    if (policy.status === "conflicting") reasons.push("Conflicting conditional work arrangement; candidate eligibility requires review");
    else if (remoteOption) reasons.push("Conditional remote option; candidate eligibility requires review");
    else reasons.push("Conditional office attendance; remote eligibility requires review");
  }
  if (["restricted", "conflicting"].includes(policy?.status) &&
      Array.isArray(policy.geographicRestrictions) && policy.geographicRestrictions.some(supported)) {
    reasons.push("Employer states remote geographic restrictions; candidate eligibility requires review");
  }
  if (!reasons.length) return row;
  return {
    ...row,
    USRemoteEligible: "unknown",
    LocationReviewReason: [row.LocationReviewReason, ...reasons].filter(Boolean).join("; "),
  };
}

function readUsRemoteEligibility(row) {
  const arrangement = readWorkArrangement(row);
  if (arrangement !== "Remote") return getUSRemoteEligible(arrangement);
  return getUSRemoteEligible(arrangement, geographyForRemote(readLocationMetadata(row, arrangement)));
}

function isUsRemote(row) {
  return readUsRemoteEligibility(row) === true;
}

function hasExplicitUsLocation(value) {
  return parseLocation(value).some((clause) => clause.explicitCountryCodes.includes("US"));
}

function hasInternationalGeography(geography) {
  return geography.explicitGlobal || geography.countryCodes.some((code) => code !== "US") ||
    geography.macroRegionCodes.length > 0;
}

function hasExplicitInternationalLocation(value) {
  return hasInternationalGeography(summarizeGeography(parseLocation(value)));
}

function hasInternationalLocation(row) {
  return hasInternationalGeography(readLocationMetadata(row));
}

function isInternationalRemote(row) {
  if (readWorkArrangement(row) !== "Remote") return false;
  const geography = geographyForRemote(readLocationMetadata(row, "Remote"));
  return !geography.remoteLocationDenied && hasInternationalGeography(geography);
}

function isIncompleteLocation(value) {
  return /\+\d+ more\b/i.test(value);
}

// Report grouping needs one comparable place. Do not infer differences from
// spelling, mixed scopes, missing geography or a truncated list.
function reportPlace(value, titleLabel = "") {
  if (isIncompleteLocation(value)) return null;
  const clauses = parseLocation(value);
  if (clauses.length !== 1) return null;
  const { scope, cities, subdivisionCodes, countryCodes, macroRegionCodes, explicitGlobal } = clauses[0];
  if (explicitGlobal || countryCodes.length > 1 || subdivisionCodes.length > 1 ||
      macroRegionCodes.length > 1 || (countryCodes.length && macroRegionCodes.length)) return null;
  const code = cities[0]?.id || subdivisionCodes[0] || countryCodes[0] || macroRegionCodes[0];
  if (!code) return null;

  // Match the whole title label. A qualifier such as "API, Canada" can
  // mention the right country without being a name for that country.
  const label = geographyKey(titleLabel);
  const matchesLabel = Boolean(label) && (
    label === geographyKey(clauses[0].geographyText) ||
    (scope === "city" && cityLookup.get(label)?.id === code) ||
    (scope === "subdivision" && (subdivisionNames.get(label) || subdivisionLookup.get(label)) === code) ||
    (scope === "country" && findCountry(titleLabel) === code) ||
    (scope === "macro_region" && macroLookup.get(label) === code)
  );
  return { scope, code, matchesLabel };
}

function locationPlaces(row) {
  if (isIncompleteLocation(row.Location)) {
    return [{ region: "Needs location review", name: "Incomplete location list" }];
  }
  const metadata = readLocationMetadata(row);
  const places = metadata.countryCodes.map((code) => ({
    ...countryByCode.get(code),
    ...(!metadata.explicitCountryCodes.includes(code) ? { inferred: true } : {}),
  }));
  for (const code of metadata.macroRegionCodes) {
    const region = macroRegions[code];
    places.push({ region: region.region, name: region.name + " (country not specified)" });
  }
  if (metadata.explicitGlobal) places.push({ region: "Worldwide", name: "Worldwide (source label)" });
  return places.length ? places : [{ region: "Needs location review", name: "Country not resolved" }];
}

function createReportLocationLookup(details = []) {
  const key = (url) => normalizeText(url).replace(/\/+$/, "");
  const byUrl = new Map();
  for (const row of details) {
    for (const url of [row.URL, row.ApplyURL, getPublicJobUrl(row)]) {
      if (key(url)) byUrl.set(key(url), row);
    }
  }
  return (row) => {
    const urls = unique([row["Apply Link"], ...cleanText(row["Additional Apply Links"]).split(/\s*\|\s*/)]);
    const sources = urls.map((url) => byUrl.get(key(url))).filter(Boolean);
    return { sources, primary: byUrl.get(key(row["Apply Link"])), complete: urls.length > 0 && sources.length === urls.length };
  };
}

function reportMatchesLocation(details, predicate) {
  const lookup = createReportLocationLookup(details);
  return (row) => {
    const { sources } = lookup(row);
    const classified = sources.filter((source) => readWorkArrangement(source) || source.USRemoteEligible != null);
    if (classified.length) return classified.some(predicate);
    // A combined display can contain the location of a different variant.
    const grouped = cleanText(row["Additional Apply Links"]) || /^\s*Multiple locations\b/i.test(row.Location);
    return !grouped && !isIncompleteLocation(row.Location) && predicate(row);
  };
}

// Public display guard. Preserve the raw provider observation for review.
function requisitionLocation(value, source) {
  const match = /^'?(?:19|20)\d{2}-(\d+)$/.exec(cleanText(value));
  return Boolean(match && (!source || source.ATS === "icims" || match[1] === source.RawJobId));
}

// Project only the workplace statements that support a reviewed display.
// Never infer job eligibility or change a raw source field here.
function reviewedWorkEvidence(post, html, rendered = "", { observationOnly = false } = {}) {
  const { htmlToText } = require("./html-entities");
  const norm = s => htmlToText(s).normalize("NFKC").toLowerCase()
    .replace(/\s*([,:;%])\s*/g, "$1").replace(/\bon[- ]site\b/g, "onsite");
  const addresses = [post.jobLocation].flat().map(place => {
    const a = place?.address;
    if (!a?.addressLocality || !a.addressCountry) throw Error("Missing workplace address");
    return [a.addressLocality, a.addressRegion, a.addressCountry].map(norm);
  });
  if (addresses.length !== 1) throw Error("Multiple workplaces require review");
  const details = [];
  for (const [,label,value] of html.matchAll(/<dt\b[^>]*>([\s\S]*?)<\/dt>\s*<dd\b[^>]*>([\s\S]*?)<\/dd>/gi)) {
    const name = norm(label);
    if (/location|worksite|work arrangement|remote|hybrid|workplace/.test(name)) details.push([name,norm(value)]);
  }
  const description = norm(post.description || "");
  const terms = description.split(/(?<=[.!?])\s+/).filter(s =>
    /\b(remote|hybrid|onboarding|office attendance|days? (a|per) week|work (from home|remotely|in office)|onsite|in[- ]office (attendance|days?|work|presence)|must (live|reside)|based in|eligible (states|locations))\b/.test(s)
  ).map(s=>s.replace(/[.!?]+$/,''));
  const type = norm(post.jobLocationType || "");
  const workday = norm(rendered).match(/\bremote type\s+(.+?)\s+locations?\s+(.+?)\s+time type\b/);
  if (rendered && (!workday || workday[2] !== addresses[0][0])) throw Error("Workplace detail missing or changed");
  const labels = details.map(([,v])=>v);
  const explicit = workday ? workday[1] : labels.find(v=>/^hybrid[: ]/.test(v)) ||
    (labels.includes("onsite") ? "onsite" :
      type === "telecommute" && /\bfully remote\b/.test(description) &&
      /onboarding.{0,150}office/.test(description) ? "remote" : "");
  if (!explicit && !observationOnly) throw Error("No explicit workplace evidence");
  return { addresses, type, details: details.sort(), terms: [...new Set(terms)].sort(), explicit };
}

module.exports = {
  reviewCandidateWorkArrangement,
  reviewedWorkEvidence,
  requisitionLocation,
  countries,
  createReportLocationLookup,
  detectWorkArrangement,
  hasExplicitInternationalLocation,
  hasExplicitUsLocation,
  hasInternationalLocation,
  isIncompleteLocation,
  isInternationalRemote,
  isUsRemote,
  locationPlaces,
  readWorkArrangement,
  readConditionalWorkPolicy,
  readUsRemoteEligibility,
  referenceFiles,
  regions,
  reportMatchesLocation,
  reportPlace,
};
