"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { toConsumerJob } = require("../lib/job-finder-consumer");
const { parseICIMSJobs } = require("../lib/ats/icims");
const { fetchTalentBrewBoard, getListingJobs } = require("../lib/ats/talentbrew");
const outbound = require("../lib/outbound-http");
const { normalizeICIMSJob, normalizeTalentBrewJob } = require("../lib/jobs-normalize");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { buildJobExportArtifacts, publicFeedHeaders } = require("../lib/job-export");
const { buildSimplePublicRow, SIMPLE_PUBLIC_HEADERS } = require("../lib/simple-public-export");
const { parseCsvRecords, rowsToCsv } = require("../lib/csv");

const context = {
  company: "Example", companyKey: "example", catalogSlug: "example",
  boardUrl: "https://example.test", fetchUrl: "https://example.test/jobs",
  fetchedAt: "2026-12-19T12:00:00Z",
};

function detail(job) {
  const { publicFeedRows } = buildJobExportArtifacts([job], [], [], context.fetchedAt);
  assert.equal(publicFeedRows.length, 1);
  const row = parseCsvRecords(rowsToCsv(publicFeedHeaders, publicFeedRows)).rows[0];
  assert.deepEqual(JSON.parse(row.LocationMetadata), job.LocationMetadata);
  const simple = buildSimplePublicRow(job, context.fetchedAt);
  assert.deepEqual(Object.keys(simple), SIMPLE_PUBLIC_HEADERS);
  assert.deepEqual([simple.Location, simple["Work Arrangement"]], [row.Location, row.RemoteStatus]);
  return row;
}

test("iCIMS retains the header when a labeled location supplies the display", () => {
  const [card] = parseICIMSJobs('<li class="iCIMS_JobCardItem"><div class="header left"><span>Remote (US)</span></div>' +
    '<a href="/jobs/123/test/job"><h3>Technical Writer</h3></a><dt>Location</dt><dd>Austin, TX</dd></li>');
  const row = detail(normalizeICIMSJob(card, context, []));
  assert.deepEqual([row.Location, row.RawLocation], ["Austin, TX", "Austin, TX"]);
  assert.equal(row.RemoteStatus, "Onsite");
  const sources = JSON.parse(row.LocationMetadata).sourceLocations;
  assert.equal(sources.headerLocation, "Remote (US)");
  assert.deepEqual(sources.labeledLocations, ["Austin, TX"]);
});

function nestedCard(id, header, body) {
  return `<li class="iCIMS_JobCardItem"><div class="header left">${header}</div>` +
    `<a href="/jobs/${id}/test/job"><h3>Technical Writer</h3></a>${body}</li>`;
}

test("iCIMS nested lists retain the following field and each location in source order", () => {
  const header = '<span class="field-label">Job Locations</span> Madrid';
  const duties = "<ul><li>Writing</li></ul>";
  const locations = "<dt>Job Locations</dt><dd>London</dd>";
  const list = "<dt>Job Locations</dt><dd><ul><li>Paris</li><li><span>London</span></li></ul></dd>";
  for (const [body, values] of [
    [`<div class="description">${duties}</div><dl>${locations}</dl>`, ["London"]],
    [`<dl><dt>Duties</dt><dd>${duties}</dd>${locations}</dl>`, ["London"]],
    [`<dl>${list}</dl>`, ["Paris", "London"]],
  ]) {
    for (const first of [header, ""]) {
      const cards = parseICIMSJobs(nestedCard(123, first, body) + nestedCard(456, "<span>Rome</span>", ""));
      assert.deepEqual(cards.map(card => [card.id, card.location]), [["123", values.join(" | ")], ["456", "Rome"]]);
      const job = normalizeICIMSJob(cards[0], context, []);
      const row = detail(job);
      const source = JSON.parse(row.LocationMetadata).sourceLocations;
      assert.deepEqual(source.labeledLocations, values);
      assert.equal(source.headerLocation || "", first ? "Madrid" : "");
      const consumer = toConsumerJob(buildJobExportArtifacts([job], [], [], context.fetchedAt).publicFeedRows[0]);
      assert.deepEqual([row.Location, row.RawLocation, consumer.location], Array(3).fill(values.join(" | ")));
    }
  }
});

test("iCIMS nested lists cannot close an incomplete card or borrow the next location", () => {
  const first = nestedCard(123, "", "<ul><li>Writing</li></ul>").slice(0, -5);
  const second = nestedCard(456, "<span>Rome</span>", "");
  assert.deepEqual(parseICIMSJobs(first + second).map(card => [card.id, card.location]), [["456", "Rome"]]);
});

async function talentBrew(t, listing, jobLocation, quote = '"') {
  const label = (Array.isArray(listing) ? listing : listing ? [listing] : []).map(value =>
    `<span class=${quote}job-location job-default${quote}>${value}</span>`).join("");
  const detail = { "@type": "JobPosting", title: "Technical Writer", jobLocation };
  const route = "/job/remote/technical-writer/27600/123";
  const pages = new Map([
    ["/search-jobs", '<a data-job-id="123" href="' + route + '"><h3>Technical Writer</h3>' + label + '</a>'],
    [route, '<script type="application/ld+json">' + JSON.stringify(detail) + '</script>'],
  ]);
  t.mock.method(outbound, "request", async url => {
    const page = pages.get(new URL(url).pathname);
    assert.ok(page);
    return new Response(page);
  });
  const result = await fetchTalentBrewBoard("example.test", context.boardUrl);
  assert.deepEqual(result.raw.detailErrors, []);
  assert.equal(result.jobs.length, 1);
  return normalizeTalentBrewJob(result.jobs[0], context, []);
}

test("TalentBrew retains the listing and structured detail without changing the displayed location", async t => {
  const jobLocation = { address: { addressLocality: "Austin", addressRegion: "TX" } };
  const job = await talentBrew(t, "Remote (US)", jobLocation);
  const row = detail(job);
  assert.deepEqual([row.Location, row.RawLocation], ["Austin, TX", "Austin, TX"]);
  assert.equal(row.RemoteStatus, "Onsite");
  const sources = JSON.parse(row.LocationMetadata).sourceLocations;
  assert.equal(sources?.listingLocation, "Remote (US)");
  assert.deepEqual(sources.jobLocation, jobLocation);
});

