#!/usr/bin/env bash
# Lays down the names under which Blood finds the compiler. Only for get.sh:   names.sh FOLDER
# Blood 0.0.20 looks for the linker of a native program as `ld.lld-23`, then `-22`, then `-21`, in every folder of PATH, and only then for a plain
# `ld.lld`; there is no setting for it. 0.0.28 took the one beside clang even with another `ld.lld-23` first on PATH, but nobody has promised that. So the first folder of PATH has to have them all, or another version on the machine is taken without a word.
set -euo pipefail
root=$1
for n in '' -18 -19 -20 -21 -22 -23 -24 -25 -26 -27 -28 -29 -30; do
  ln -s ../llvm/bin/clang-21 "$root/bin/clang$n"
  ln -s ../llvm/bin/clang-21 "$root/bin/clang++$n"
  ln -s ../llvm/bin/ld.lld "$root/bin/ld.lld$n"
  [ -z "$n" ] || ln -s wasm-ld "$root/bin/wasm-ld$n"
done
for n in ld.lld wasm-ld; do ln -s lld "$root/llvm/bin/$n"; done
# A finished Worker file does not say who linked it. So this one writes down what it made, for build.sh to compare.
cat > "$root/bin/wasm-ld" <<'W'
#!/bin/sh
# Links with the lld beside it, and writes the sum of what it made into the file COMPILER_LINKED names.
here=$(dirname "$(readlink -f "$0")")
"$here/../llvm/bin/wasm-ld" "$@" || exit $?
[ -n "${COMPILER_LINKED:-}" ] || exit 0
out=a.out; next=
for a in "$@"; do
  if [ -n "$next" ]; then out=$a; next=; continue; fi
  case $a in -o) next=1;; -o?*) out=${a#-o};; --output=*) out=${a#--output=};; esac
done
sha256sum -b "$out" >> "$COMPILER_LINKED"
W
chmod 755 "$root/bin/wasm-ld"
# clang reads this for a native program: the C library, its start files and gcc's are from here and not from the machine.
gcc=$(cd "$root/llvm/lib/gcc/x86_64-conda-linux-gnu" && ls)
printf '%s\n' "--sysroot=<CFGDIR>/../x86_64-conda-linux-gnu/sysroot" "--gcc-install-dir=<CFGDIR>/../lib/gcc/x86_64-conda-linux-gnu/$gcc" > "$root/llvm/bin/x86_64-unknown-linux-gnu-clang.cfg"
# The same for a static one, whose C library Blood is told of by BLOOD_MUSL_SYSROOT. Without this it takes gcc's part from the machine.
printf '%s\n' "--gcc-install-dir=<CFGDIR>/../lib/gcc/x86_64-conda-linux-gnu/$gcc" > "$root/llvm/bin/x86_64-unknown-linux-musl-clang.cfg"
