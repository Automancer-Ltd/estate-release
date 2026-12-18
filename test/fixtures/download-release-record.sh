#!/usr/bin/env bash
set -euo pipefail

release_id=$1
state=$2
scratch=$(mktemp -d "$RUNNER_TEMP/release-record.XXXXXX")
trap 'rm -r -- "$scratch"' EXIT

# The named artifact can be missing or out of date immediately after an overwrite.
for delay in 0 1 2 4; do
  sleep "$delay"
  attempt="$scratch/$delay"
  if timeout 4s gh run download "$GITHUB_RUN_ID" --name release-record --dir "$attempt" \
    && [[ -f "$attempt/$release_id.json" ]] \
    && jq -e --arg id "$release_id" --arg state "$state" \
      '.id == $id and .state == $state' "$attempt/$release_id.json" >/dev/null; then
    mv -- "$attempt" "$RUNNER_TEMP/$state"
    exit 0
  fi
done

printf 'Artifact did not contain release %s in state %s\n' "$release_id" "$state" >&2
exit 1
