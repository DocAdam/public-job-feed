#!/bin/bash
set -e

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"

PROJECT_DIR="/REPLACE_WITH_HOME/GitHub/public-job-feed"
# The restricted controller cannot fork. Resolve its own project with shell builtins.
case "$0" in
  */*) cd -P -- "${0%/*}/.." ;;
  *) echo "Invoke the launcher by its path." >&2; exit 70 ;;
esac
if [ -e "$PWD/verified-readers.json" ] || [ -e "$PWD/.verified-releases" ] ||
   [ -e "$PWD/selection-plan.json" ] || [ -e "$PWD/launchers/Open Latest GSheet Package.command" ]; then
  PROJECT_DIR="$PWD"
  if [ "${1:-}" = "--ordinary-finished" ]; then
    echo "Private refresh finished. Publication requires a separate verified decision."
    exit "${2:-70}"
  fi
  if [ "${1:-}" != "--ordinary-controller" ]; then
    echo "Verified reader candidate. Live refresh is on hold." >&2
    exit 70
  fi
fi
GSHEET_DIR="$PROJECT_DIR/data/jobs/gsheet-package/latest"
STATUS_DASHBOARD="$PROJECT_DIR/data/jobs/reports/project-status-dashboard.md"
FRESHNESS_REPORT="$PROJECT_DIR/data/jobs/reports/board-freshness-report.md"
ATS_ALERT_REPORT="$PROJECT_DIR/data/jobs/reports/ats-anomaly-alert.md"
UNKNOWN_CATEGORY_REPORT="$PROJECT_DIR/data/jobs/reports/unknown-title-category-analysis.md"
US_REMOTE_REPORT="$PROJECT_DIR/data/jobs/reports/us-remote-daily-report.md"
INTERNATIONAL_REMOTE_REPORT="$PROJECT_DIR/data/jobs/reports/international-remote-daily-report.md"
ALL_REMOTE_REPORT="$PROJECT_DIR/data/jobs/reports/all-remote-daily-report.md"
URL_FAILURES="$GSHEET_DIR/01_good_documentation_jobs-url-failures.csv"
REFRESH_STATUS="$PROJECT_DIR/data/jobs/reports/refresh-job-feed-status.md"
JOB_FINDER_SLICE="$PROJECT_DIR/data/jobs/consumers/job-finder/latest.json"

cd "$PROJECT_DIR"

if [ "${1:-}" = "--pilot-r1a" ]; then
  shift
  exec node src/scripts/refresh-ownership-pilot.js --launcher "$0" "$@"
fi

# The controller has no direct file-write or subprocess authority. Its
# descriptors belong to the owner, which checks each request against the plan.
if [ "${1:-}" = "--ordinary-controller" ]; then
  [ "$#" -eq 1 ] || exit 70
  ordinal=0
  stage() {
    ordinal=$((ordinal + 1))
    builtin printf '%s\t%s\n' "$ordinal" "$1" >&4 || exit 70
    IFS=$'\t' read -r -u 3 reply code || exit 70
    [ "$reply" = "$ordinal" ] || exit 70
    case "$code" in
      ''|*[!0-9]*) exit 70 ;;
    esac
    return "$code"
  }
  stage start
  stage maintain
  stage release
  stage consumer
  stage package
  stage cleanup
  stage regional
  stage regression
  stage validate
  stage dashboard-sync
  stage history
  stage finalize
  exit 0
fi

if [ "${1:-}" != "--ordinary-finished" ]; then
  echo "========================================"
  echo "Public Job Feed Refresh"
  echo "========================================"
  echo "Project: $PROJECT_DIR"
  exec node src/scripts/refresh-ownership-pilot.js --ordinary --launcher "$0" "$@"
fi

code="$2"
if [ "$code" -eq 0 ]; then
  echo "Refresh complete."
  echo "Google Sheets package: $GSHEET_DIR"
  echo "Job Finder consumer slice: $JOB_FINDER_SLICE"
  echo "Refresh status file: $REFRESH_STATUS"
  echo "Status dashboard: $STATUS_DASHBOARD"
  echo "Board freshness report: $FRESHNESS_REPORT"
  echo "ATS anomaly report: $ATS_ALERT_REPORT"
  echo "Unknown title-category report: $UNKNOWN_CATEGORY_REPORT"
  echo "Confirmed US-remote daily report: $US_REMOTE_REPORT"
  echo "Explicit international-remote daily report: $INTERNATIONAL_REMOTE_REPORT"
  echo "Combined all-remote daily report: $ALL_REMOTE_REPORT"
  open "$GSHEET_DIR" || true
else
  echo "Refresh stopped. Review $REFRESH_STATUS and the operation evidence." >&2
fi

if [ -t 0 ]; then
  read -n 1 -s -r -p "Press any key to close..."
  echo
else
  echo "Done."
fi
exit "$code"
