# Streaming JSON Export Design

## Status

The streaming exporter is optional. A dry run reads the feed and resolves
duplicates. A separate command writes staged files. The test publisher can
move those files to a test directory. None of these steps activates streaming
for production. See the [operations runbook](STREAMING_EXPORT_OPERATIONS.md)
for an offline example.

| Command | Default profile | Effect |
| --- | --- | --- |
| `npm run jobs:export-slices` | `full` | Runs the existing publisher. It can change public files. |
| `npm run jobs:export-slices -- --use-streaming-export` | `full` | Stops after Phase 2. |
| `npm run jobs:export-slices:streaming-dry-run` | `daily` | Stops after Phase 2. |

The [entry point](src/scripts/export-public-slices-entrypoint.js) selects the
exporter. Set `--profile` explicitly when comparing runs.

## Problem

The existing publisher collects the feed in an array. It also holds slice
arrays, duplicate groups and sort copies. The streaming path reads each input
object once and stores rows on disk. It still needs memory for ranking,
grouping and some output sorts.

## Compatibility contract

Compare each profile with the [existing publisher](src/scripts/export-public-slices.js)
on the same input and with the same report time. Check the file names, slice
membership, winners, decisions, summaries and row order.

- **CSV** must match byte for byte. This includes column order, formatting,
  escaping and the final newline.
- **JSON** must have the same parsed values, types, field presence and array
  order, including nested data. Object key order and whitespace can differ.
- **Publication** must keep the previous complete set available until the new
  set passes all checks. This is a requirement for future production use.

### CSV columns

The [publisher definitions](src/lib/job-export.js) set the following columns
even when the input array is empty. No input row determines the headers.

| Output | Definition | Columns |
| --- | --- | ---: |
| Full firehose | `mergedPublicFeedHeaders` with `formatCsvValue` | 71 |
| Detailed raw slices and top | `sliceHeaders` | 68 |
| Deduplicated slices, including deduplicated firehose | `dedupedHeaders` | 71 |
| Demoted high scores | `demotedHighScoreHeaders` | 14 |

`sliceHeaders` excludes `ApplyURL`, `LocationCountrySignal` and
`LocationMetadata`. These fields can still occur in JSON. `dedupedHeaders`
adds `DedupeSelected`, `DedupeSelectionReason` and `DedupeGroupSize` to the
detailed columns. The two 71-column lists serve different purposes. Summary
and decision reports each have their own columns.

A completed dry run records `sliceHeaders` in `manifest.json` as `Headers`.
The staging writer uses the definitions above even if the manifest contains
a different list.

### Employment fields and the full firehose

The publisher links the firehose to the canonical CSV and JSON files. Staging
reconstructs the firehose from stored rows. It preserves original field values
and omissions. It does not retain the input JSON text.

1. For `full`, the [dry run](src/scripts/export-public-slices-streaming-dry-run.js)
   first takes a snapshot of the original
   [employment fields](src/lib/employment-type.js). These are
   `EmploymentSchedule`, `EmploymentTerms`, `EmploymentTypeStatus` and
   `EmploymentTypeEvidence`. It includes only fields that were present.
2. In both profiles, the dry run applies `ensureEmploymentType` and serializes
   the corrected row into `rows.row_json`. If the full run detects a change
   to the snapshot, it saves the original object as JSON in
   `rows.original_employment`. Otherwise the column is SQL `NULL`. It is
   always `NULL` for `daily`.
3. For both firehose formats, the [reader](src/adapters/storage/export-run-reader.js)
   removes all four fields from a corrected row when a snapshot exists. It then
   restores only the saved fields. Detailed slices use the corrections.
   Deduplication can also merge employment evidence from group members.

For example, a legacy row can lack all four fields. If correction adds them,
the full run saves `{}`. Restoring this empty object leaves all four fields
absent from firehose JSON. The firehose CSV still has its fixed columns.

## Non-goals

Keep the same job facts, ranking rules, duplicate keys and CSV escaping.
Keep the existing exporter as the default. SQLite is temporary storage for
this optional path. The history database and other readers are outside this
design.

## Architecture

