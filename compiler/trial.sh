#!/usr/bin/env bash
# Tries the scripts beside it on the made-up project, and plants the mistakes that they have to catch.
#   compiler/trial.sh          prints the sum of the project, which is the same on every machine, and ends with 0 if everything was caught
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P); w=$(mktemp -d); w=$(realpath "$w"); bad=0
trap 'chmod -R u+w "$w"; rm -rf -- "$w"' EXIT
TOOLS=/opt/blood-tools/21.1.8
right() { echo "ok   $1"; }; wrong() { echo "FAIL $1"; [ -z "${2:-}" ] || tail -n 6 "$2" | cut -c1-300; bad=1; }
same() { if [ "$2" = "$3" ]; then right "$1"; else wrong "$1: $2, not $3" "${4:-}"; fi; }
# caught WHAT WORDS COMMAND...: it has to fail, and for this reason
caught() { local what=$1 words=$2; shift 2; if "$@" > "$w/log" 2>&1; then wrong "$what: nobody noticed" "$w/log"; elif grep -qF -- "$words" "$w/log"; then right "caught: $what"; else wrong "$what: stopped, but not for that" "$w/log"; fi; }
built() { "$@" 2> "$w/err" | tee "$w/out.log" | sed -n 's/^built //p'; }
commit() { git -C "$1" add -Af . && git -C "$1" -c user.name=made-up -c user.email=made-up@example.invalid commit -qm "${2:-made up}"; }

"$HERE/get.sh" || exit 1
cp -r "$HERE/made-up" "$w/project"; git init -q "$w/project"; commit "$w/project"
go=("$HERE/build.sh" --from made); at=("$w/project" HEAD -- ./build.sh)
one=$(built "${go[@]}" --to "$w/one" "${at[@]}"); [ -n "$one" ] || { wrong "it builds" "$w/err"; exit 1; }
same "the sum is the one that every machine gives" "$one" "$(cat "$HERE/made-up.sum")"
same "what is printed is the sum of the folder" "$("$HERE/sum.sh" "$w/one")" "$one"
same "the native program runs" "$("$w/one/tool" b a b 2>&1)" "2: a, b"
same "the native one asks for no newer C library than 2.34" "$(grep -aoE 'GLIBC_(2\.[0-9]+|ABI[A-Z_]*)' "$w/one/tool" | sort -uV | tail -1)" "GLIBC_2.34"
same "the static one asks for none" "$(grep -aoE 'GLIBC_2\.[0-9]+|/lib64/ld-linux[a-z0-9.-]*' "$w/one/tool-static" | head -1)" ""
same "the static one too" "$("$w/one/tool-static" b a b 2>&1)" "2: a, b"