test("the recorded iCIMS ID header is not a location", () => {
  const fixture = join(__dirname, "fixtures", "employment-type", "17-icims-selected-card.html");
  const [card] = parseICIMSJobs(readFileSync(fixture, "utf8"));
  const row = detail(normalizeICIMSJob(card, context, []));
  assert.deepEqual([row.RawJobId, row.Location, row.RawLocation, row.RemoteStatus], ["3236", "US-", "US-", "Remote"]);
  assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations, { location: "US-", labeledLocations: ["US-"] });
});

function icims(header, labels) {
  const fields = labels.map(value => "<dt>Location</dt><dd>" + value + "</dd>").join("");
  const [card] = parseICIMSJobs('<li class="iCIMS_JobCardItem">' + header +
    '<a href="/jobs/123/test/job"><h3>Technical Writer</h3></a>' + fields + '</li>');
  return normalizeICIMSJob(card, context, []);
}

test("iCIMS keeps an unpunctuated location suffix before a separate requisition", () => {
  const label = '<div class="header left"><span class="field-label">Job Locations</span>';
  for (const value of ["Boise ID 83702", "Boise&nbsp;ID 83702", "Boise <span>ID</span> 83702",
    "<span>Boise</span> ID 83702", "<span>Boise ID 83702</span>"]) {
    const row = detail(icims(label + value + ' <span class="field-label">Job ID</span> 12345</div>', []));
    assert.deepEqual([row.RawLocation, row.Location], ["Boise ID 83702", "Boise ID 83702"], value);
    assert.equal(JSON.parse(row.LocationMetadata).sourceLocations.headerLocation, row.RawLocation);
  }
});

test("iCIMS keeps literal ID and the next location under one label", () => {
  for (const prefix of [[], ["Canada"]]) {
    const values = [...prefix, "ID", "Remote (US)"];
    const row = headerRow(["Job Locations", ...values]);
    assert.equal(row.RawLocation, values.join(" | "));
    assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations.headerLocations, values);
    assert.deepEqual(row, headerRow(values.flatMap(value => ["Job Locations", value])));
  }
  assert.equal(headerRow(["Job Locations", "ID", "12345", "Paris"]).Location, "Paris");
});

test("iCIMS retains job location definitions and parenthesized labels in source order", () => {
  for (const label of ["Job Location", "Job Locations", "Job Location(s):", "Location(s)"]) {
    const header = '<div class="header left"><span class="field-label">' + label + '</span> Canada</div>';
    assert.equal(detail(icims(header, [])).RawLocation, "Canada");
    const fields = '<dt>Location</dt><dd>Paris</dd><dt>' + label + '</dt><dd>London</dd>' +
      '<dd>Rome</dd><dt>Job Locations Count</dt><dd>3</dd><dt>Job ID</dt><dd>123</dd>';
    const row = detail(icims(header + fields, []));
    assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations, {
      location: "Paris | London | Rome", headerLocation: "Canada", labeledLocations: ["Paris", "London", "Rome"],
    });
    assert.deepEqual([row.Location, row.RawLocation], ["Paris | London | Rome", "Paris | London | Rome"]);
  }
});

test("iCIMS excludes job numbers inside a formatted location value", () => {
  const label = '<div class="header left"><span>Job Locations</span>';
  for (const value of ["Canada Job ID: 123", "Canada Job&nbsp;ID 2026-123", "<b>Canada</b> Job ID: 123",
    "Canada <span>Job ID: 123</span>", "Canada <b>Job</b> ID: <b>123</b>", "Canada ID: REQ-123"]) {
    const row = detail(icims(label + "<span>Paris</span><span>" + value + "</span><span>Rome</span></div>", []));
    assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations.headerLocations, ["Paris", "Canada", "Rome"], value);
    assert.equal(row.RawLocation, "Paris | Canada | Rome", value);
  }
  assert.equal(detail(icims(label + "<span>Canada | Job ID: 123</span></div>", [])).RawLocation, "Canada |");
});

test("iCIMS separates a five digit job number from inline address text", () => {
  const label = '<div class="header left"><span>Job Locations</span>';
  for (const id of ["<span>ID</span> 12345", "<span>Job</span><span>ID</span> 12345", "<span>ID 12345</span>"]) {
    assert.equal(detail(icims(label + "<span>Canada</span>" + id + "</div>", [])).RawLocation, "Canada", id);
  }
  for (const value of ["Boise <span>ID 83702</span>", "Boise <span>ID</span> <span>83702</span>",
    "Boise ID <span>83702</span>", "<span>Boise</span> <span>ID</span> 83702"]) {
    assert.equal(detail(icims(label + value + "</div>", [])).RawLocation, "Boise ID 83702", value);
  }
});

test("iCIMS stops before Job when the rest of its ID label has separate formatting", () => {
  for (const id of ["Job <span>ID</span> 123", "Job <span>ID:</span> 123", "Job <span>ID: 123</span>"]) {
    const header = '<div class="header left"><span>Job Locations</span><span>Canada ' + id + '</span></div>';
    assert.equal(detail(icims(header, [])).RawLocation, "Canada", id);
  }
});

test("iCIMS separates encoded spaces in a split job label from a literal entity in a place", () => {
  const label = '<div class="header left"><span>Job Locations</span>';
  for (const space of ["&nbsp;", "&#160;", "&#xA0;"]) {
    const header = label + "<span>East &amp;amp; West Job" + space + "<span>ID:</span> 123</span></div>";
    assert.equal(detail(icims(header, [])).RawLocation, "East &amp; West");
  }
});

test("iCIMS preserves spacing inside or between formatted address fragments", () => {
  const label = '<div class="header left"><span>Job Locations</span>';
  for (const value of ["<span>Boise</span> <span>ID 83702</span>", "Boise <span>ID</span><span> 83702</span>",
    "<span>Boise</span> <span>ID</span> <span>83702</span>", "Boise <span>ID 83702-1234</span>"]) {
    const expected = value.includes("-1234") ? "Boise ID 83702-1234" : "Boise ID 83702";
    const row = detail(icims(label + value + "<span>London</span></div>", []));
    assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations.headerLocations, [expected, "London"], value);
  }
});

