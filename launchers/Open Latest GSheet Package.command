#!/bin/bash
set -eu

PROJECT_DIR="$(cd -P "$(dirname "$0")/.." && pwd)"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
GSHEET_DIR="$(node "$PROJECT_DIR/src/scripts/verified-release.js" folder)"
test -d "$GSHEET_DIR"
echo "Opening latest Google Sheets package:"
echo "$GSHEET_DIR"
open "$GSHEET_DIR"