echo "The same bytes, whatever is on the machine:"
same "once more" "$(built "${go[@]}" --to "$w/two" "${at[@]}")" "$one" "$w/err"
# A store and a home folder that have built another version of this project, with the machine's own compiler.
( cd "$w/project" && blood=$(echo "$HOME"/.blood/toolchains/v"$(sed -n 's/^ *toolchain: "\(.*\)"/\1/p' workspace.blood)") && export PATH=$blood:$PATH && sed -i 's/all.sort()/all.sort(); all.reverse()/' tool/tool.blood && blood pkg fetch && blood build tool.main --release -o "$w/old" ) > "$w/log" 2>&1
# Each version keeps it in one of these: the project itself up to 0.0.22, the home folder from 0.0.23 on.
[ -d "$w/project/.blood" ] || grep -qsF "\"$w/project\"" "$HOME"/.cache/blood/v1/ws/*/origin || wrong "the project has no store with a history" "$w/log"
same "a used store beside it, and a used home folder" "$(built "${go[@]}" --to "$w/three" "${at[@]}")" "$one" "$w/err"
# Another compiler under every name that Blood looks for. This one would break any build that took it.
mkdir "$w/other"; printf '#!/bin/sh\necho "the wrong compiler was asked" >&2; exit 1\n' > "$w/other/clang"; chmod +x "$w/other/clang"
for t in clang clang++ ld.lld wasm-ld; do for n in '' -21 -22 -23; do [ "$t$n" = clang ] || ln -s clang "$w/other/$t$n"; done; done
same "other compilers first on PATH, and named" "$(PATH=$w/other:$PATH BLOOD_CC=$w/other/clang BLOOD_RELEASE_CC=$w/other/clang BLOOD_WASM_LD=$w/other/wasm-ld WASM_LD=$w/other/wasm-ld BLOOD_CPU=native CFLAGS=-O0 built "${go[@]}" --to "$w/four" "${at[@]}")" "$one" "$w/err"
same "the sum that was proved is let through" "$(built "${go[@]}" --expect "$one" --to "$w/five" "${at[@]}")" "$one" "$w/err"

echo "Planted mistakes:"
caught "a release with another sum than the proved one" "was proved" "${go[@]}" --expect "$(printf '0%.0s' {1..64})" --to "$w/six" "${at[@]}"
[ ! -e "$w/six" ] || wrong "and yet there is a folder"
printf ' ' >> "$w/two/page.js"; [ "$("$HERE/sum.sh" "$w/two")" != "$one" ] && right "caught: a changed file in the result" || wrong "a changed file in the result has the same sum"
mv "$w/three/page.js" "$w/three/other.js"; [ "$("$HERE/sum.sh" "$w/three")" != "$one" ] && right "caught: a file under another name" || wrong "a file under another name has the same sum"
mkdir "$w/four/dist"; echo x > "$w/four/dist/more"; [ "$("$HERE/sum.sh" "$w/four")" != "$one" ] && right "caught: one file too many, in a folder that others leave out" || wrong "a file in dist does not count"
# A Worker's file and a native program that another linker made.
theirs=$(PATH=/usr/bin:/bin command -v wasm-ld-21 || PATH=/usr/bin:/bin command -v wasm-ld || true)
for x in wasm native; do
  cp -r "$HERE/made-up" "$w/$x"; git init -q "$w/$x"
  if [ $x = wasm ]; then echo "printf '\\0asm\\1\\0\\0\\0' > made/late.wasm" >> "$w/wasm/build.sh"; else echo 'cp /bin/true made/late' >> "$w/native/build.sh"; fi; commit "$w/$x"
done
caught "a Worker's file that our linker did not make" "late.wasm was not made by the linker" "${go[@]}" --to "$w/seven" "$w/wasm" HEAD -- ./build.sh
caught "a native program that does not name our linker" "late does not say that the linker" "${go[@]}" --to "$w/seven" "$w/native" HEAD -- ./build.sh
if [ -n "$theirs" ]; then caught "the machine's own wasm-ld, named by the build itself" "was not made by the linker" "${go[@]}" --to "$w/seven" "$w/project" HEAD -- sh -c "BLOOD_WASM_LD=$theirs ./build.sh"; else echo "     (this machine has no wasm-ld of its own to try)"; fi
# The list of what our linker made belongs to one build. Another project, whose Worker our own linker makes in a build of its own at this very time,
# hands its file over while ours is running; and somebody names a list from before, on which that file stands.
cp -r "$HERE/made-up" "$w/theirs"; git init -q "$w/theirs"; sed -i 's/n += 1/n += 2/' "$w/theirs/page/page.blood"; commit "$w/theirs"
"$HERE/build.sh" --from made --to "$w/handed" "$w/theirs" HEAD -- sh -c "./build.sh && cp made/page.wasm '$w/late.wasm.part' && mv '$w/late.wasm.part' '$w/late.wasm' && sleep 8" > "$w/theirs.log" 2>&1 & other=$!
caught "a file of ours from another build that runs at the same time" "late.wasm was not made by the linker" "${go[@]}" --to "$w/seven" "$w/project" HEAD -- sh -c "./build.sh; n=0; until [ -e '$w/late.wasm' ] || [ \$n = 300 ]; do sleep 1; n=\$((n+1)); done; cp '$w/late.wasm' made/"
wait $other && right "and that other build is well" || wrong "the other build failed" "$w/theirs.log"
sha256sum -b "$w/late.wasm" > "$w/old-list"; grep -q " " "$w/old-list" || wrong "there is no old list to try"
caught "a list that an earlier build left, named by the caller" "late.wasm was not made by the linker" env COMPILER_LINKED="$w/old-list" "${go[@]}" --to "$w/seven" "$w/project" HEAD -- sh -c "./build.sh; cp '$w/late.wasm' made/"
caught "and one that the caller wants passed on" "cannot be passed on" env COMPILER_LINKED="$w/old-list" "${go[@]}" --pass COMPILER_LINKED --to "$w/seven" "$w/project" HEAD -- sh -c "./build.sh; cp '$w/late.wasm' made/"
caught "a file that our linker made and somebody changed after" "page.wasm was not made by the linker" "${go[@]}" --to "$w/seven" "$w/project" HEAD -- sh -c "./build.sh; printf '\\0\\1\\0' >> made/page.wasm"
# The script itself with a mistake in it.
planted() { mkdir -p "$w/bad"; cp -r "$HERE"/. "$w/bad/"; [ "$(grep -cF -- "$2" "$w/bad/$1")" = 1 ] || { wrong "$1 has no single line with: $2"; return 1; }; python3 - "$w/bad/$1" "$2" "$3" <<'P'
import sys; p,a,b=sys.argv[1:]; s=open(p).read(); open(p,'w').write(s.replace(a,b))
P
}
planted build.sh 'mkdir "$copy" "$home" "$work/tmp" "$work/out"' 'mkdir "$copy" "$home" "$work/tmp" "$work/out"; mkdir "$copy/.blood"' && caught "a store carried into the copy" "the copy holds a .blood" "$w/bad/build.sh" --from made --to "$w/seven" "${at[@]}"
planted build.sh 'home=$work/home; mkdir "$copy" "$home"' 'home=$HOME; mkdir "$copy"' && caught "the home folder carried in" "the home folder for the build is not empty" "$w/bad/build.sh" --from made --to "$w/seven" "${at[@]}"
caught "a cache folder of the caller's own" "cannot be passed on" env XDG_CACHE_HOME="$w/xdg" "${go[@]}" --pass XDG_CACHE_HOME --to "$w/seven" "${at[@]}"
planted build.sh '"BLOOD_NO_RELR=1"' '"BLOOD_NO_RELR=1" "BLOOD_CACHE_DIR=$HOME/.cache/blood"' && caught "the caller's store used in place of an empty one" "Blood kept its store somewhere else" "$w/bad/build.sh" --from made --to "$w/seven" "${at[@]}"
planted build.sh 'archive --format=tar "$at" | tar -x -C "$copy"' 'archive --format=tar "$at" | tar -x -C "$copy"; echo x > "$copy/more.blood"' && caught "a file that is not in the commit" "other files than the commit" "$w/bad/build.sh" --from made --to "$w/seven" "${at[@]}"
planted get.sh 'lld-21.1.8-h196c081_3.conda' 'lld-21.1.8-h196c081_2.conda' && caught "another build of the linker under the same version" "lld-21.1.8-h196c081_2.conda" "$w/bad/get.sh" "$w/tools/21.1.8"
sum=$(grep -oE '^[0-9a-f]{64}  linux-64/clang-21-' "$HERE/get.sh" | cut -c1-64)
planted get.sh "$sum" "0${sum:1}" && { [ "$sum" != "0${sum:1}" ] || echo "     (that sum begins with 0 already)"; caught "a wrong sum for an archive" "is not the file that is pinned here" "$w/bad/get.sh" "$w/tools/21.1.8"; }
planted names.sh 'ln -s lld "$root/llvm/bin/$n"' 'ln -s clang-21 "$root/llvm/bin/$n"' && caught "a folder that came out otherwise" "the folder came out as" "$w/bad/get.sh" "$w/tools/21.1.8"
[ -z "$(ls -A "$w/tools" 2>/dev/null)" ] || wrong "after a stop something is left: $(ls -A "$w/tools")"

echo "The folder:"
mkdir -p "$w/tools"; "$HERE/get.sh" "$w/tools/21.1.8" > "$w/a" 2>&1 & a=$!; "$HERE/get.sh" "$w/tools/21.1.8" > "$w/b" 2>&1 & b=$!; wait $a; ra=$?; wait $b; rb=$?
same "two at once" "$ra $rb $(ls -A "$w/tools") $(cat "$w/a" "$w/b" | grep -c ' made$')" "0 0 21.1.8 1" "$w/b"
same "a whole one is left alone" "$("$HERE/get.sh" "$w/tools/21.1.8" 2>&1)" "compiler: $w/tools/21.1.8 is there and whole"
ln -s "$w/tools/21.1.8" "$w/link"; caught "a link in place of the folder" "it is a link or not what is pinned here" "$HERE/get.sh" "$w/link"
chmod -R u+w "$w/tools/21.1.8"; cp /bin/true "$w/tools/21.1.8/llvm/bin/lld"
caught "a compiler that somebody changed" "it is a link or not what is pinned here" env COMPILER_FOLDER="$w/tools/21.1.8" "${go[@]}" --to "$w/seven" "${at[@]}"
"$HERE/get.sh" "$w/broken/21.1.8" > "$w/log" 2>&1 & c=$!; sleep 0.7; kill -TERM $c 2>/dev/null; wait $c 2>/dev/null
[ ! -e "$w/broken/21.1.8" ] || "$HERE/get.sh" "$w/broken/21.1.8" >/dev/null 2>&1 && right "broken off in the middle: no half folder" || wrong "a half folder was left"
[ ! -e "$w/seven" ] || wrong "a build that was refused left a folder"

echo "made-up project $one"
[ $bad = 0 ] && echo "all caught" || echo "NOT ALL RIGHT"; exit $bad