test("iCIMS excludes embedded requisitions from a fallback header and its metadata", () => {
  for (const value of ["Canada Job ID: 123", "Canada <b>Job ID</b> 123", "Canada ID: REQ-123"]) {
    const header = '<div class="header left"><span>' + value + '</span></div>';
    for (const labels of [[], ["London"]]) {
      const row = detail(icims(header, labels));
      const display = labels[0] || "Canada";
      assert.deepEqual([row.Location, row.RawLocation], [display, display]);
      assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations, {
        location: display, headerLocation: "Canada", ...(labels.length ? { labeledLocations: labels } : {}),
      });
    }
  }
});

test("iCIMS keeps a postal suffix with its city across sibling formatting and commas", () => {
  const label = '<div class="header left"><span>Job Locations</span>';
  for (const name of ["Boise", "Boise,"]) {
    for (const value of ["<span>" + name + "</span> ID <span>83702</span>",
      name + " <span>ID</span> <span>83702</span>",
      "<span>" + name + "</span> <span>ID</span> <span>83702</span>",
      "<span>" + name + " ID</span> <span>83702</span>"]) {
      const row = detail(icims(label + value + "<span>London</span></div>", []));
      const expected = name + " ID 83702";
      assert.equal(row.RawLocation, expected + " | London", value);
      assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations.headerLocations, [expected, "London"]);
    }
  }
});

test("iCIMS keeps postal text and the next value separate inside a location group", () => {
  for (const [place, expected] of [
    ["Boise ID 83702", "Boise ID 83702"], ["Boise, ID 83702", "Boise, ID 83702"],
    ["Boise ID <span>83702</span>", "Boise ID 83702"],
  ]) {
    const group = '<span><span class="field-label">Job Locations</span>' + place + '<span>London</span></span>';
    const row = detail(icims('<div class="header left">' + group + '</div>', []));
    assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations.headerLocations,
      [expected, "London"]);
  }
});

test("iCIMS keeps direct location text between header labels with or without a detail", () => {
  const header = '<div class="header left"><span class="field-label">Job Locations</span> Canada ' +
    '<span class="field-label">Job ID</span> 2026-123</div>';
  for (const labels of [[], ["London"]]) {
    const row = detail(icims(header, labels));
    const display = labels[0] || "Canada";
    assert.deepEqual([row.Location, row.RawLocation], [display, display]);
    assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations, {
      location: display, headerLocation: "Canada", ...(labels.length ? { labeledLocations: labels } : {}),
    });
  }
});

test("iCIMS keeps the direct suffix of a formatted place up to the next marked field", () => {
  const header = '<div class="header left"><span>Job Locations</span><span>Remote (US)</span> / Canada ' +
    '<span class="field-label">Category</span> Engineering</div>';
  const row = detail(icims(header, []));
  assert.equal(row.RawLocation, "Remote (US) / Canada");
  assert.equal(JSON.parse(row.LocationMetadata).sourceLocations.headerLocation, row.RawLocation);
});

test("iCIMS keeps adjacent definitions until another field or element intervenes", () => {
  const fields = "<dt>Location</dt><dd>London</dd>\n<dd>Canada</dd><dt>Job ID</dt><dd>123</dd>" +
    "<dt>Location</dt><dd>Paris</dd><div></div><dd>Wrong field</dd>";
  const row = detail(icims(fields, []));
  assert.equal(row.RawLocation, "London | Canada | Paris");
  assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations.labeledLocations, ["London", "Canada", "Paris"]);
});

test("iCIMS accepts a plural Locations label and retains the header separately", () => {
  const fields = '<div class="header left"><span>Job Locations</span> Remote (US)</div>' +
    '<dt>Locations</dt><dd>Canada</dd><dt>LocationsCount</dt><dd>1</dd>';
  const row = detail(icims(fields, []));
  assert.deepEqual([row.Location, row.RawLocation], ["Canada", "Canada"]);
  assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations, {
    location: "Canada", headerLocation: "Remote (US)", labeledLocations: ["Canada"],
  });
});

test("iCIMS separates direct and formatted places from a requisition between them", () => {
  const label = '<span class="field-label">Job Locations</span>';
  const id = '<span class="field-label">Job ID</span>';
  for (const body of [
    ' Canada ' + id + ' 2026-123 <span>Paris</span>',
    '<span>Canada</span>' + id + '<span>2026-123</span> Paris',
    '<span>Canada</span> Job ID: 2026-123 <span>Paris</span>',
  ]) {
    const row = detail(icims('<div class="header left">' + label + body + '</div>', []));
    assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations.headerLocations, ["Canada", "Paris"]);
  }
});

test("iCIMS preserves each sibling value beside a direct suffix and a bare ID", () => {
  const header = '<div class="header left"><span>Job Locations</span><span>Paris</span> ' +
    '<span>Remote (US)</span> / Canada <span>ID</span> 2026-123</div>';
  const row = detail(icims(header, []));
  assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations.headerLocations, ["Paris", "Remote (US) / Canada"]);
});

test("iCIMS keeps a split requisition and its colon out of the location", () => {
  const header = '<div class="header left"><span>Job Locations</span><span>Canada</span>';
  for (const id of [
    '<span class="field-label">Job ID</span> 2026-<b>123</b>',
    '<span>Job ID</span>: <span>2026-123</span>',
    ' Job ID: <span>2026-123</span>',
    '<span>Job ID</span> 2026-<span>123</span>',
    '<span>Job ID</span><span>2026-</span>123',
  ]) {
    assert.equal(detail(icims(header + id + '</div>', [])).RawLocation, "Canada", id);
  }
});

test("iCIMS excludes location counts and accepts spacing between location values", () => {
  const fields = "<dt>Locations:</dt><dd>London</dd>&nbsp;<dd>Canada</dd><dt>Locations Count</dt><dd>3</dd>";
  assert.equal(detail(icims(fields, [])).RawLocation, "London | Canada");
});