The input reader passes batches to the run store. The store records metrics
and membership, resolves duplicate groups across batches and saves winners.
A separate process reads the completed store to write staged files.

<a id="proposed-sqlite-execution-model"></a>

### SQLite execution model

A dedicated worker uses `better-sqlite3` with two connections in write-ahead
log mode. It commits each ingestion batch in a transaction. The default
batch has 100 rows. The output reader opens a separate read-only connection.

<a id="proposed-modules"></a>

## Modules

### src/adapters/storage/export-run-store.js

The [run store](src/adapters/storage/export-run-store.js) sends requests to
the [worker](src/adapters/storage/export-run-store-worker.js). Each run has
its own `run-store.sqlite`.

| Tables | Contents |
| --- | --- |
| `rows` | Source sequence, corrected row and optional employment snapshot |
| `slice_memberships` | References to rows for raw output |
| `dedupe_memberships`, `dedupe_keys` | Input order and keys for each deduplicated slice |
| `dedupe_components`, `selected_rows`, `dedupe_decisions` | Group members, winners and decisions |
| `slice_metrics`, `slice_company_values`, `slice_titles` | Counts and distinct values for summaries |
| `run_metadata` | Run state, including the decision index format |

<a id="srcadaptersexportsstream-json-arrayjs"></a>

### Record writers

The [record writers](src/adapters/exports/stream-record-writers.js) stream
CSV and JSON to temporary files and rename each completed file. This protects
individual files. A complete set requires separate validation.

<a id="srcadaptersexportsstreaming-slice-exportjs"></a>

### Slice definitions

The [slice definitions](src/adapters/exports/streaming-slice-definitions.js)
supply membership and metric inputs. The
[staging command](src/scripts/export-public-slices-streaming-stage-outputs.js)
selects the files to write.

## Algorithm

### Phase 0: preflight and staging

The default input is `data/jobs/public/public-job-feed-latest.json`. The
default staging root is `data/jobs/public/.staging`. Use `--input` and
`--staging-root` for a local fixture.

The dry run requires free space of at least four times the input size plus
5 GiB on the staging volume. This check occurs before it creates a run
directory. It cannot guarantee enough space for all subsequent outputs.
The new `manifest.json` starts with `Status` set to `RUNNING`. It records
the input path, size and modification time, profile, batch size, start time
and disk check.

### Phase 1: one streaming input pass

1. The [strict reader](src/lib/files.js) checks UTF-8 and reads an array of
   JSON objects. Empty arrays, compact arrays and multiline objects are valid.
   For the canonical path it also checks the count against `TotalRows` in
   `public-job-feed-latest-summary.json`.
2. Assign `source_sequence` from 1 in input order. Prepare the corrected row
   and any original employment snapshot.
3. Compute metrics for all nine raw slices in both profiles. Save each row
   once and record memberships and duplicate keys for the selected profile.

| Profile | Raw row outputs | Deduplicated row outputs |
| --- | --- | --- |
| `daily` | Top only | Deduplicated top only |
| `full` | Firehose, writer focus, strong matches, likely US remote, remote writer focus, salary detected, review needed, top and demoted high scores | Firehose, writer focus, strong matches, remote writer focus and top |

Both profiles produce slice summaries, deduplication summaries and decisions.
For each slice, count distinct nonempty `CompanyKey` values across all
batches. Only if there are no keys in that slice, count distinct nonempty
`Company` values. Trim values and preserve case. Use the projected fields for
the demoted high score summary.

### Phase 2: resolve components and winners

1. Use source order within each filtered slice. For deduplicated top, first
   apply the stable top sort to the strong matches.
2. Use the [shared duplicate rules](src/adapters/exports/export-dedupe.js) to
   link rows across keys. Resolve each connected group once, including groups
   that span batches. Each isolated row forms its own group.
3. Select one winner per group with `compareRows`. The first member in slice
   order wins an exact tie. Save the group size and selection reason.
4. Write decisions only for groups with multiple rows. The decision field
   `DuplicateGroupKey` is the last member's zero-based position in the
   filtered slice order. For example, if source rows 2 and 4 are the only
   members of the slice and form one group, its decision key is 1.

