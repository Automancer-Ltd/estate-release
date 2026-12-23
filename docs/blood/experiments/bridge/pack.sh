#!/bin/sh
# pack.sh OUT linux-x64=FILE [linux-arm64=FILE] [darwin-arm64=FILE]
set -eu
here=$(dirname "$0"); out=$1; shift; list=
for each; do
  file=${each#*=}
  sum=$( (sha256sum "$file" 2>/dev/null || shasum -a 256 "$file") | cut -d' ' -f1)
  list="$list\"${each%%=*}\":{sha256:\"$sum\",gzip:\"$(gzip -9nc "$file" | base64 | tr -d '\n')\"},"
done
{ sed '/PROGRAMS/,$d' "$here/release.mjs.in"; printf 'const programs = {%s}\n' "$list"; sed '1,/PROGRAMS/d' "$here/release.mjs.in"; } > "$out"