test("iCIMS keeps the next sibling after a direct suffix as a separate place", () => {
  const header = '<div class="header left"><span>Job Locations</span><span>Paris</span> / London <span>Montréal</span></div>';
  const row = detail(icims(header, []));
  assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations.headerLocations, ["Paris / London", "Montréal"]);
});

test("iCIMS separates ID text in a location without splitting a state abbreviation", () => {
  const label = '<div class="header left"><span>Job Locations</span>';
  for (const body of [
    ' Canada\nJob ID: 2026-123',
    '<span>Canada</span> Job ID: 2026-<b>123</b>',
    '<span>Canada</span><span class="field-label">Job ID</span><span>2026-</span><span>123</span>',
  ]) {
    assert.equal(detail(icims(label + body + '</div>', [])).RawLocation, "Canada", body);
  }
  assert.equal(detail(icims(label + '<span>Boise,</span> ID</div>', [])).RawLocation, "Boise, ID");
});

test("iCIMS retains the Location(s) detail label beside an independent header", () => {
  const fields = '<div class="header left"><span>Job Locations</span> Canada</div>' +
    '<dt>Location(s)</dt><dd>London</dd>';
  const row = detail(icims(fields, []));
  assert.equal(row.RawLocation, "London");
  assert.equal(JSON.parse(row.LocationMetadata).sourceLocations.headerLocation, "Canada");
});

test("iCIMS distinguishes a city followed by ID and a postal code from a requisition", () => {
  for (const place of ["Boise, ID 83702", "Boise,&nbsp;ID 83702", "<span>Boise,</span> ID 83702", "Boise, <span>ID</span> 83702"]) {
    const header = '<div class="header left"><span class="field-label">Job Locations</span> ' + place +
      ' <span class="field-label">Job ID</span> 2026-123</div>';
    const row = detail(icims(header, []));
    assert.equal(row.RawLocation, "Boise, ID 83702", place);
    assert.equal(JSON.parse(row.LocationMetadata).sourceLocations.headerLocation, row.RawLocation);
  }
});

test("iCIMS separates an encoded job ID without decoding location text twice", () => {
  for (const space of ["&nbsp;", "&#160;", "&#xA0;"]) {
    const header = '<div class="header left"><span>Job Locations</span> East &amp;amp; West Job' +
      space + 'ID' + space + '2026-123</div>';
    assert.equal(detail(icims(header, [])).RawLocation, "East &amp; West");
  }
});

test("iCIMS keeps the complete text of a nested place and the following sibling locations", () => {
  const header = '<div class="header left"><span>Job Locations</span>' +
    '<span>Remote <span>(US)</span> / Canada</span><span>Paris</span></div>';
  const row = detail(icims(header, []));
  const display = "Remote (US) / Canada | Paris";
  assert.deepEqual([row.Location, row.RawLocation], [display, display]);
  assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations, {
    location: display, headerLocation: display, headerLocations: ["Remote (US) / Canada", "Paris"],
  });
});

test("iCIMS keeps quoted attributes out of header text and field names", () => {
  const header = '<div title="open > closed" class="left header"><span>Job Locations</span>' +
    '<span title="Jobs > Canada">Canada</span><span title=" class=field-label > x">London</span></div>';
  const row = detail(icims(header, ["Austin, TX"]));
  assert.deepEqual([row.Location, row.RawLocation], ["Austin, TX", "Austin, TX"]);
  assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations, {
    location: "Austin, TX", headerLocation: "Canada | London", headerLocations: ["Canada", "London"],
    labeledLocations: ["Austin, TX"],
  });
});

test("iCIMS keeps field boundaries when one span wraps a label and its values", () => {
  const header = '<div class="header left"><span><span class="field-label">Job Locations</span>' +
    '<span>US-Remote</span><span>Canada</span></span>' +
    '<span><span class="field-label">Job ID</span><span>2026-123</span></span></div>';
  const row = detail(icims(header, []));
  assert.deepEqual([row.Location, row.RawLocation], ["US-Remote | Canada", "US-Remote | Canada"]);
  assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations.headerLocations, ["US-Remote", "Canada"]);
});

test("iCIMS preserves a split word, nested field labels and inline IDs in their own fields", () => {
  const header = '<div class="header left"><span>Job <span>Locations</span></span>' +
    '<span>Cana<span>da</span></span><span>Job <span>ID</span>: 2026-123</span>' +
    '<span>Remote <b title="A > B">(US)</b><br>East &amp; West</span></div>';
  const row = detail(icims(header, []));
  assert.equal(row.Location, "Canada | Remote (US) East & West");
  assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations.headerLocations,
    ["Canada", "Remote (US) East & West"]);
});

test("iCIMS keeps the full detail location when a nested tag contains quoted markup", () => {
  const labels = ['<span title="Office > City">Aus<span>tin</span></span>, TX', "London"];
  const header = '<div class="header left"><span>Job Locations</span><span>Remote (US)</span></div>';
  const row = detail(icims(header, labels));
  assert.deepEqual([row.Location, row.RawLocation], ["Austin, TX | London", "Austin, TX | London"]);
  assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations, {
    location: row.Location, headerLocation: "Remote (US)", labeledLocations: ["Austin, TX", "London"],
  });
});

test("iCIMS pairs a location label only with its own value across quoted tag delimiters", () => {
  const fields = "<dt title='A > B'>Location</dt><dd title='x > y'>Paris &amp; Lyon</dd>" +
    "<dt>Location</dt><div></div><dd>Wrong field</dd><dt>Job ID</dt><dd>12345</dd>";
  const row = detail(icims(fields, []));
  assert.equal(row.Location, "Paris & Lyon");
  assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations.labeledLocations, ["Paris & Lyon"]);
});

test("iCIMS keeps a marked ID label out of a location even when its text is nested", () => {
  const header = '<div class="header left"><span>Location</span><span>Canada</span>' +
    '<span class="field-label"><span>ID</span></span></div>';
  assert.equal(detail(icims(header, [])).RawLocation, "Canada");
});

test("iCIMS keeps text after a nested location label and drops the adjacent requisition", () => {
  const header = '<div class="header left"><span><span class="field-label">Job Locations</span> Canada</span>' +
    '<span><span class="field-label">ID</span> 2026-123</span></div>';
  assert.equal(detail(icims(header, [])).RawLocation, "Canada");
});

