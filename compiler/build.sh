#!/usr/bin/env bash
# Builds one commit so that the same commit gives the same bytes on every machine, and prints one sum over all files of the result.
#   compiler/build.sh [--expect SUM] [--cpu NAME] [--pass VARIABLE]... --from PATH [--from PATH]... --to FOLDER CHECKOUT COMMIT -- COMMAND...
# COMMAND is the project's own way to build, and runs at the top of a clean copy of COMMIT. --from names what it makes there, a file or a folder; with
# more than one they stand side by side in the result. FOLDER must not exist yet. The last line that this prints is `built SUM`.
#   --expect   the sum that was proved. With any other one nothing is put into FOLDER, and this fails: that is what a release uses.
#   --cpu      what a native program may ask of a processor (BLOOD_CPU). Any x86-64 one, unless you say otherwise; never the one it happens to be built on.
#   --pass     a variable of yours that COMMAND may see. It sees no other.
# What this keeps out, and how each of them changed the bytes: README.md beside this.
set -euo pipefail
yours=$PATH; export PATH=/usr/bin:/bin # for this script the system's own tools, see sum.sh; for COMMAND yours, after the compiler
umask 022
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
TOOLS=${COMPILER_FOLDER:-/opt/blood-tools/21.1.8}
MADE_BY='Linker: LLD 21.1.8 (https://github.com/conda-forge/llvmdev-feedstock 8fd8b0e42878a6b0dcc2daa64630b09bbc1ca1a4)'
die() { echo "compiler: $*" >&2; exit 1; }
expect= cpu= to=; from=() pass=()
while [ $# -gt 0 ]; do case $1 in
  --expect) expect=${2:?}; [[ $expect =~ ^[0-9a-f]{64}$ ]] || die "--expect takes a whole SHA-256"; shift 2;; --cpu) cpu=${2:?}; shift 2;;
  --pass) pass+=("${2:?}"); shift 2;; --from) from+=("${2:?}"); shift 2;; --to) to=${2:?}; shift 2;;
  -*) die "$1 is no option";; *) break;; esac; done
