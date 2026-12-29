# Streaming export operations runbook

## Scope and safety boundary

Use this procedure to test the [streaming design](STREAMING_JSON_EXPORT_DESIGN.md)
from the repository root. Use the project dependencies and a local POSIX
filesystem. Keep the same shell for all steps. Stop if a command fails or if
the results differ from the checks below. Keep the run for review.

**Do not run `jobs:export-slices` without `--use-streaming-export` for this
test.** It selects the production publisher. See the
[command defaults](STREAMING_JSON_EXPORT_DESIGN.md#status).

The example uses the [local fixture](test/streaming-public-feed.json) and a
new temporary directory. Keep both explicit paths. A full-feed trial requires
separate approval.

## Disk preflight

Create a test directory and check the available space.

```sh
STAGING_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/feed-test.XXXXXXXX")
df -h "$STAGING_ROOT"
```

Check the [minimum free space](STREAMING_JSON_EXPORT_DESIGN.md#phase-0-preflight-and-staging).
Allow
additional space for staged outputs, the comparison and retained versions.
For an approved full-feed trial, check existing runs first. Keep one validation
set within the 20–25 GB staging budget. Stop if the set will exceed the budget.

## Full streaming run

Use the full profile on the fixture. Explicit paths keep this test separate
from public files.

```sh
npm run jobs:export-slices:streaming-dry-run -- \
  --input test/streaming-public-feed.json --staging-root "$STAGING_ROOT" \
  --profile full --batch-size 100
RUN_DIR=$(dirname "$STAGING_ROOT"/export-slices-*/manifest.json)
cat "$RUN_DIR/manifest.json"
```

Check that the printed run directory matches `RUN_DIR` and that there is
exactly one run. Require `Profile` of `full`, `Status` of `PHASE_2_COMPLETE`
and `PublishedOutputsChanged` of `false`. Check `RowsRead` against the input.
The manifest records the dry run only. An earlier full-feed trial recorded
833,266 rows and about 440–452 MiB peak RSS. These historical values are
neither fixture expectations nor limits for a new run.

If staging rejects the employment snapshot column, company fields or decision
index, keep the old run intact. Start again with a new test directory and
the current dry run. Do not edit the manifest to bypass a check.

## Stage and validate deduped outputs

The following example stages only the deduplicated files and their reports.
The disk baseline uses the same run store. It cannot independently check input
parsing or group membership.

```sh
BASELINE_DIR="$STAGING_ROOT/legacy-disk-baseline"
npm run jobs:export-slices:streaming-stage-outputs -- --run-dir "$RUN_DIR" --dedupe-only
npm run jobs:export-slices:legacy-dedupe-baseline -- \
  --run-dir "$RUN_DIR" --output-dir "$BASELINE_DIR"
npm run jobs:export-slices:compare-baselines -- \
  --left "$RUN_DIR/outputs/slices/deduped" \
  --right "$BASELINE_DIR/slices/deduped"
```

Require all 14 files in these two subtrees to match byte for byte. Each tree
has five deduplicated pairs, one summary pair and one decision pair.
The comparison excludes the latest copies and raw slices.

For a complete set in a separate fresh run, omit `--dedupe-only`. Compare
with the [publisher contract](STREAMING_JSON_EXPORT_DESIGN.md#compatibility-contract).
The publisher fixtures compare CSV bytes and parsed JSON values in row order.
Run `node src/scripts/test-streaming-csv-parity.js` for both profiles.
The broader `npm run jobs:test-streaming-export-phase-1` also checks that
`data/jobs/public/public-job-feed-latest-summary.json` stays unchanged.
It requires an existing copy of that file in the test workspace.

## Test-only publication

For this partial test, add the top pair. Check that the output manifest
reports `PHASE_3_STAGED`. The raw slice command leaves the previous output
manifest in place. This test cannot qualify a complete release.

```sh
npm run jobs:export-slices:streaming-stage-outputs -- --run-dir "$RUN_DIR" --raw-slice top
cat "$RUN_DIR/outputs/output-manifest.json"
```

Specify a separate test root on the same local POSIX filesystem. After the
[required file checks](STREAMING_JSON_EXPORT_DESIGN.md#phase-4-validate-and-publish),
the test **moves** `outputs/` into a version directory and replaces the test
`latest` symlink.

```sh
TEST_ROOT="$STAGING_ROOT/publish-test-$(basename "$RUN_DIR")"
npm run jobs:export-slices:streaming-publish-test -- \
  --output-dir "$RUN_DIR/outputs" --publish-root "$TEST_ROOT"
readlink "$TEST_ROOT/latest"
```

Expect a target named `streaming-v1-*`. Verify that the directory and the
required files exist. If the operation fails, inspect both the run and the
test root before taking any further action.

## Rollback

A failure before the link update must leave the existing link unchanged.
The version directory might already have moved. Retain both versions.
A future production rollback requires an approved root and a verified prior
version. Replace the link by atomic rename on the same filesystem and verify
the target and its files. This procedure authorizes no production change.

## Cleanup

Keep the run, baseline and test version together during review. Preserve a
completed run manifest in the approved audit location before retiring a run.
For operational staging the audit location is `data/jobs/public/.audit/`.
Removal of retained files requires separate approval.