test("iCIMS separates each marked field in a shared wrapper with text values", () => {
  const location = '<span class="field-label">Job Locations</span> Canada ';
  const id = '<span class="field-label">Job ID</span> 2026-123 ';
  const category = '<span class="field-label">Category</span> Engineering';
  for (const body of [location + id, id + location, location + category, location + id + category]) {
    const row = detail(icims('<div class="header left"><span>' + body + '</span></div>', []));
    assert.deepEqual([row.Location, row.RawLocation], ["Canada", "Canada"]);
  }
});

test("iCIMS ends a location at a nested marked category", () => {
  const header = '<div class="header left"><span>Job Locations</span><span>Canada</span>' +
    '<span><span class="field-label">Category</span> Engineering</span></div>';
  assert.equal(detail(icims(header, [])).Location, "Canada");
});

test("iCIMS treats encoded spaces between wrapped fields as whitespace", () => {
  const header = '<div class="header left"><span>&nbsp;<span class="field-label">Job Locations</span>' +
    '&#160;<span>Canada</span>&nbsp;<span>US-Remote</span></span></div>';
  const row = detail(icims(header, []));
  assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations.headerLocations, ["Canada", "US-Remote"]);
  assert.equal(row.Location, "Canada | US-Remote");
});

test("iCIMS separates adjacent detail blocks and joins inline word fragments", () => {
  const row = detail(icims("", ["<div>Remote (US)</div><div>Cana<span>da</span></div>"]));
  assert.deepEqual([row.Location, row.RawLocation], ["Remote (US) Canada", "Remote (US) Canada"]);
  assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations.labeledLocations, ["Remote (US) Canada"]);
});

test("iCIMS joins inline fragments of one place within its value span", () => {
  const header = '<div class="header left"><span>Job Locations</span>' +
    '<span><span>Cana</span><span>da</span></span><span>London</span></div>';
  const row = detail(icims(header, []));
  assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations.headerLocations, ["Canada", "London"]);
  assert.equal(row.RawLocation, "Canada | London");
});

test("iCIMS keeps complete inline and split ID fields apart from wrapped text values", () => {
  const location = '<span class="field-label">Job Locations</span> Canada ';
  const inline = '<span>Job ID: 2026-123</span>';
  const split = '<span>Job ID</span><span>2026-123</span>';
  for (const id of [inline, split, '<span>ID: 2026-123</span>', '<span>ID</span><span>2026-123</span>',
    '<span>ID</span>&nbsp;<span>REQ-123</span>', '<span>Job</span> <span>ID: 2026-123</span>']) {
    for (const body of [location + id, id + location, location + id + location]) {
      const row = detail(icims('<div class="header left"><span>' + body + '</span></div>', []));
      const display = body === location + id + location ? "Canada | Canada" : "Canada";
      assert.deepEqual([row.Location, row.RawLocation], [display, display]);
      assert.equal(JSON.parse(row.LocationMetadata).sourceLocations.headerLocation, display);
    }
  }
});

test("iCIMS recognizes a split label without treating the word Job as a fallback place", () => {
  for (const word of ["Job", "<span>Job</span>"]) {
    const header = '<div class="header left"><span>' + word + ' <span>Locations</span></span>' +
      '<span>' + word + ' <span>ID: 2026-123</span></span></div>';
    assert.equal(detail(icims(header, [])).RawLocation, "");
  }
});

test("iCIMS retains every labeled value in order, even when the header agrees with one", () => {
  const header = '<div class="header left"><span>Job Locations</span><span>US-Remote</span></div>';
  const job = icims(header, ["US-Remote", "Canada"]);
  assert.equal(detail(job).Location, "US-Remote | Canada");
  assert.deepEqual(job.LocationMetadata.sourceLocations, {
    location: "US-Remote | Canada", headerLocation: "US-Remote", labeledLocations: ["US-Remote", "Canada"],
  });
  const fallback = icims(header, []);
  assert.equal(detail(fallback).Location, "US-Remote");
  assert.deepEqual(fallback.LocationMetadata.sourceLocations, { location: "US-Remote", headerLocation: "US-Remote" });
});

test("a missing iCIMS location cannot turn a requisition into a place", () => {
  for (const header of ["", '<div class="header left"><span>ID</span><span>2026-123</span></div>',
    '<div class="header left"><span>ID</span><span>2026-123</span><span></span></div>']) {
    const row = detail(icims(header, []));
    assert.deepEqual([row.Location, row.RawLocation], ["", ""]);
    assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations, { location: "" });
  }
});

test("TalentBrew uses the listing only when the detail has no location", async t => {
  const job = await talentBrew(t, "Remote (US)", undefined);
  const row = detail(job);
  assert.deepEqual([row.Location, row.RawLocation, row.RemoteStatus], ["Remote (US)", "Remote (US)", "Remote"]);
  assert.deepEqual(job.LocationMetadata.sourceLocations, { location: "Remote (US)", listingLocation: "Remote (US)" });
});

test("TalentBrew keeps multiple addresses without inventing a listing label", async t => {
  const jobLocation = [
    { address: { addressLocality: "Boston", addressRegion: "MA", addressCountry: "US" } },
    { address: { addressLocality: "Toronto", addressRegion: "ON", addressCountry: "CA" } },
  ];
  const job = await talentBrew(t, "", jobLocation);
  const location = "Boston, MA, US | Toronto, ON, CA";
  assert.equal(detail(job).Location, location);
  assert.deepEqual(job.LocationMetadata.sourceLocations, { location, jobLocation });
});

test("TalentBrew leaves both missing location sources absent", async t => {
  const job = await talentBrew(t, "", undefined);
  const row = detail(job);
  assert.deepEqual([row.Location, row.RawLocation], ["", ""]);
  assert.deepEqual(job.LocationMetadata.sourceLocations, { location: "" });
});

test("an empty iCIMS header does not supply a location from its field label", () => {
  const job = icims('<div class="header left"><span class="sr-only">Job Locations</span><span></span></div>', []);
  assert.equal(detail(job).Location, "");
  assert.deepEqual(job.LocationMetadata.sourceLocations, { location: "" });
});

