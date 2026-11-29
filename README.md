# Public Job Feed

Public Job Feed is a regularly refreshed collection of direct employer job postings for technical writing, documentation, content design, developer education, and related work.

[Browse Good Doc Jobs](https://docs.google.com/spreadsheets/d/1rECWXCGhDKUiB3-LIwEEe1teaPWaGxgSK28AZADFF4g/edit?usp=sharing)

The Google Sheet is the reader-facing view. This repository is the pipeline that finds postings, checks them, and prepares the CSV files behind it.

### Names used in this guide

- **Good Doc Jobs** is the shared Google Sheet for readers. Older file and tab
  names can still use `good_documentation_jobs`; keep those technical names.
- **Public Job Feed** is the project and the generated job data behind that Sheet.
- **Google Sheets package** is the local set of CSV files prepared for manual upload.
- **First-party employer posting** is a job page on the employer's own career site.

Good Doc Jobs is free to use and share. No signup or subscription is needed to
use the sheet. Adam does not track how people use the sheet. This statement
applies to the sheet, not to Substack or other services. Paid subscriptions to
Working Notes provide optional support for Adam's work. Payment does not provide
better jobs or earlier access to the feed.

## What you can expect

- Links point to employer career sites whenever possible.
- Each listing includes a title, company, location, application link, fit score, and last-checked time.
- The feed is broad by design. A score helps you filter; it is not a judgment about whether a role is worth applying for.
- A listing can change or close between refreshes. Always confirm the employer page before applying.

The feed is useful, not exhaustive. Some employers use career systems that are difficult to index reliably, and a successful fetch does not guarantee every open role is present.

## How listings get into the feed

Most roles come from public employer career boards. The pipeline collects board records, fetches available postings, normalizes the data, detects common fields such as location and salary, and applies a transparent writer-fit score.

The main view favors strong documentation-related matches. The full internal feed keeps lower-signal, duplicate, and review-needed records available for auditing instead of silently discarding them.

Exact board exclusions are in
`src/config/public-feed-board-exclusions.json`. The refresh applies these
entries before it selects boards to fetch and before it merges saved rows.
The current configuration excludes only `lever|jobgether`. It does not exclude
other Lever boards or delete source batches and history.

### Writer-fit scores

Scores are a practical sorting aid:

- **A** — strong documentation, technical writing, content design, developer education, or closely related signal.
- **B** — a promising match that merits review.
- **C** — relevant or adjacent work worth browsing in a broader search.
- **D/F** — retained internally for coverage and scoring review; normally not the best place to start.

Titles, descriptions, and export quality all affect the score. Read the posting itself before deciding whether it fits.

## Suggest a job

If you know about a role that belongs in the list, send Codex the employer name and a first-party job URL. Direct employer listings are preferred over aggregators or reposts.

Approval adds a URL to intake. The next refresh checks its source data and applies scoring and duplicate checks. A temporary source failure can retain the last verified record. Check the submission health report and the final export to confirm inclusion. Approval does not guarantee that a role is open or included.

For the contributor workflow and verification rules, see [curated direct employer submissions](docs/curated-submissions.md).

## Freshness and accuracy

The project checks boards on a recurring schedule. A board attempt can fail; a successful snapshot records the latest usable board result. A URL check has its own date and does not update the board fetch date. A temporary employer-site failure does not immediately remove a previously verified curated listing; confirmed `404` and `410` closures do.

Bot checks, rate limits, and temporary outages do not establish that a job is closed. User browser observations are recorded separately from automated results. Writing-fit flags are separate from link and closure checks. Exact-role package exclusions retain an audit record; they do not delete source records.

Location, remote status, and salary are detected from public posting text. They can be incomplete or imperfect, so use them as filters rather than guarantees.

The project does not make application decisions, track applicant outcomes, or modify Job Finder records.

## Employment Type

**Published on October 25, 2026.** Package `20261025-0724` has 732 public rows and 16 columns. The main table and pivot source use `A1:P733`. Read-back of all 11,728 cells matched the source CSV. Parser, feed, history, full backup restore and final backup acceptance checks passed. See the [release report](docs/features/employment-type-release-verification-20261025.md) and [Sheet publication report](verification/sheet-publication-20261025-0724-20261025T221638Z/final/publication-report.md).

The October 26 remote-view update passed read-back for all 125 source rows whose Work Arrangement is `Remote`. The view uses no Location or country filter. The source posting can still have country restrictions. The main table stayed unchanged. A browser check found that the fixed column widths clip long text. See the [remote-view check](verification/remote-only-view-20261026103340Z/README.md).

New packages append `Employment Type` after `Source`. It gives the stated schedule and employment terms. Examples are `Full-time`, `Contract`, `Part-time; Contract`, and `Full-time; Internship`. `Not stated` means that neither dimension has supported evidence. `Needs review` means that evidence conflicts.

Role Type and Work Arrangement keep their existing meanings. Full-time does not mean Permanent. Use a text-contains filter for Contract or Internship to include combined labels.

The implementation uses fields already received by each source and explicit title or description statements. Workday and iCIMS detail-only values can remain unknown. It adds no network requests. New collection can restore structured information that older normalized batches lost.

Before an approved Sheet import, read the new package's `public-schema.json` and `EMPLOYMENT_TYPE_IMPORT.md`. Update the main table, filter, and pivot source range from the actual headers and row count. The local pipeline does not publish to Sheets.

See the [field contract, source limits, tests, and isolated preview commands](docs/features/employment-type.md) and the [verification report](docs/features/employment-type-verification.md).

## For maintainers

Board identity reconciliation has a read-only review script. See the
[test plan](docs/board-reconciliation-test-plan-2026-11-06.md) and
[change and evidence review](docs/board-reconciliation-hardening-2026-11-06.md).
The script stages proposals in memory. It does not apply repairs to saved data.

The normal macOS workflow is:

```sh
open launchers/Refresh\ Job\ Feed.command
```

It refreshes due boards, rebuilds the current feed and Google Sheets package, checks links, and validates the result. It then updates and audits history and checks a verified backup on 1Pugh. It does not publish directly to Google Sheets or Substack.

The launcher holds a lock for the complete refresh. A second launcher stops
before it starts work. An interrupted lock requires an owner check; it does not
expire by age.

Each refresh uses this sequence:

1. Maintain catalogs and check due boards.
2. Build the current feed from indexed board results.
3. Export the local Job Finder consumer file.
4. Build the daily Google Sheets package.
5. Check links, safely prune confirmed invalid links, and build the review report.
6. Generate the separate and combined remote reports.
7. Run validation tests.
8. Finalize the current package dashboard and both manifest formats, then check reported output paths.
9. Update and audit history, then check the 1Pugh backup and managed retention.
10. Record the feed result and update the final dashboard in the reports folder only.

The package dashboard is a snapshot taken before history and backup run. Later
results stay in `data/jobs/reports/`. Dashboard sync and package rebuild refuse
a package already imported into history. Both operations use the history lock.

Feed, history, and backup results are separate. A successful feed result does
not establish a successful history update or backup. A missing 1Pugh drive skips
backup and retention. History can still update if its source checks pass.

The desktop entry uses `launchers/Refresh Job Feed.desktop-wrapper.sh` to start
the repository launcher. Keep one process definition in the repository.
The consumer export is a local file; it does not modify Job Finder records.

### Check the refresh result

Before manual publication, check these files in `data/jobs/reports/`:

- `refresh-run.json`: launcher path, hash, revision, run ID, and result.
- `test-all-results.json`: full test result and the package ID tested.
- `project-status-dashboard.md`: source dates, current failures, and warnings.
- `package-evidence-review.md`: automated evidence and attributed user reviews.
- `refresh-output-validation.json`: whether required outputs use the current inputs.
- `daily-history-backup.json` and `.md`: history, backup, retention, and last verified backup results.

A recent report-generation time does not make its source data current. A test
with sample records does not establish that a live refresh completed. Check
package IDs, source timestamps, and each report's status.
The history/backup report must have the same run ID as the refresh. An older
successful backup report does not verify a later refresh.
An explicitly linked history repair can supply a later result for the same
package. The dashboard names that repair and its original feed run separately.

See [Status dashboard](docs/status-dashboard.md) for commands, status meanings,
and the difference between board freshness, URL checks, and job status.
Publication to Google Sheets or Substack remains a manual step.

Passive maintenance and overnight catch-up now keep separate run records in
`data/jobs/reports/index-runs/`. Read the run status, fetch counts, due boards,
and retry-delayed failed boards together. No due boards does not mean that
all fetches passed. See [index run status and recovery](docs/job-index-maintenance.md#run-records-and-status).

### Review evidence and package exclusions

The evidence report shows source verification and final package inclusion
separately for a submitted role. Earlier browser observations retain their
dates and package IDs; they do not confirm that a posting is still open.
The freshness review separates board checks older than seven days, older
than fourteen days, and checks with no usable date.

Exact-URL writing-fit exclusions apply before public rows are grouped. Each
package includes `public-package-exclusions.csv` with the excluded URL,
review date, and reason. Raw records, scores, and diagnostic exports remain
available. Exclusion changes take effect on the next package build.

The [October 12 role review](docs/job-scope-review-2026-10-12.md) records
50 approved posting exclusions and six roles approved to remain.
The exclusion records are in
`src/config/public-package-role-exclusions.json`. They use exact posting URLs;
`specialist` alone does not exclude a role. A new posting URL requires a
separate review. Existing packages and reports remain unchanged until their
normal build commands run.

The URL-failure report stays in the timestamped package identified by the
`latest` manifest. The launcher checks reported file paths before it finishes;
a missing required file leaves the run marked `FAILED`.

To preview the review from saved data without replacing run reports:

```sh
npm run jobs:review-package-evidence -- --output-dir /tmp/public-job-feed-review-preview
```

Read baseline-change alerts and absolute failure rates together. No baseline
alert does not mean low failures. Inventory and cleanup figures describe the
saved report dates shown beside them.

### Daily job reports

The refresh generates separate U.S. and international reports and one combined
report with a daily snapshot. They compare saved packages. Added and removed
jobs describe list membership, not posting or closure dates.

Run `npm run allremotediff` to create and open the combined report in an existing VS Code window. Use
`npm run jobs:report-all-remote` to generate it without opening an application.
The `code` command must be available in your shell for the open option.
Run `npm run allremotediff -- --substack` to create and open a separate,
Substack Markdown input file at
`data/jobs/reports/substack-remote-jobs.md`. This output uses the current saved
jobs and the existing U.S. and international remote filters. It lists jobs by
posted date, newest first. Jobs without a posted date appear after dated jobs.
The command does not publish to Substack or change the other reports.
Run `npm run jobs:report-substack-full` to create the full Substack report at
`data/jobs/reports/substack-full-report.md`. This report resolves the selected
records in the latest saved package against the canonical feed. It retains the
saved package values and compares its detailed shortlist with the previous
package's detailed shortlist. It includes remote, hybrid, onsite, and unknown
arrangements before public-list location grouping and link removal. It is not
the complete collected feed. The command does not refresh or publish.
Both Substack outputs show the source package date and daily list changes.
After generating both outputs, run `npm run jobs:validate-refresh-output -- --publication`
to check their package IDs, source dates, and statistics against saved records.
See [Daily job reports](docs/daily-job-reports.md) for filters, focused views,
location rules, output paths, and examples.

The canonical current-feed files are:

```text
data/jobs/public/public-job-feed-latest.json
data/jobs/public/public-job-feed-latest.csv
```

Job Finder-compatible exports read the JSON feed. The main Google Sheets jobs table is generated from deduplicated top-match JSON; detailed CSV files are included for review. Other full-feed paths are compatibility links rather than additional copies.

Useful commands:

```sh
# Bring overdue board checks up to date before a large refresh.
open launchers/Run\ Overnight\ Index\ Catch-Up.command

# Rebuild the current feed from indexed batches.
npm run jobs:public-release -- --profile daily

# Build the local Google Sheets upload package.
npm run jobs:gsheet-package -- --profile daily

# Validate the upload package.
npm run jobs:test-gsheet-package

# Review application links without changing the package.
npm run jobs:gsheet-check-urls

# Test curated-submission logic with local fixtures.
npm run jobs:test-curated-submissions

# Fetch approved submissions and update their cache and health report.
npm run jobs:verify-curated-submissions

# Create the US remote daily comparison report.
npm run jobs:report-us-remote

# Create the international remote daily comparison report.
npm run jobs:report-international-remote

# Create and open one remote report.
npm run remotediff
npm run internationaldiff

# Open the remote comparison with the short daily snapshot at the top.
npm run allremotediff

# Create and open the remote Substack Markdown input.
npm run allremotediff -- --substack

# Create the full Substack report without opening or publishing it.
npm run jobs:report-substack-full

# Write a raw-batch retention plan without deleting batches.
npm run jobs:plan-batch-retention
```

The primary upload file is:

```text
data/jobs/gsheet-package/latest/01_good_documentation_jobs.csv
```

The URL review only marks deterministic closures as safe to prune. This includes `404`/`410` responses, closed-job pages, known bad redirects, and an Ashby job URL that returns only its generic `Jobs` shell instead of a role page. Rate limits, access blocks, timeouts, and other ambiguous failures stay in the review report.

### Substack writing

Use [Substack publication](docs/substack-publication.md) with the current
Working Notes project instructions and Library Voice Charter. The normal
weekly post is **Writing and documentation jobs**, with the subtitle
**Week of [Adam's edition date]**. Keep the supplied report's scope, order,
groups, and links. A report file is writing input; it does not set the final
title, subtitle, or support footer.

**Five recent documentation jobs** is a separate series with a closer look at
five recent employer postings. See the [five-job workflow](docs/weekly-top-five-substack.md).
The publication guide also records **Everyone needs an editor**, shared rules
for other articles, and a proposed four-week publishing schedule. That proposal
does not create recurring tasks or a publishing commitment.

Feed changes describe saved list membership. They do not establish
posting dates, closures, hiring, or a market trend. Writing from saved inputs
does not require a refresh. Review and publication remain separate steps.

Saved draft editions: [October 26](docs/substack-draft-2026-10-26.md) and
[November 2](docs/substack-draft-2026-11-02.md). Read the
[November 2 review](docs/substack-review-2026-11-02.md) before use. It records
39 revised selections and 44 application links. The saved validator and result
cover the first draft with 40 selections and 45 links. These files do not
establish current role availability or publication status.

### Saved job history

The history database uses compact storage while it retains raw rows, resolved
observations, public-list membership, and exceptions as separate evidence.
Dated CSV packages remain the source of truth. History events describe saved
list changes; they do not prove employer closure or reposting.

Use `npm run jobs:history-update`, `npm run jobs:history-audit`, and
`npm run jobs:history-report`. The commands select the writer from the existing
database format. Updates use a staged copy and a shared history lock. Format
migration and recovery require a separate reviewed operation. Keep source
packages and recovery records. Do not replace newer accepted history with an
older backup that contains fewer snapshots.

For approval, cutover, and rollback steps, see
[History continuity cutover](docs/history-continuity-cutover.md).

The October 23, 2026 feed initially completed, but history failed on a saved
package manifest hash mismatch. Backup did not run. The
[dated checkpoint](docs/plans/history-checkpoint-2026-10-23.md) preserves that
failure. The approved repair imported `20261023-0624`, which brought history to
156 snapshots. History and the new 1Pugh backup passed; a full restore test also
passed. The [repair record](docs/plans/history-manifest-repair-20261023T135057Z/README.md)
contains the checks and limits. The earlier failure record remains unchanged.

The saved [history validation](data/jobs/history/validation.json) records a
passed audit for generation `fa50b715-51a5-4346-99b6-2319a43af35b`, with
173 snapshots through package `20261108-0743`. This is a saved November 8
result. It does not establish the current backup or publication result.

### Storage and retention

The project keeps current board inputs, compact fetch history, and a short window of raw batches for recovery. New batch runs use JSON as the machine-readable format; the large batch CSV is available only when explicitly requested for investigation.

Raw-batch retirement is a separate approved maintenance task. It is never part
of the normal refresh. First create a fresh plan and run its non-deleting check:

```sh
npm run jobs:plan-batch-retention -- --output-dir /absolute/path/to/review
npm run jobs:retire-batches -- --plan-dir /absolute/path/to/review --output-dir /absolute/path/to/review
```

The second command is a dry run. Review the exact candidates and decide whether
a verified raw-payload archive is required. Only after approval, add `--apply`
to that retirement command. Plans expire after 24 hours; changed inputs require
a new plan. See [Storage lifecycle](docs/storage-lifecycle.md) for the checks,
locks, recovery limits, and full-slice workflow.

Managed daily backups have a separate guarded retention policy. It can remove
eligible daily backups and registered local recovery payloads. It does not adopt
legacy archives, backups, or migration controls. See
[Daily history and 1Pugh backup](docs/daily-history-backups.md).

### Completed review records

Use the [review-record index](docs/plans/README.md) for completed migrations,
cleanup receipts, test results, failed attempts, and recovery evidence. Current
procedures remain in the operating guides. Old counts and removal lists are
historical; do not rerun their execution helpers.

Completed removal records cover two old history test folders removed on
October 20, 2026; 762 archived batch folders removed on October 20; and three
restore-test folders removed on October 21. The retained archives, source CSV
packages, and production recovery records were preserved. Logical bytes removed
and measured free-space gains are different values. Read the final receipts in
the index before using an older record.

The P01 document cleanup retained the original evidence paths and removed three
log copies that exactly matched retained logs in the same operation folders.
The index records each former path, retained path, size, and hash. Keep original
manifests and recovery records. When records change, update this index and the
README, then check references and links in the same group.

## Project guides

| Guide | Use it for |
| --- | --- |
| [November 9 branch review](docs/branch-review-2026-11-09.md) | Commit groups, focused checks, and remaining limits. |
| [Refresh process diagram](docs/refresh-job-feed-process.md) | The refresh steps, data inputs, checks, and manual publication step. |
| [Status dashboard](docs/status-dashboard.md) | Run evidence, source dates, tests, and user review. |
| [Daily job reports](docs/daily-job-reports.md) | Remote comparisons, focused views, and command options. |
| [Curated submissions](docs/curated-submissions.md) | Adding and verifying a direct employer listing. |
| [Job-index maintenance](docs/job-index-maintenance.md) | Board freshness, retries, and scheduled maintenance. |
| [Saved source failure review](docs/source-failure-review-2026-09-25.md) | September 25 evidence, sample records, and limits of offline diagnosis. |
| [Bounded failure sampling](docs/failure-evidence-sampling.md) | Selected board probes, saved evidence, tests, and limits. |
| [ATS behavior](docs/ats-api-behavior.md) | Supported ATS sources and known limitations. |
| [Connect to public ATS job boards](docs/connect-public-ats-job-boards.md) | An overview and provider-specific guides for the project’s ATS connections. |
| [Understand Public Job Feed data](docs/public-job-feed-data.md) | Data provenance, field groups, outputs, and safe use of the feed. |
| [Google Sheets package cleanup](docs/gsheet-csv-cleanup-plan.md) | Checking and safely pruning deterministic broken links. |
| [Storage lifecycle](docs/storage-lifecycle.md) | Keeping current data, compact history, and safe batch retention boundaries. |
| [Daily history and backup](docs/daily-history-backups.md) | History updates, 1Pugh checks, restore tests, and managed retention. |
| [Substack publication](docs/substack-publication.md) | Choosing the post type, sources, dates, metrics, and support copy. |
| [Five recent documentation jobs](docs/weekly-top-five-substack.md) | Verifying and explaining five recent roles for the separate series. |
| [ISTC talk research](research/istc-talk/README.md) | October 27 review, dated evidence, and a proposed 35-minute talk. |

## Development notes

Node.js 26.x is the supported runtime for this checkout. Tests were run with Node.js 26.3.1. The locked SQLite dependency does not support Node.js 18. The repository intentionally keeps raw catalogs, generated packages, and operational reports separate from source code. Treat generated data as read-only unless you are running its documented workflow.

Run the focused test after each source change and fix any failures before continuing. Run the full suite with:

```sh
npm test
```

The suite reads saved job data from this checkout and prints the path to its temporary reports. The refresh uses `npm run jobs:test-all` to save its validation reports under `data/jobs/reports/`.

## Scope

This project prepares job-listing data. It does not guarantee that every role is open, that every employer is covered, or that a role is appropriate for a particular person. The employer's application page is the source of truth.
