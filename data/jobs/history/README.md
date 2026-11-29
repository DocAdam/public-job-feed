# Saved job history

Generation `ae23318a-1451-4988-b107-5fe93db80a2e` is the November 29, 2026
accepted continuity checkpoint. Its database SHA-256 is
`c14420b3a6902a8a4b0e00cbd798b8adf7d0ecf91f37c04ba40e935b02a0e41e`.

DuckDB v2 layout 3 holds 193 snapshots through `20261128-0758`.
Continuity mapped 8,030 source rows. There are zero unresolved mappings,
zero pending snapshots, and zero audit errors. The accepted
[validation report](validation.json) records the audit and its source hashes.

The dated CSV packages remain the source of truth. Raw rows, resolved
observations, Good Jobs membership, and exceptions are separate.
Source warnings are in the validation report. Structural errors block
acceptance. Reappearance does not prove an employer repost.

Use `jobs:history-update`, `jobs:history-audit`, and `jobs:history-report`.
Updates use a staged copy and the shared history lock.

## Verified backup

The November 29 backup-only run passed for this generation. The 1Pugh bundle is
`daily-20261129T162150878Z-70537fc4-6d92-475e-b176-8b0fb1e6faa1`.
Verification completed at `2026-11-29T16:34:29.387Z`. The full restore
matched the saved history report. Its audit confirmed 193 snapshots, zero
errors, and zero pending snapshots. The bundle's `VERIFIED.json` has SHA-256
`202a015b04716ef003fcdbca698c63127ef08ed3fc09a5c2990e4b680ee0e7c6`.

The checkout that ran the backup keeps the result at
`../reports/history-backup-only.json`. See the
[daily backup guide](../../../docs/daily-history-backups.md#backup-only-verification-and-metadata-checks)
for the verification procedure.

## Local recovery records

On the cutover host, the prior database and saved companion files are in
`jobs-history.duckdb.operations/ae23318a-1451-4988-b107-5fe93db80a2e/`.
The continuity receipts are in
`jobs-history.duckdb.operations/ae23318a-1451-4988-b107-5fe93db80a2e.continuity/`.
Both paths are relative to this directory. Git ignores these folders and the
backup-only report. A fresh clone or a host without local recovery copies
can lack these files.

The operation folder's `after-readme` preserves the exact live README bytes
recorded by the accepted journal and the backup. Pending operations require
explicit recovery. See the
[continuity cutover guide](../../../docs/history-continuity-cutover.md#failure-and-rollback).