test("iCIMS retains ID as a location value after an explicit location label", () => {
  const header = '<div class="header left"><span>Job Locations</span><span>ID</span></div>';
  const row = detail(icims(header, []));
  assert.deepEqual([row.Location, row.RawLocation], ["ID", "ID"]);
  assert.equal(JSON.parse(row.LocationMetadata).sourceLocations.headerLocation, "ID");
});

test("iCIMS excludes requisition fields and keeps separate location fields", () => {
  for (const label of ["ID:", "Job ID", "Job ID :"]) {
    const header = '<div class="header left"><span>' + label + '</span><span>2026-123</span></div>';
    const row = detail(icims(header, []));
    assert.deepEqual([row.Location, row.RawLocation], ["", ""]);
    assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations, { location: "" });
    const labeled = detail(icims(header, ["Austin, TX"]));
    assert.deepEqual(JSON.parse(labeled.LocationMetadata).sourceLocations,
      { location: "Austin, TX", labeledLocations: ["Austin, TX"] });
  }
});

test("iCIMS honors the field that owns the value in a mixed header", () => {
  for (const values of [
    ["ID", "2026-123", "Job Locations", "US-Remote"],
    ["Job Locations", "US-Remote", "Job ID", "2026-123"],
  ]) {
    const header = '<div class="header left">' + values.map(v => "<span>" + v + "</span>").join("") + "</div>";
    const row = detail(icims(header, []));
    assert.deepEqual([row.Location, row.RawLocation], ["US-Remote", "US-Remote"]);
  }
});

test("iCIMS keeps the labeled location with single quotes and class tokens in either order", () => {
  for (const classes of ["header left", "left col-xs-6 header"]) {
    const header = "<div class='" + classes + "'><span>Job Locations</span><span>US-Remote</span></div>";
    const row = detail(icims(header, ["Austin, TX"]));
    assert.equal(row.Location, "Austin, TX");
    assert.equal(JSON.parse(row.LocationMetadata).sourceLocations.headerLocation, "US-Remote");
  }
});

test("TalentBrew retains single-quoted listing evidence beside a different structured address", async t => {
  const jobLocation = { address: { addressLocality: "Austin", addressRegion: "TX" } };
  const row = detail(await talentBrew(t, "Remote (US)", jobLocation, "'"));
  assert.deepEqual([row.Location, row.RawLocation, row.RemoteStatus], ["Austin, TX", "Austin, TX", "Onsite"]);
  assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations,
    { location: "Austin, TX", listingLocation: "Remote (US)", jobLocation });
});

test("TalentBrew rejects conflicting listing locations for one URL with either quote style", () => {
  for (const quote of ["'", '"']) {
    const html = ["US", "Canada"].map(place =>
      '<a href="/job/remote/technical-writer/27600/123"><h3>Technical Writer</h3>' +
      `<span class=${quote}job-location${quote}>${place}</span></a>`).join("");
    assert.throws(() => getListingJobs(html, context.boardUrl), { code: "TALENTBREW_LISTING_IDENTITY" });
  }
});

test("TalentBrew retains a job-location span inside another span", () => {
  const html = '<a href="/job/remote/technical-writer/27600/123"><h3>Technical Writer</h3>' +
    '<span class="details"><span class="job-location">Canada</span></span></a>';
  assert.equal(getListingJobs(html, context.boardUrl)[0].location, "Canada");
});

test("iCIMS keeps inline requisition labels out of the display and source locations", () => {
  for (const spans of ["<span>Job ID: 2026-123</span>", "<span>ID: 2026-123</span>",
    "<span>Job Locations</span><span></span><span>ID</span><span>2026-123</span>"]) {
    const row = detail(icims('<div class="header left">' + spans + '</div>', []));
    assert.equal(row.Location, "");
    assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations, { location: "" });
  }
});

test("iCIMS retains a separate trailing place after a requisition pair", () => {
  const header = '<div class="header left"><span>ID</span><span>2026-123</span><span>US-Remote</span></div>';
  assert.equal(detail(icims(header, [])).Location, "US-Remote");
});

function headerRow(spans, labels = []) {
  const header = '<div class="header left">' + spans.map(value => "<span>" + value + "</span>").join("") + "</div>";
  return detail(icims(header, labels));
}

test("iCIMS keeps a separate location next to an inline requisition in either order", () => {
  for (const id of ["Job ID: 2026-123", "ID : 2026-123"]) {
    for (const spans of [[id, "US-Remote"], ["US-Remote", id]]) {
      const row = headerRow(spans);
      assert.deepEqual([row.Location, row.RawLocation], ["US-Remote", "US-Remote"]);
      assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations,
        { location: "US-Remote", headerLocation: "US-Remote" });
    }
  }
});

test("iCIMS excludes both parts of a requisition before or after a location", () => {
  for (const label of ["ID", "Job ID", "ID:", "Job ID :"]) {
    const pair = [label, "2026-123"];
    for (const spans of [["US-Remote", ...pair], [...pair, "US-Remote"], [...pair, "US-Remote", ...pair]]) {
      const row = headerRow(spans);
      assert.deepEqual([row.Location, row.RawLocation], ["US-Remote", "US-Remote"]);
      assert.equal(JSON.parse(row.LocationMetadata).sourceLocations.headerLocation, "US-Remote");
    }
  }
});

test("iCIMS preserves repeated header locations in order across ID fields and separate detail labels", () => {
  const spans = ["Job Locations", "US-Remote", "Job ID", "2026-123", "Location:", "Canada"];
  for (const labels of [[], ["Austin, TX"]]) {
    const row = headerRow(spans, labels);
    const display = labels.length ? "Austin, TX" : "US-Remote | Canada";
    assert.deepEqual([row.Location, row.RawLocation], [display, display]);
    assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations, {
      location: display, headerLocation: "US-Remote | Canada", headerLocations: ["US-Remote", "Canada"],
      ...(labels.length ? { labeledLocations: labels } : {}),
    });
  }
});

