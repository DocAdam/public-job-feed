# Public Job Feed

- This project is operationally separate from Job Finder; do not modify Job Finder records.
- Never fabricate job facts, application outcomes, or research results. Retain source URLs and dates.
- Treat raw catalogs, snapshots, releases, handoffs, and generated packages as read-only unless a task explicitly runs their documented workflow.
- Avoid large refreshes, cleanup, archiving, or publishing actions without explicit approval.

## Location & Work Arrangement Domain Rules

When modifying ingestion, normalization, exports, or reports involving `Location`, `WorkArrangement`, `USRemoteEligible`, or geographic labels:

### Architectural Guardrails

- **Single Source of Truth:** All location parsing, work arrangement classification, and `USRemoteEligible` derivation must live in one shared CommonJS module (`src/lib/work-arrangement.js` or `src/lib/location-normalizer.js`). Never duplicate location or US-remote regex checks inside export scripts or reports (such as `src/scripts/export-public-slices.js` or `src/lib/us-remote-daily-report.js`).
- **Two-Pass Deterministic Extraction:** Always extract and strip work-arrangement tokens (`Remote`, `Hybrid`, `Onsite`, `Unknown`) *before* resolving geographic entities against data-driven reference maps (`ISO 3166-1 alpha-2` countries, `ISO 3166-2` subdivisions, `GeoNames` cities, and alias JSON files under `data/config/`).
- **Zero-Loss Record Preservation:** Never overwrite raw ATS location strings (`Location` / raw source fields). Attach structured normalized outputs (e.g., parsed location objects, canonical country/subdivision/macro-region arrays, and explicit granularity scope) alongside the raw display string.
- **Explicit Granularity:** Never fabricate precision. If a posting states `"Remote"` or `"EMEA"`, keep its scope at `global` or `macro_region` rather than guessing a country. Ensure `"Remote (US)"` and `"Remote - United States"` consistently resolve `USRemoteEligible = true`.
- **Contract & History Compatibility:** Keep flat CSV/JSON output contracts compatible with **Good Doc Jobs** (Google Sheets), Job Finder JSON, and DuckDB history v2 layout 3. Do not introduce SQLite migrations as a primary dependency; SQLite is strictly for optional streaming export workers (`src/adapters/storage/export-run-store-worker.js`).

### Testing & Safety Rules

- Do not modify Job Finder consumer outputs in ways that break its schema, and do not run live ATS network fetches or overwrite dated history packages during code refactors.
- Every change to location or arrangement parsing must include unit tests covering real ATS strings from Ashby, Greenhouse, Lever, Workday, BambooHR, and iCIMS—including multi-location strings (`;`, `|`, `/`), `"Remote (US)"`, `"Hybrid (City, ST)"`, `"EMEA"`, and conflicting ATS workplace metadata vs. free-text location strings.
