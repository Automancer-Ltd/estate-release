#!/usr/bin/env bash
set -euo pipefail

release_id=$1
state=$2
scratch=$(mktemp -d "$RUNNER_TEMP/release-record.XXXXXX")
trap 'rm -r -- "$scratch"' EXIT

# Uploads are uniquely named per invocation, so restore by listing the
# run's artifacts and downloading the newest match for this release ID.
# The restore helper retries with bounded backoff, since a fresh upload
# can be missing from the REST list briefly after the upload returns.
script_dir=$(dirname -- "$(readlink -f -- "$0")")
# The REST list can briefly miss the newest upload for a release, so a restore can return
# an earlier record for the same release. Restore again, with bounded backoff, until the
# record has the state being checked.
matched=false
for delay in 0 1 2 4 8; do
  sleep "$delay"
  rm -rf -- "$scratch/restored"
  bash "$script_dir/../../scripts/restore-record.sh" "$GITHUB_RUN_ID" "$release_id" "$scratch/restored" || true
  if [[ -f "$scratch/restored/$release_id.json" ]] \
    && jq -e --arg id "$release_id" --arg state "$state" \
      '.id == $id and .state == $state' "$scratch/restored/$release_id.json" >/dev/null; then
    matched=true
    break
  fi
done
if [[ "$matched" != true ]]; then
  printf 'Artifact did not contain release %s in state %s\n' "$release_id" "$state" >&2
  exit 1
fi
mkdir -p "$RUNNER_TEMP/$state"
mv -- "$scratch/restored/$release_id.json" "$RUNNER_TEMP/$state/$release_id.json"
