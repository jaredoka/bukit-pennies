#!/usr/bin/env bash
# Download a build's unsigned IPA into the local archive layout:
#
#   builds/ipa-<build>/bukit-pennies-unsigned-<version>+<build>.ipa
#
# The build number is the one baked into the app (git commit count), so the
# folder, the file name and Sentry's release string all agree. Downloads never
# overwrite an earlier build.
#
# Usage (Git Bash, from anywhere in the repo):
#   bash scripts/fetch-ipa.sh              # latest successful iOS run
#   bash scripts/fetch-ipa.sh 47143166310  # a specific run id
#
# Prereqs: gh CLI authenticated (`gh auth status`).
set -euo pipefail
cd "$(dirname "$0")/.."

RUN="${1:-$(gh run list --workflow ios-unsigned-ipa.yml --status success --limit 1 \
  --json databaseId --jq '.[0].databaseId')}"
if [ -z "${RUN:-}" ]; then
  echo "No successful ios-unsigned-ipa.yml run found." >&2
  exit 1
fi

ART=$(gh api "repos/{owner}/{repo}/actions/runs/$RUN/artifacts" \
  --jq '.artifacts[].name | select(test("^bukit-pennies-unsigned-ipa-[0-9]+$"))' | head -1)
if [ -z "$ART" ]; then
  echo "Run $RUN has no numbered IPA artifact." >&2
  echo "Runs before the numbering change produced the fixed name 'bukit-pennies-unsigned-ipa'." >&2
  exit 1
fi

BUILD="${ART##*-}"
DEST="builds/ipa-$BUILD"
mkdir -p "$DEST"
gh run download "$RUN" -n "$ART" -D "$DEST"
ls -lh "$DEST"/*.ipa