test("iCIMS keeps a literal ID under a location label when another field follows", () => {
  for (const fields of [["Job ID", "2026-123"], ["ID: 2026-123"], ["Job Locations", "Canada"]]) {
    const row = headerRow(["Job Locations", "ID", ...fields]);
    assert.equal(row.Location, fields[0] === "Job Locations" ? "ID | Canada" : "ID");
  }
});

test("iCIMS respects empty header values between a field label and another field", () => {
  assert.equal(headerRow(["Job ID", "", "US-Remote"]).Location, "US-Remote");
  assert.equal(headerRow(["Job Locations", "", "ID"]).Location, "");
  assert.equal(headerRow(["Job Locations", "", "ID", "2026-123"]).Location, "");
});

test("iCIMS does not expose a numeric requisition after a blank span", () => {
  for (const id of ["2026-123", "12345"]) {
    assert.equal(headerRow(["Job ID", "", id]).Location, "");
    assert.equal(headerRow(["US-Remote", "Job ID", "", id]).Location, "US-Remote");
  }
});

test("iCIMS retains multiple values under one location label in source order", () => {
  const places = ["US-Remote", "Canada"];
  const row = headerRow(["Job Locations", ...places]);
  assert.deepEqual([row.Location, row.RawLocation], ["US-Remote | Canada", "US-Remote | Canada"]);
  assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations, {
    location: row.Location, headerLocation: row.Location, headerLocations: places,
  });
  const repeated = headerRow(["Job Locations", "US-Remote", "Job Locations", "Canada"]);
  assert.deepEqual(row, repeated);
});

test("iCIMS preserves duplicate header values and their boundaries beside a detail location", () => {
  const places = ["Paris / London", "Remote (US) | Canada", "Paris / London"];
  const row = headerRow(["Job ID: 2026-123", "Locations:", places[0], "", ...places.slice(1),
    "Job ID", "REQ-456"], ["Austin, TX"]);
  assert.deepEqual([row.Location, row.RawLocation, row.RemoteStatus], ["Austin, TX", "Austin, TX", "Onsite"]);
  assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations, {
    location: "Austin, TX", headerLocation: places.join(" | "), headerLocations: places, labeledLocations: ["Austin, TX"],
  });
});

test("iCIMS ends a location group at another marked header field", () => {
  const header = '<div class="header left"><span class="sr-only field-label">Job Locations</span>' +
    "<span>US-Remote</span><span>Canada</span><span class='field-label sr-only'>Category</span>" +
    "<span>Engineering</span><span>Location:</span><span>EMEA</span></div>";
  const row = detail(icims(header, []));
  assert.equal(row.Location, "US-Remote | Canada | EMEA");
  assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations.headerLocations, ["US-Remote", "Canada", "EMEA"]);
});

test("iCIMS does not collect an ID and its numeric value across an empty span", () => {
  for (const values of [[], ["US-Remote", "Canada"]]) {
    const row = headerRow(["Job Locations", ...values, "ID", "", "2026-123"]);
    assert.equal(row.Location, values.join(" | "));
  }
});

test("iCIMS skips a requisition between two places without losing either place", () => {
  for (const field of [["Job ID: REQ-123"], ["ID", "2026-123"], ["Job ID", "", "12345"], ["Job ID", "", "REQ-123"]]) {
    const row = headerRow(["Job Locations", "Canada", ...field, "US-Remote"]);
    assert.equal(row.Location, "Canada | US-Remote");
    const metadata = JSON.parse(row.LocationMetadata);
    assert.deepEqual(metadata.sourceLocations.headerLocations, ["Canada", "US-Remote"]);
    assert.deepEqual(metadata.countryCodes, ["CA", "US"]);
  }
});

test("iCIMS stops at an unquoted field label after a place", () => {
  const header = '<div class="header left"><span>Job Locations</span><span>Canada</span>' +
    '<span class=field-label>Category</span><span>Engineering</span></div>';
  assert.equal(detail(icims(header, [])).Location, "Canada");
});

test("iCIMS preserves a final literal ID in a group but excludes a marked ID label", () => {
  for (const tail of [[], ["Job ID: 2026-123"], ["Location", "EMEA"]]) {
    const shared = headerRow(["Job Locations", "Canada", "ID", ...tail]);
    const repeated = headerRow(["Job Locations", "Canada", "Job Locations", "ID", ...tail]);
    assert.deepEqual(shared, repeated);
    assert.equal(shared.Location, tail.length === 2 ? "Canada | ID | EMEA" : "Canada | ID");
  }
  const marked = '<div class="header left"><span>Location</span><span>Canada</span>' +
    '<span class="sr-only field-label">ID</span></div>';
  assert.equal(detail(icims(marked, [])).Location, "Canada");
});

test("iCIMS keeps a trailing place after an empty Job ID in a location group", () => {
  assert.equal(headerRow(["Job Locations", "Canada", "Job ID", "", "US-Remote"]).Location, "Canada | US-Remote");
});

test("iCIMS excludes an inline job ID without a colon after a place", () => {
  for (const id of ["Job ID 2026-123", "Job ID REQ-456", "ID 12345", "ID REQ-456"]) {
    const row = headerRow(["Job Locations", "US-Remote", id, "Canada"]);
    assert.equal(row.Location, "US-Remote | Canada");
  }
});

test("TalentBrew preserves the visible listing and explicit ID around quoted greater-than signs", () => {
  const href = 'href="/job/remote/technical-writer/27600/123?x=1&amp;y=2"';
  const id = "data-job-id='REQ-009'";
  for (const attrs of [`title="Jobs > Writer" ${href} ${id}`, `${href} title='Jobs > Writer' ${id}`]) {
    const html = `<a ${attrs}><h3>Technical Writer</h3></a>`;
    assert.deepEqual(getListingJobs(html, context.boardUrl), [{
      id: "REQ-009", title: "Technical Writer", location: "",
      url: "https://example.test/job/remote/technical-writer/27600/123?x=1&y=2",
    }]);
  }
});

