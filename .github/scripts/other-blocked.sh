#!/usr/bin/env bash
# Writes the `blocked.json` that the other branch has now into a file:
#
#   bash .github/scripts/other-blocked.sh <file>
#
# It is taken as data: nothing of that branch is checked out or run. Without such
# a branch nothing is blocked there; whatever else goes wrong ends the job. It
# needs GH_TOKEN, and only reads with it.
set -euo pipefail

# As `branchOf` in tools/names.mts: a pull request is for its base.
if [ "${GITHUB_BASE_REF:-$GITHUB_REF_NAME}" = main ]; then other=staging; else other=main; fi
commit=$(gh api "repos/$GITHUB_REPOSITORY/git/matching-refs/heads/$other" \
  --jq ".[] | select(.ref == \"refs/heads/$other\") | .object.sha")
if [ -z "$commit" ]; then
  echo "There is no branch $other."
  echo '[]' > "$1"
else
  gh api -H "Accept: application/vnd.github.raw+json" \
    "repos/$GITHUB_REPOSITORY/contents/blocked.json?ref=$commit" > "$1"
fi
