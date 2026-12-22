#!/usr/bin/env bash
# Restore the newest release-record artifact for a run into a journal directory.
#
# Usage: restore-record.sh <run-id> <release-id-or-empty> <output-directory> [expected-state]
#
# Uploads are uniquely named (see record-name.sh), so a restore lists the
# run's artifacts and picks the newest one that matches the release ID.
# The legacy `release-record` name is accepted too, for restores from runs
# uploaded by an older version of the action. Listing and downloading are
# retried with bounded backoff (0, 1, 2, 4, 8, 16 seconds) because a fresh
# upload can be missing from the REST list briefly after the upload returns.
# The list can also miss the newest upload while an earlier one for the same
# release is already visible, so a restore would hand back a stale record.
# An expected state keeps retrying until the restored record is in that state.
#
# Requires GH_TOKEN (with actions: read) and GITHUB_REPOSITORY in the
# environment, plus gh, jq and unzip on PATH.
set -euo pipefail

run_id=${1:?run id required}
release_id=${2:-}
out_dir=${3:?output directory required}
expected_state=${4:-}

mkdir -p "$out_dir"
tmp_dir=$(mktemp -d)
trap 'rm -rf -- "$tmp_dir"' EXIT

# RESTORE_RECORD_DELAYS overrides the retry delays (space-separated seconds)
# for tests; production runs use the bounded backoff below.
if [[ -n "${RESTORE_RECORD_DELAYS:-}" ]]; then
  read -r -a delays <<< "$RESTORE_RECORD_DELAYS"
else
  delays=(0 1 2 4 8 16)
fi

for delay in "${delays[@]}"; do
  sleep "$delay"

  best_id=""
  best_at=""
  page=1
  while :; do
    page_json=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$run_id/artifacts?per_page=100&page=$page" 2>/dev/null || true)
    count=$(jq -r '.artifacts | length' <<< "$page_json" 2>/dev/null || echo 0)
    while IFS=$'\t' read -r id at; do
      [[ -n "$id" && "$id" != "null" ]] || continue
      if [[ -z "$best_id" || "$at" > "$best_at" ]]; then
        best_id=$id
        best_at=$at
      fi
    done < <(jq -r --arg id "$release_id" '
      .artifacts[]
      | select(
          .name == "release-record"
          or (if $id == "" then (.name | startswith("release-record"))
              else (.name | startswith("release-record-" + $id + "-")) end)
        )
      | "\(.id)\t\(.created_at)"' <<< "$page_json" 2>/dev/null)
    [[ "$count" -lt 100 ]] && break
    page=$((page + 1))
  done

  if [[ -z "$best_id" ]]; then
    printf 'No release-record artifact for run %s (release %s) yet; retrying.\n' "$run_id" "${release_id:-any}" >&2
    continue
  fi

  zip_file="$tmp_dir/artifact.zip"
  rm -f -- "$zip_file"
  rm -f -- "$out_dir"/rel_*.json
  # The zip endpoint is keyed by artifact ID alone, not by run:
  # GET /repos/{owner}/{repo}/actions/artifacts/{artifact_id}/zip
  if ! gh api "repos/$GITHUB_REPOSITORY/actions/artifacts/$best_id/zip" > "$zip_file" 2>/dev/null \
    || [[ ! -s "$zip_file" ]] \
    || ! unzip -o -q "$zip_file" -d "$out_dir" \
    || ! compgen -G "$out_dir/rel_*.json" >/dev/null; then
    printf 'Download of release-record artifact %s did not yield a journal; retrying.\n' "$best_id" >&2
    continue
  fi

  # An earlier record for this release can be listed while the newest upload
  # is still missing. Keep this one only when no state was asked for, or it
  # is the one asked for; otherwise wait for the list to catch up.
  # The journal holds every release on the route, so only the named release
  # has to be in the state asked for. With no release ID, every record must.
  if [[ -z "$expected_state" ]] || jq -se --arg state "$expected_state" --arg id "$release_id" \
    'length > 0 and all(.[]; if $id == "" or .id == $id then .state == $state else true end)' \
    "$out_dir"/rel_*.json >/dev/null; then
    printf 'Restored release-record artifact %s into %s.\n' "$best_id" "$out_dir" >&2
    exit 0
  fi
  printf 'Release-record artifact %s is not in state %s yet; retrying.\n' "$best_id" "$expected_state" >&2
  rm -f -- "$out_dir"/rel_*.json
done

detail=""
if [[ -n "$expected_state" ]]; then
  detail=" in state $expected_state"
fi
printf 'No release-record artifact for run %s (release %s)%s after bounded retries.\n' \
  "$run_id" "${release_id:-any}" "$detail" >&2
exit 1
