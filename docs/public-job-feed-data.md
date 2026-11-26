# Understand Public Job Feed data

Use this guide to understand what a job record represents, where its values
come from, and which generated files are intended for a given use.

The feed is a collection of public employer job postings. It is not an
application system, a record of applicant outcomes, or a guarantee that a role
is still open when you view it.

## Start with the current feed

The canonical current-feed files are:

```text
data/jobs/public/public-job-feed-latest.json
data/jobs/public/public-job-feed-latest.csv
```

The JSON feed is used by compatible downstream consumers. The CSV feed is the
source for the Google Sheets upload package. Both represent the same current
job-record set.

Each public release also includes a generated data dictionary:

```text
data/jobs/public/public-job-feed-data-dictionary.md
data/jobs/public/public-job-feed-data-dictionary.csv
```

Use that artifact for the complete, release-specific list of columns and field
definitions. It is generated with the release, so it is the better reference
when a column is added, renamed, or removed.

## How one record is assembled

```text
public employer board
  -> ATS-specific response
  -> normalized job record
  -> title, salary, and work-arrangement analysis
  -> duplicate and export-quality review
  -> current feed and optional slices
```

The public board and the date it was fetched remain part of the record. This
provenance matters: an enrichment value can help a reader filter jobs, but it
does not replace the employer's posting as the source of truth.

## Field groups

### Provenance and identity

These fields explain where a record came from and help the pipeline identify
it across refreshes:

- `Source`, `ATS`, `Company`, and `CompanyKey`
- `CatalogSlug`, `BoardURL`, `FetchURL`, and `FetchedAt`
- `RawJobId`, `RawJobURL`, `RawLocation`, and `RawDepartment`
- `DuplicateGroupKey`

Keep these fields when exporting or troubleshooting a record. They make it
possible to trace a listing back to the public board and diagnose a changed
connection without guessing.

`Company` is the display name. The feed can replace a board slug with a
reviewed board name. It can also use Greenhouse `company_name` or an existing
`hiringOrganization.name` when the name matches the board. The `ATS` and
`CatalogSlug` select reviewed names for older records. `CompanyKey` and
`CatalogSlug` identify the company and board.

### Employer-supplied job content

The shared record carries the job fields most often supplied by an employer's
ATS:

- `Title`
- `Location`
- `Description`
- `URL`
- `DatePosted`
- `Department`
- `Salary`

Availability varies by provider and posting. An empty value means the pipeline
did not obtain a usable value; it does not prove the employer did not publish
one somewhere else on the job page.

### Derived review signals

The pipeline adds review aids after normalization. Common groups include:

- Salary detection: `SalaryDetected`, minimum/maximum, currency, period, and
  the review reason.
- Work arrangement: remote status, confidence, country signal, US-remote
  eligibility, location risk, and review reason.
- Title matching: the watchlist match, score, candidate title, and token
  evidence.
- Title review: review bucket, priority, domain, seniority, leadership, and
  individual-contributor signals.

These values are not claims made by the employer. Use them for filtering and
review, then confirm important details on the public application page.

### Work arrangement and location

`src/lib/jobs-normalize.js` maps source fields into the feed record. Ashby
supplies `location`, `secondaryLocations`, `workplaceType`, `isRemote`, and
address countries. Lever supplies `categories.location`,
`categories.allLocations`, `country`, and `workplaceType`. Greenhouse
supplies `location.name` or `location` and the posting text. Workday supplies
`locationsText`, `locations`, or `location`. BambooHR supplies `location`,
`atsLocation`, `locationName`, or `locationLabel`. The iCIMS scraper reads the
labeled Location and Telecommute fields when present. TalentBrew and approved
direct-employer pages supply the location address from `JobPosting` data.

`src/lib/work-arrangement.js` splits location clauses on semicolons, pipes,
and slashes. It extracts arrangement labels first and resolves the remaining
text against local reference maps. It keeps the display string and makes
`LocationMetadata` available in the detailed feed. Each clause retains its
source text, arrangement labels, and supported geographic scope. The detailed
CSV carries this metadata as JSON text.

A recognized structured workplace type takes precedence over posting text.
When text alone lists both Hybrid and Remote, the flat arrangement is Hybrid.
Both labels remain in their original clauses. Plain `Remote` has global
scope and unknown US eligibility. A country or macro-region alone does not
establish onsite work. `Remote (US)` and `Remote - United States` both give
positive US eligibility. A disagreement between explicit address countries
and posting countries leaves remote eligibility unknown.

The batch and streaming US-remote slices and daily reports use the same
eligibility rule. An older stored eligibility flag remains in the record.
Current membership uses the posting location, retained structured address
evidence, or an explicit work location in the posting title or description.
The parser restores HTML block boundaries in entity-encoded descriptions
before it reads location labels. Combined regions keep the named regions and
their scope. A time-zone qualifier supplies a country only when the posting
explicitly states where the applicants can work. Compact country-first labels
such as `USA National Remote` and `USA IL Remote` keep their stated precision.
Salary, company descriptions, and general work-authorization statements
cannot establish location eligibility. Version 2 location metadata retains
the title and description clauses used for the decision.

Reports use linked detailed rows when available, including separate apply
links in grouped Sheet rows. A grouped display with no linked evidence
cannot establish the eligibility of an individual posting. For separate rows
in an older simple CSV, the parser uses the saved display fields. The
16-column Sheet and Job Finder JSON keep their existing fields.
DuckDB history v2 layout 3 can read old and new detailed headers. Its next
history update can recalculate derived metrics from saved rows.

The JSON files in `data/config/` contain ISO alpha-2 country codes, selected
ISO 3166-2 subdivision codes, and selected GeoNames city records. The current
subdivision reference covers the US, Canada, Australia, the UK, and India.
The city reference is a subset of the GeoNames `cities15000` extract. GeoNames
data is available under CC BY 4.0. See [GeoNames data exports](https://www.geonames.org/export),
[ISO 3166](https://www.iso.org/iso-3166-country-codes.html), and
[Debian iso-codes](https://salsa.debian.org/iso-codes-team/iso-codes).

## Choose an output

| Need | Use |
| --- | --- |
| Complete current data | `public-job-feed-latest.json` or `.csv` |
| Reader-facing spreadsheet upload | `data/jobs/gsheet-package/latest/01_good_documentation_jobs.csv` |
| Shortlist or filtered investigation | A file in `data/jobs/public/slices/` |
| One representative job per duplicate group | A file in `data/jobs/public/slices/deduped/` |
| Release-specific columns | `public-job-feed-data-dictionary.md` or `.csv` |

Some full-feed paths are compatibility links rather than separate copies. Do
not treat a compatibility path as an independent snapshot.

## Work with the data safely

- Keep source URLs and fetch dates when making a derived view.
- Do not convert a score, remote classification, or salary detection into a
  verified job fact.
- Confirm that a job is still live before recommending it or applying.
- Treat generated releases and upload packages as read-only except when using
  their documented workflow.

For connection-specific field mappings, see [Connect to public ATS job boards](connect-public-ats-job-boards.md).