After successful resolution the store records `decisionIndex` as `slice-v1`.
The dry run sets `Status` to `PHASE_2_COMPLETE`, records the counts and
resource measurements, and exits with `PublishedOutputsChanged` set to
`false`.

### Phase 3: stream staged outputs

The staging command requires `PHASE_2_COMPLETE`. The reader checks for
`rows.original_employment`, `slice_company_values.field` and the `slice-v1`
decision index. These checks also apply to partial output requests. If a
check fails, preserve the old run and start a new dry run.

The command writes file pairs under `outputs/`, `outputs/slices/` and
`outputs/slices/deduped/`. It sorts the top and demoted rows and collects
decision rows in memory. It also writes the profile's latest copies.

| Option | What the command writes |
| --- | --- |
| No output filter | All outputs for the profile and `outputs/output-manifest.json` |
| `--dedupe-only` | Deduplicated outputs, their summary and decisions, and the output manifest |
| `--raw-slice NAME` | One raw pair for `full`. Returns without writing an output manifest. |

A `PHASE_3_STAGED` output manifest can therefore describe a partial set.
Check the actual file inventory and the options used.

### Phase 4: validate and publish

The [test publisher](src/adapters/exports/atomic-publisher.js) checks that
the required files exist and parses the required JSON. The
[test command](src/scripts/export-public-slices-streaming-publish-test.js)
requires the top and deduplicated top pairs plus the output manifest.
It moves the output directory to a versioned test directory and replaces
the `latest` symlink by rename. Use one local POSIX filesystem for both
directories. Windows and network shares are outside this design.

Before any production switch, validate **every** expected file. Parse all
JSON, verify CSV headers and row counts, compare with stored metrics, and
check that each deduplicated input count equals output plus removed rows.
Verify run completion and keep the prior version until the new set passes.
The test publisher alone cannot establish these conditions.

## Failure policy

- Stop on parse, disk, database or staging failure. Preserve the run and its
  diagnostics. A handled dry-run error can record `FAILED`. An interruption
  can leave `RUNNING` or partial files.
- Start a new dry run after failure. The manifest does not bind the input
  content and code revision for a verified restart. Recomputing duplicates
  cannot upgrade an older store.
- A failure before the symlink changes must leave the previous link intact.
  If a version directory already moved, inspect both paths before any retry.
  Cleanup is a separate operation.

## Resource target

The peak heap target is below 512 MB for the original 3.6 GB reference feed.
An earlier trial exceeded its RSS target with 5,000-row batches. Keep the
100-row default until a new full run supports a change. Resident set size
(RSS) includes memory outside the JavaScript heap.

The dry-run manifest records start and completion times, final and maximum
RSS, staging bytes at completion and available disk space. These measurements
exclude the later staging command. They do not establish peak heap or peak
disk use. Component arrays, maps, groups and sorts can grow with the data.

## Rollout

Keep the current publisher as the default. Before any default change,
complete two successful full runs without publication and test a Phase 3
restart after an injected interruption. Both qualification and approval
remain open. The current work does not promote the SQLite path.
Keep the existing path for at least one release cycle after any approved
switch and keep the switch reversible.

## Acceptance criteria

Use the [publisher comparison fixtures](src/scripts/test-streaming-csv-parity.js)
and the registered suite to check both profiles. Include empty input, missing
and late fields, mixed company keys, transitive groups, ranking ties and
filtered decision indexes.

For production qualification, also require the following evidence.

- A full feed completes without a heap override. Record input identity,
  output counts, peak heap, RSS, elapsed time, peak temporary disk use and
  completion in the manifest. Include all phases. Use the two full runs to
  check the space estimate, including space for retained outputs.
- All expected files pass the compatibility checks. Daily runs omit full
  slice row files.
- Injected parse, disk and process failures preserve previous outputs.
- After an injected interruption, an explicit Phase 3 restart checks the
  manifest, input fingerprint, store layout, code version and component
  metrics before it replaces partial files. This test is still required.
  The current commands do not provide this verified restart.

<a id="decisions-required-before-implementation"></a>

## Decisions required before production use

Review the measured disk budget and retention period, the full comparison
results, the restart policy and the tested promotion and rollback procedure.
A successful dry run grants no approval to publish.
