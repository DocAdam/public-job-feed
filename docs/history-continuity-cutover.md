# History continuity cutover

Use this procedure only for an approved adoption of continuity into an
accepted DuckDB v2 layout 3 database. Use the qualified database as the
candidate. The command checks the original generation named in the
candidate's continuity receipt. The standard format migration still requires
different source and target formats.

## Before approval

1. Stop scheduled refreshes, history writers, and readers. Keep them stopped
   until the operation and any recovery are complete. Check for open DuckDB
   files and existing refresh and history locks. Investigate unknown locks.
2. Verify the live accepted operation and validation report. Check the
   database SHA-256 and generation. Require zero audit errors and zero pending
   snapshots. Compare every dated source file and the full source inventory
   with the manifest in the accepted operation.
3. Match the qualified candidate, its saved audit, and the continuity timeline
   manifest. For the November 29 qualification, the source has 193 snapshots
   through `20261128-0758` and the candidate has 8,030 mappings and no
   unresolved mappings. Use the exact candidate bytes. If any source changes,
   qualify that source again.
4. Verify the matching backup on `/Volumes/1Pugh`. The expected volume UUID is
   `A56D5D1E-1F58-30E1-9A46-A83B1E5ABDD1`. Require a managed `daily-...`
   bundle with a passing full-restore audit, a matching report, and the same
   database, accepted journal, validation, and source inventory. Keep the
   bundle available throughout cutover. Keep the source bundle and the local
   recovery files available until the separate recovery review is complete.
5. Use macOS with `/usr/bin/lockf` and the qualified Node and DuckDB runtime.
   Check free space for the preserved database and the staged database. The
   migration disk guard requires the 32 GiB reserve and applies its 16 GiB
   working-space limit. The live database, staging file, and recovery
   directory must be on the same filesystem.
6. Capture the cutover code and runtime identity and compare it with the
   isolated cutover rehearsal. Store the approved record, candidate, and
   timeline manifest at fixed absolute paths outside the dated source tree.
   Use a new UUID for the operation. Review the approval record and record
   its SHA-256 before the separately approved production window.

```sh
npm run jobs:history-continuity-cutover -- identity
shasum -a 256 /absolute/path/approved-cutover.json
```

Use the following fields in the approval JSON.

| Field | Value |
| --- | --- |
| `format`, `approved` | `"public-job-feed-continuity-cutover-v1"` and `true`. |
| `operationId`, `generation` | New operation UUID and current accepted generation UUID. |
| `databaseSha256`, `operationSha256`, `validationSha256` | SHA-256 of the accepted database, its operation journal, and its validation JSON file. |
| `sourceManifestSha256` | SHA-256 of the compact JSON form of the accepted journal's `sources` object. Use its saved key order. |
| `codeSha256`, `runtime` | Both values from the `identity` command. Copy the complete runtime object. It includes Node, native DuckDB binaries, and the installed DuckDB JavaScript packages. |
| `snapshots`, `changes` | Qualified snapshot count and mapped continuity row count, as numbers. |
| `candidate` | Object with `path`, `sha256` of the database file, and `auditSha256` of the saved audit. |
| `manifest` | Object with `path` and `sha256` of the qualified timeline manifest file. |
| `backup` | Object with `folder`, `manifestSha256` from the verified bundle's `VERIFIED.json` field `manifestHash`, and `proofSha256` of the `VERIFIED.json` file. |

For `auditSha256`, remove the CLI's top-level `mode` field and hash the
remaining compact JSON in its saved key order. Run this from the repository
root with the independent audit of the qualified candidate.

```sh
node -e 'const {digest}=require("./src/lib/job-history-continuity-cutover"); const {mode,...audit}=require(process.argv[1]); console.log(digest(audit))' /absolute/path/candidate-audit.json
```

## Apply and check

In the command examples, set `APPROVAL_SHA256` to the checksum of the approved
file.

```sh
npm run jobs:history-continuity-cutover -- apply --record /absolute/path/approved-cutover.json --sha256 "$APPROVAL_SHA256"
```

