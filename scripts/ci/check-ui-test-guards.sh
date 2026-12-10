#!/usr/bin/env bash
# A UI test must not return early on one device ("guard isPhone else { return }"): the test would pass without
# checking anything and the run log would not say so. A device exception goes through skipUnlessPhone or
# skipUnlessPad (XCTSkip with a reason), which shows in the run log.
#
# Usage: scripts/ci/check-ui-test-guards.sh [directory]   (default: WukongMindUITests)
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$repo_root"
dir="${1:-WukongMindUITests}"

# shellcheck disable=SC2016
if hits="$(grep -rnE --include='*.swift' 'guard !?isPhone else \{ return \}|if !?isPhone \{ return \}' "$dir")"; then
  echo "$hits" >&2
  echo "error: a UI test returns early on one device. Use try skipUnlessPhone(reason) or try skipUnlessPad(reason)." >&2
  exit 1
fi
