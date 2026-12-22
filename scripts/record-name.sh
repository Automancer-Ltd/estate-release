#!/usr/bin/env bash
# Print a unique artifact name for one release-record upload.
#
# Usage: record-name.sh <command> <release-id-or-empty> <release-json-or-empty>
#
# The release ID comes from the command's JSON output when present, falling
# back to the caller's release-id input. A name that carries the release ID
# lets a later verify/resume find this upload by listing the run's artifacts;
# the command and a random suffix make every upload unique, so two uploads
# in the same run never collide on a 409.
set -euo pipefail

command=$1
input_release_id=${2:-}
release_json=${3:-}

release_id=""
if [[ -n "$release_json" ]]; then
  release_id=$(jq -r '(.release // empty | select(type == "string"))' <<< "$release_json" 2>/dev/null || true)
fi
if [[ ! "$release_id" =~ ^rel_[0-9a-f-]{36}$ ]]; then
  release_id=$input_release_id
fi
if [[ ! "$release_id" =~ ^rel_[0-9a-f-]{36}$ ]]; then
  release_id=""
fi

suffix=$(date +%s%N 2>/dev/null || echo 0)
if command -v openssl >/dev/null 2>&1; then
  suffix="$suffix-$(openssl rand -hex 3)"
fi
suffix="${suffix//[^0-9a-zA-Z-]/}"

if [[ -n "$release_id" ]]; then
  printf 'release-record-%s-%s-%s\n' "$release_id" "$command" "$suffix"
else
  printf 'release-record-%s-%s\n' "$command" "$suffix"
fi