The command takes the continuity gate, the feed refresh lock, and the
exclusive history lease, in that order. It checks the pins under the locks.
It copies the candidate beside the live database and audits that copy before
writing the prepared journal. It also checks the backup, runtime, and
accepted input hashes before replacement. The replacement uses one rename.
An audit of the installed database must match before the journal can accept
the new generation. Check for `state: accepted`, the approved operation ID
as the new generation, and the approved candidate SHA-256.

The command can write the following files.

- The continuity gate file beside the database, the feed refresh lock, and
  the history lock. The gate file stays in place. The kernel releases the gate
  when the process exits. A sudden process exit can leave the two lock
  records in place.
- `jobs-history.duckdb.next-<operation-id>`, the staged copy beside the live
  database. The successful rename installs this file at
  `jobs-history.duckdb`.
- `jobs-history.duckdb.operations/<operation-id>/`, with `before.duckdb`,
  the prior and staged history reports, and the operation manifest.
- `jobs-history.duckdb.operations/<operation-id>.continuity/`, with
  `accepted-operation.json`, `intent.json`, and `result.json`. Rollback can
  also write `cutover-journal.json` and a retained copy of the installed
  candidate named `retained-<uuid>.duckdb`.
- The live operation journal `jobs-history.duckdb.history-operation.json`,
  history `README.md`, history `validation.json`, and
  `data/jobs/reports/jobs-history-report.md`.

Apply does not run a refresh, import, backup, or retention. It does not write
the source packages, the original qualified candidate, or the 1Pugh bundle.

## Failure and rollback

On a nonzero exit or interruption, keep the approval record, staged files,
locks, and recovery directories. Check the result and the live journal
before restarting any workflow. A rejection before preparation leaves the
old generation accepted. A stop during replacement or during publication of
the reports can leave a mixed set of files. Use the same approval record to
roll back. Use this command also if the journal reached `accepted` but the
success receipt is missing.

```sh
npm run jobs:history-continuity-cutover -- rollback --record /absolute/path/approved-cutover.json --sha256 "$APPROVAL_SHA256"
```

Rollback can reclaim only a dead owner that records this operation ID.
Leave a live, unrelated, or invalid owner in place. Rollback audits the
retained source when replacement began. It restores the exact prior database,
reports, and journal. It publishes the prior journal last. Run the same
rollback command again after an interruption during rollback. Require
`state: rolled_back` with the original generation and SHA-256. Rollback
refuses unknown file bytes or a later accepted generation. If it refuses,
keep all files and stop for separate recovery review. For another cutover
attempt, review a new approval record with a new operation ID.

## Plan the first backup

```sh
npm run jobs:history-continuity-cutover -- plan-backup --record /absolute/path/approved-cutover.json --sha256 "$APPROVAL_SHA256"
```

This read-only command requires idle history and refresh locks. It checks the
accepted generation and installed database SHA-256. It reports whether the
last recorded verified backup matches that pair. The plan does not verify a
bundle or run a backup.
Under separate approval, run `npm run jobs:history-backup` and require the
verified result to match the new generation and SHA-256. Keep recovery files
out of commits. Review their retirement under a separate operation.

## Isolated qualification

Use a disposable checkout and block reads of production history and mounted
volumes. Use an isolated temporary directory and disable network access.

```sh
npm run jobs:test-history-continuity-cutover
npm run jobs:test-history-continuity-cutover -- --qualified /private/tmp/public-job-feed-continuity-qualification.EXAMPLE
```

The first command uses small saved fixtures and kills a child process at each
cutover and rollback boundary. The second copies the verified 193-snapshot
qualification inputs and the exact candidate. Both commands use a simulated
external volume with a real bundle creation and full restore audit. The full
test checks the restarted audit, exact archive and lifecycle counts, repeat
import, backup plan, and rollback. It checks 43 Jobgether absences and three
public export departures as feed-exclusion effects. These events describe
changes in saved lists and give no evidence of posting closure.
