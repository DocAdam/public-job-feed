# Public Job Feed

Public Job Feed is a regularly refreshed collection of direct employer job postings for technical writing, documentation, content design, developer education, and related work.

[Browse Good Doc Jobs](https://docs.google.com/spreadsheets/d/1rECWXCGhDKUiB3-LIwEEe1teaPWaGxgSK28AZADFF4g/edit?usp=sharing)

Good Doc Jobs uses a website and a Google Sheet. The feed prepares the data for both. Check the accepted edition, website receipt and Sheet independently.

### Names used in this guide

- **Good Doc Jobs** is the reader-facing publication. Older file and tab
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

## Source distribution

This branch contains the Feed code and selected test inputs. Good Doc Jobs maintains the website separately. The source checkout has no authority to refresh the supervised feed, release an edition or access a production backup.

The launcher paths and backup device identity are templates. The operation IDs for historical recovery are examples. The original evidence and local profile stay private. Do not install the example schedule or run the launchers against a live system.

## Offline checks

Use Node.js 26.x with the dependencies from the lockfile. In a source checkout with those dependencies, run `npm run jobs:test-employment-type`. It checks 18 saved examples and the fixture manifest.

The streaming export test (`npm run jobs:test-streaming-export-phase-1`) also reads `data/jobs/public/public-job-feed-latest-summary.json` before and after the dry run to detect any change. It fails if the file is absent. The full `npm test` suite requires a prepared local catalog, watchlist and package data. These operational inputs stay outside this distribution. Do not use a live refresh to set up the tests.

The employment examples retain the source URLs and observation dates. Contact addresses use example values. The fixture manifest records the resulting file hashes. The metadata test uses a synthetic provenance value.

### Optional historical replay

The December 17 replay requires the original private acceptance record, operation ledger, six saved batches and both reviewed receipts. Set `GDJ_DEC17_RECEIPTS` to the absolute path of one owner-only directory containing `matrix.json` and `sources.json`. The test checks their hashes and reads the operation ID from the verified acceptance record. It stops if the inputs are absent or changed. A public checkout alone cannot run this replay.

The distribution keeps example device settings and example IDs for installation-specific recovery checks. It cannot replace a configured installation or authorize a recovery.