[ $# -ge 4 ] && [ "$3" = -- ] && [ -n "$to" ] && [ ${#from[@]} -gt 0 ] || die "usage: build.sh [--expect SUM] --from PATH --to FOLDER CHECKOUT COMMIT -- COMMAND..."
checkout=$1 commit=$2; shift 3
[ ! -e "$to" ] || die "$to is there already"
"$HERE/get.sh" "$TOOLS" >&2

at=$(git -C "$checkout" rev-parse --verify --quiet "$commit^{commit}") || die "$commit is no commit of $checkout"
work=$(mktemp -d "${TMPDIR:-/tmp}/one-compiler.XXXXXXXX"); work=$(realpath "$work")
tidy() { chmod -R u+w "$work" 2>/dev/null || true; rm -rf -- "$work"; }
trap tidy EXIT; trap 'exit 130' INT TERM
copy=$work/copy home=$work/home; mkdir "$copy" "$home" "$work/tmp" "$work/out"
git -C "$checkout" -c core.autocrlf=false archive --format=tar "$at" | tar -x -C "$copy"
version=$(sed -n 's/^ *toolchain: *"\([0-9.]*\)".*/\1/p' "$copy/workspace.blood"); [ -n "$version" ] || die "workspace.blood does not say which Blood it wants"
blood=$HOME/.blood/toolchains/v$version; [ -x "$blood/blood" ] || die "Blood $version is not in $blood"
wanted=$(sed -n "s/^$version  *//p" "$HERE/blood-sums.txt"); [ -n "$wanted" ] || die "blood-sums.txt has no sum for Blood $version"
[ "$("$HERE/sum.sh" "$blood" --but .archive-sha256 --but .source-repo)" = "$wanted" ] || die "the Blood in $blood is not the one that was published"

# Blood 0.0.20 divides a program as it did in earlier builds, and remembers that in the project's .blood; in the home folder it remembers which linker it found. From 0.0.23 on its store is in the home folder too, with the packages. So neither may bring anything along. Asked once more right before the build, whatever was done above.
[ -z "$(ls -A "$home")" ] || die "the home folder for the build is not empty"
[ -z "$(find "$copy" -name '.blood*' -print -quit)" ] || die "the copy holds a .blood: is one committed?"
[ "$(cd "$copy" && find . -type f -o -type l | wc -l)" = "$(git -C "$checkout" archive --format=tar "$at" | tar -t | grep -vc '/$')" ] || die "the copy holds other files than the commit"

linked=$work/linked; : > "$linked"
clean=(env -i "PATH=$TOOLS/bin:$blood:$yours" "HOME=$home" "TMPDIR=$work/tmp" LANG=C.UTF-8 TZ=UTC "BLOOD_TOOLCHAIN_AUTO=0" "BLOOD_NO_RELR=1" "BLOOD_CC=$TOOLS/llvm/bin/clang-21" "BLOOD_RELEASE_CC=$TOOLS/llvm/bin/clang-21"
  "BLOOD_LLVM_BIN=$TOOLS/llvm/bin" "BLOOD_WASM_LD=$TOOLS/bin/wasm-ld" "WASM_LD=$TOOLS/bin/wasm-ld" "BLOOD_MUSL_SYSROOT=$TOOLS/musl" "COMPILER_LINKED=$linked")
[ -z "$cpu" ] || clean+=("BLOOD_CPU=$cpu")
for v in "${pass[@]}"; do [[ $v =~ ^[A-Za-z_][A-Za-z0-9_]*$ && $v != BLOOD_* && $v != COMPILER_* && $v != XDG_* && $v != HOME && $v != PATH ]] || die "$v cannot be passed on"; [ -z "${!v+x}" ] || clean+=("$v=${!v}"); done
(cd "$copy" && "${clean[@]}" blood pkg fetch && "${clean[@]}" "$@") >&2 || die "the build failed"
# A store that is in neither place was kept where this did not look, and may have held anything.
[ -d "$home/.cache/blood/v1/ws" ] || [ -d "$copy/.blood" ] || die "Blood kept its store somewhere else, so nobody knows what it began with"

for f in "${from[@]}"; do [ -e "$copy/$f" ] || die "the build made no $f"; [ ${#from[@]} -gt 1 ] || [ ! -d "$copy/$f" ] || { rmdir "$work/out"; mv "$copy/$f" "$work/out"; break; }; [ ! -e "$work/out/$(basename "$f")" ] || die "two things are called $(basename "$f")"; mv "$copy/$f" "$work/out/"; done

# Which linker made it. A native program says so itself; a Worker's file cannot, so our linker wrote down the sum of each that it made. What is in the
# commit, to the byte, nobody made here.
git -C "$checkout" archive --format=tar "$at" | tar -x -O --to-command='sha256sum -b | cut -c1-64' > "$work/committed"
made=0
while IFS= read -r -d '' f; do
  kind=$(head -c 4 "$f" | od -An -tx1 | tr -d ' \n'); sum=$(sha256sum -b "$f" | cut -c1-64)
  case $kind in 0061736d) ;; 7f454c46) ;; *) continue;; esac
  grep -qxF "$sum" "$work/committed" && continue
  if [ "$kind" = 0061736d ]; then grep -q "^$sum " "$linked" || die "${f#"$work/out/"} was not made by the linker in $TOOLS"
  else grep -aqF "$MADE_BY" "$f" || die "${f#"$work/out/"} does not say that the linker in $TOOLS made it"; fi
  made=$((made + 1))
done < <(find "$work/out" -type f -print0)
[ $made -gt 0 ] || die "there is no program in what was built"
sum=$("$HERE/sum.sh" "$work/out")
[ -z "$expect" ] || [ "$sum" = "$expect" ] || die "this is $sum, and $expect was proved. Nothing was put into $to"
mkdir -p "$(dirname "$to")"; cp -a "$work/out" "$to.part.$$"; mv -T -n "$to.part.$$" "$to"
[ "$("$HERE/sum.sh" "$to")" = "$sum" ] || die "$to does not hold what was built"
echo "$(find "$to" -type f | wc -l) files from ${at:0:12} in $to, $made of them linked by $("$TOOLS/llvm/bin/wasm-ld" --version | cut -c1-10)"
echo "built $sum"
