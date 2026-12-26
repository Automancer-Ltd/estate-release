#!/usr/bin/env bash
# One sum over all that is in FOLDER: every file with its path, its bytes and whether it can be run, and every link with where it leads.
#   compiler/sum.sh FOLDER [--but NAME]...      without the files of that name at its top
# Times, owners and other rights do not count. Whoever has the folder can check it without asking the one who made it.
set -euo pipefail
# The system's own tools: a `find` put in front of them that skips folders called `build` would leave files out of the sum, and say nothing.
export LC_ALL=C PATH=/usr/bin:/bin
cd -- "${1:?say which folder}"; shift
but=(); while [ "${1:-}" = --but ]; do but+=(! -path "./${2:?}"); shift 2; done; [ $# = 0 ] || { echo "compiler: $1 is no option" >&2; exit 64; }
odd=$(find . -mindepth 1 ! -type f ! -type l ! -type d -print -quit); [ -z "$odd" ] || { echo "compiler: $odd is neither a file, a folder nor a link" >&2; exit 1; }
{
  find . -type f ! -perm -u+x "${but[@]}" -print0 | sort -z | xargs -0r sha256sum -b | sed 's/^/file /'
  find . -type f -perm -u+x "${but[@]}" -print0 | sort -z | xargs -0r sha256sum -b | sed 's/^/program /'
  find . -type l -printf 'link %p -> %l\n' | sort
} | sha256sum | cut -d' ' -f1
