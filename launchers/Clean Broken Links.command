#!/bin/bash
set -e

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"

PROJECT_DIR="/REPLACE_WITH_HOME/GitHub/public-job-feed"
LATEST_DIR="$PROJECT_DIR/data/jobs/gsheet-package/latest"
REPORTS_DIR="$PROJECT_DIR/data/jobs/reports"
STATUS_FILE="$REPORTS_DIR/clean-broken-links-status.md"

cd "$PROJECT_DIR"

# Until the fixture cleanup launcher has an owner grant, it must not create a
# status report or start package and report writers in the marked fixture.
if [ "${PJF_R1BB_FIRST_VALIDATOR:-}" = "1" ]; then
  if { [ -e "$PROJECT_DIR/data/jobs/.cooperative-board-pilot.json" ] || [ -L "$PROJECT_DIR/data/jobs/.cooperative-board-pilot.json" ]; } && [ "${1:-}" = "--stage-for-refresh" ] && [ "$#" -eq 1 ]; then
    exec node src/scripts/build-gsheet-package.js --clean-and-promote --stage-for-refresh
  fi
  echo "RECOVERY_REQUIRED: fixture cleanup marker or arguments differ" >&2
  exit 1
fi
if [ -e "$PROJECT_DIR/data/jobs/.cooperative-board-pilot.json" ] || [ -L "$PROJECT_DIR/data/jobs/.cooperative-board-pilot.json" ]; then
  echo "RECOVERY_REQUIRED: fixture cleanup ownership is not implemented" >&2
  exit 1
fi

if [ "${1:-}" = "--stage-for-refresh" ] && [ "$#" -eq 1 ]; then
  MODE=(--stage-for-refresh)
elif [ "$#" -eq 0 ]; then
  MODE=()
  FEED_REFRESH_TOKEN="$(node src/scripts/refresh-run-lock.js acquire "$$")"
  export FEED_REFRESH_TOKEN
  trap 'node src/scripts/refresh-run-lock.js release "$FEED_REFRESH_TOKEN"' EXIT
else
  echo "Usage: Clean Broken Links.command" >&2
  exit 2
fi

mkdir -p "$REPORTS_DIR"
{
  echo "# Clean Broken Links Status"
  echo
  echo "Started: $(date -u '+%Y-%m-%d %H:%M UTC')"
  echo
  echo "- Latest package destination: $LATEST_DIR"
} > "$STATUS_FILE"

if ! node src/scripts/build-gsheet-package.js --clean-and-promote "${MODE[@]}" 2> >(tee -a "$STATUS_FILE" >&2); then
  echo "Failed: candidate cleanup, validation, or promotion." | tee -a "$STATUS_FILE" >&2
  exit 1
fi

URL_FAILURES="$(node src/lib/refresh-output-paths.js)"
echo "- URL failures: $URL_FAILURES" >> "$STATUS_FILE"
echo "- Package validation: $REPORTS_DIR/test-gsheet-package-results.md" >> "$STATUS_FILE"

npm run jobs:trends
npm run jobs:unknown-categories
echo "Completed: $(date -u '+%Y-%m-%d %H:%M UTC')" >> "$STATUS_FILE"
echo "Cleaned Google Sheets package: $LATEST_DIR"
echo "URL failures: $URL_FAILURES"

if [ "$#" -eq 0 ]; then
  node src/scripts/refresh-run-lock.js release "$FEED_REFRESH_TOKEN"
  trap - EXIT
fi
if [ "${CLEAN_BROKEN_LINKS_OPEN:-true}" != "false" ]; then
  open "$LATEST_DIR" || true
fi
if [ "${CLEAN_BROKEN_LINKS_PAUSE:-true}" != "false" ] && [ -t 0 ]; then
  read -n 1 -s -r -p "Press any key to close..."
  echo
fi
