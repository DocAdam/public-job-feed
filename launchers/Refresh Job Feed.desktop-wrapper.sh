#!/bin/bash
set -e
export FEED_PARENT_LAUNCHER="$0"
exec /bin/bash "/REPLACE_WITH_HOME/GitHub/public-job-feed/launchers/Refresh Job Feed.command" "$@"