test("TalentBrew excludes inactive links and leaves a real identity conflict visible", () => {
  const link = id => `<a href="/job/remote/technical-writer/27600/123" data-job-id="${id}"><h3>Writer</h3></a>`;
  const good = link("REQ-009"), stale = link("REQ-012");
  const inactive = [
    `<!--${stale}-->`, `<template><template></template>${stale}</template>`,
    `<script>const sample = '${stale}'</script>`, `<style>/* ${stale} */</style>`,
    `<noscript>${stale}</noscript>`, `<textarea>${stale}</textarea>`, `<title>${stale}</title>`,
    `<div title='${stale}'></div>`,
  ];
  for (const sample of inactive) {
    assert.deepEqual(getListingJobs(sample, context.boardUrl), []);
    assert.deepEqual(getListingJobs(good + sample, context.boardUrl).map(job => job.id), ["REQ-009"]);
  }
  assert.throws(() => getListingJobs(good + stale, context.boardUrl), { code: "TALENTBREW_LISTING_IDENTITY" });
});

test("TalentBrew reads complete titles and location spans from active content only", () => {
  const html = `<a href="/job/remote/technical-writer/27600/123">
    <template><h3>Old role</h3><span class="job-location">Old location</span></template>
    <h3 title="A > B">Technical <em>Writer</em> &amp; Editor</h3>
    <!-- <span class="job-location">Hidden</span> -->
    <span title='x > y' class=job-location>Remote <span>(US)</span> / Canada</span>
    </a>`;
  const [job] = getListingJobs(html, context.boardUrl);
  assert.equal(job.title, "Technical Writer & Editor");
  assert.equal(job.location, "Remote (US) / Canada");
});

test("TalentBrew retains all listing locations in order through detailed and simple exports", async t => {
  const row = detail(await talentBrew(t, ["Remote (US)", "", "Canada", "Canada"]));
  assert.deepEqual([row.Location, row.RawLocation], ["Remote (US) | Canada | Canada", "Remote (US) | Canada | Canada"]);
  assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations, {
    location: row.Location, listingLocation: row.Location, listingLocations: ["Remote (US)", "Canada", "Canada"],
  });
});

test("TalentBrew checks location boundaries before it requests details across pages", async t => {
  const route = "/job/remote/technical-writer/27600/";
  const link = (id, places) => `<a href="${route}${id}" title="Jobs > Writer" data-job-id="REQ-${id}">
    <h3>Writer</h3>${places.map(place => `<span class='job-location'>${place}</span>`).join("")}</a>`;
  const first = ["US", "Canada"];
  const pages = [
    '<section data-total-pages="2">' + ["123", "124", "125"].map(id => link(id, first)).join("") + "</section>",
    link("123", ["US", "UK"]) + link("124", ["US | Canada"]) + link("125", first),
  ];
  const calls = [];
  t.mock.method(outbound, "request", async value => {
    const url = new URL(value);
    calls.push(url.pathname + url.search);
    if (url.pathname === "/search-jobs") return new Response(pages[Number(url.searchParams.get("p") || 1) - 1]);
    return new Response('<script type="application/ld+json">{"@type":"JobPosting","title":"Writer"}</script>');
  });
  const result = await fetchTalentBrewBoard("example.test", context.boardUrl);
  assert.deepEqual(calls, ["/search-jobs", "/search-jobs?p=2", route + "125"]);
  assert.deepEqual(result.jobs.map(job => job.id), ["REQ-125"]);
  assert.deepEqual(result.jobs[0].listingLocations, first);
  assert.equal(result.raw.listingErrors.length, 2);
  assert.equal(result.raw.partial, true);
});

test("TalentBrew keeps original span boundaries when the detail sets the displayed location", async t => {
  const address = { address: { addressLocality: "Austin", addressRegion: "TX" } };
  const places = ["Paris | London", "Canada"];
  const row = detail(await talentBrew(t, places, address, "'"));
  assert.deepEqual([row.Location, row.RawLocation, row.RemoteStatus], ["Austin, TX", "Austin, TX", "Onsite"]);
  assert.deepEqual(JSON.parse(row.LocationMetadata).sourceLocations, {
    location: "Austin, TX", listingLocation: "Paris | London | Canada", listingLocations: places, jobLocation: address,
  });
});

test("TalentBrew ignores ID-like text inside another attribute value", () => {
  const html = `<a href="/job/remote/technical-writer/27600/123"
    data-note.text=' data-job-id="wrong" >' DATA-JOB-ID=REQ-009><h3>Writer</h3></a>`;
  assert.equal(getListingJobs(html, context.boardUrl)[0].id, "REQ-009");
});

test("TalentBrew reads jobs after self-closing SVG elements on both pages", async t => {
  const icon = '<svg aria-hidden="true"><title/><style/><path d="M1 1L2 2"/></svg>';
  const link = place => `<a href="/job/remote/technical-writer/27600/123" data-job-id="REQ-009">
    <h3>Writer</h3><span class="job-location">${place}</span></a>`;
  assert.deepEqual(getListingJobs(icon + link("US"), context.boardUrl).map(job => job.id), ["REQ-009"]);
  const calls = [];
  t.mock.method(outbound, "request", async value => {
    const url = new URL(value);
    calls.push(url.pathname + url.search);
    return new Response(url.search ? icon + link("Canada") :
      '<section data-total-pages="2" data-total-job-results="1">' + link("US") + '</section>');
  });
  const result = await fetchTalentBrewBoard("example.test", context.boardUrl);
  assert.deepEqual(calls, ["/search-jobs", "/search-jobs?p=2"]);
  assert.equal(result.raw.listingErrors.length, 1);
  assert.equal(result.raw.partial, true);
});

test("TalentBrew keeps adjacent inline text and separates line breaks before classification", async t => {
  const row = detail(await talentBrew(t, "<span>Re</span>mote (US)"));
  assert.deepEqual([row.Location, row.RawLocation, row.RemoteStatus, row.USRemoteEligible],
    ["Remote (US)", "Remote (US)", "Remote", "true"]);
  assert.equal(JSON.parse(row.LocationMetadata).sourceLocations.listingLocation, "Remote (US)");
  const html = '<a href="/job/remote/technical-writer/27600/123"><h3>Tech<em>nical</em><br>Writer</h3>' +
    '<span class="job-location"><span>Boston</span>, MA</span></a>';
  const [job] = getListingJobs(html, context.boardUrl);
  assert.deepEqual([job.title, job.location], ["Technical Writer", "Boston, MA"]);
});
