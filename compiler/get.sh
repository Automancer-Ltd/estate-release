#!/usr/bin/env bash
# Puts one compiler into one folder: clang and lld 21.1.8, and the C libraries that a native program is linked with.
#   compiler/get.sh            into /opt/blood-tools/21.1.8, the same real folder on every machine
#   compiler/get.sh FOLDER     somewhere else, for a trial
# A folder that is whole is left alone. One that is not is never touched: this stops and says so.
# Needs Linux on x86-64, curl, unzip, zstd, tar and dpkg. Why it is this folder, and these files: README.md beside this.
set -euo pipefail
export PATH=/usr/bin:/bin # the system's own tools, see sum.sh
umask 022
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
to=${1:-/opt/blood-tools/21.1.8}
# What the finished folder holds, as one sum: `compiler/sum.sh FOLDER`. Change it only together with a part below.
WHOLE=${COMPILER_WHOLE:-5ded1b9e47cd81e6b450dc61d32bb19f05aa3a2a31f94fbc8f6ab829465ae864}
# conda-forge keeps every build that it ever made, and Ubuntu's snapshot the archive of any day.
PARTS='
29c8c940e7e6f784e61882690418f56e3040c02ddbee06db9785d2ab467bc35e  linux-64/clang-21-21.1.8-default_h6209e06_8.conda
1208a1f806144b30b1334e16a37413bdb257fef33143bb913ff3301d75d80df7  linux-64/libclang-cpp21.1-21.1.8-default_h6209e06_8.conda
3d3ba8a0f12526f9f1a4ecc527a843f34f0df6ec1845f79bb92fb76efb30fb21  linux-64/libllvm21-21.1.8-h1f54d52_2.conda
50128392f85bcfa40a3acfdf804620e2eaab778cbfc8265b5dc34daf185f61cf  linux-64/lld-21.1.8-h196c081_3.conda
0dbba1ec4b3fb306f20fd976dbefa2112ba5b36bbcebe720abecb03c1c9d1701  linux-64/libxml2-16-2.15.4-hbdfff7e_2.conda
9be09472e95d66a2785b4cea74e7705b3da1e31202d5fcf6127aaa4d8557eb61  linux-64/zstd-1.6.0-h5c3369b_0.conda
0b0ff174da9faea7d76cbb844cc6bc566a1bb2ab7a03d1d4d2959ea984d247c3  linux-64/libzlib-1.3.2-hc0fcb76_4.conda
f943117edb9cd4d9c61cc972eee5a34291dc55ea7a6e9e38da104995841cbcb6  linux-64/libiconv-1.18-h0cb94f2_3.conda
1c8eed71afb44eb91bb021853327bf9ae32d42087cb099a2af129000b1cebabb  linux-64/liblzma-5.8.5-h7cc23a3_0.conda
6014bfcf44c48c11cc7fd03252a31270e6566e0b2453fad719df42fdff20d41f  linux-64/libgcc-15.3.0-h3363355_10.conda
448a93957c2ed3c801ce64de3e865c03d4b2630f36fa7bf4db2b774c250968b0  linux-64/libstdcxx-15.3.0-h934c35e_10.conda
08c50c314b331730eeb8f87c39a45e5426a5463e078392ab283e2552d753443e  noarch/sysroot_linux-64-2.34-h087de78_3.conda
2cc1f36fec8bca0a093a3fcfed437637e5fc873ddb91938ed679214407700bcb  noarch/libgcc-devel_linux-64-15.3.0-h8150cd1_10.conda
c4d973dd80ab10028b3e4c58c1c6d8f437bfeaf6069dafb1130dabc550e9caf4  noarch/kernel-headers_linux-64-5.14.0-he073ed8_3.conda
'
MUSL='4b451ecb6a0f8469883058cf22a807f3bd9cc16d115cc08b7efc35fe8eb44db2  https://snapshot.ubuntu.com/ubuntu/20261224T000000Z/pool/universe/m/musl/musl-dev_1.2.4-2_amd64.deb'

die() { echo "compiler: $*" >&2; exit 1; }
[ "$(uname -sm)" = 'Linux x86_64' ] || die "these files are for Linux on x86-64"
case $to in /*) ;; *) die "say the whole path of the folder";; esac
parent=$(dirname "$to")
whole() { [ -d "$to" ] && [ ! -L "$to" ] && [ "$(realpath "$to")" = "$to" ] && [ "$("$HERE/sum.sh" "$to")" = "$WHOLE" ]; }
if [ -e "$to" ] || [ -L "$to" ]; then
  whole && { echo "compiler: $to is there and whole"; exit 0; }
  die "$to is there, but it is a link or not what is pinned here. Look at it, and take it away yourself"
fi
[ -d "$parent" ] && [ -w "$parent" ] || { [ -d "$parent" ] || sudo -n install -d -m 755 -o "$(id -u)" -g "$(id -g)" "$parent"; }
[ -w "$parent" ] || die "$parent cannot be written"
# Blood names what it compiles after the real folder of the compiler, so a link on the way would change the bytes.
[ "$(realpath "$parent")" = "$parent" ] || die "$parent is reached through a link"

# Everything is made beside it and takes its name at the very end. So nobody ever finds half of it, and of two at once one is thrown away.
new=$(mktemp -d "$parent/.new.XXXXXXXX")
tidy() { chmod -R u+w "$new" 2>/dev/null || true; rm -rf -- "$new"; }
trap tidy EXIT; trap 'exit 130' INT TERM
root=$new/root; mkdir -p "$root" "$new/got"
fetch() { # fetch SHA256 URL FILE
  curl -fsSL --retry 3 --connect-timeout 10 --max-time 240 -o "$3" "$2" || { echo "compiler: $2 did not come" >&2; return 1; }
  echo "$1  $3" | sha256sum -c --quiet - 2>/dev/null || { echo "compiler: $2 is not the file that is pinned here" >&2; return 1; }
}
part() { # part SHA256 FOLDER/NAME.conda: a zip that holds a tar packed with zstd
  local name; name=$(basename "$2" .conda)
  fetch "$1" "https://conda.anaconda.org/conda-forge/$2" "$new/got/$name.conda" || return 1
  mkdir "$new/got/$name"
  unzip -p "$new/got/$name.conda" "pkg-$name.tar.zst" | zstd -dcq | tar -x -C "$new/got/$name" --no-same-owner --no-same-permissions
}
musl() { fetch "${MUSL%% *}" "${MUSL##* }" "$new/got/musl.deb" && mkdir "$new/got/musl" && dpkg -x "$new/got/musl.deb" "$new/got/musl"; }
all=(); musl & all+=($!)
while read -r sum name; do [ -z "$sum" ] || { part "$sum" "$name" & all+=($!); }; done <<< "$PARTS"
bad=0; for one in "${all[@]}"; do wait "$one" || bad=1; done
[ $bad = 0 ] || die "not every part came as it is pinned. Nothing was put into $to"

# Only what a build uses.
mkdir -p "$root/bin" "$root/llvm" "$root/musl/usr/lib"
for d in "$new"/got/*/; do case $d in */got/musl/) ;; *) cp -a "$d." "$root/llvm/";; esac; done
cd "$root/llvm"
rm -rf share etc libexec include lib/cmake lib/pkgconfig lib/*.a ssl info
find bin -mindepth 1 ! -name clang-21 ! -name lld -delete
# Of the C library: what a program is linked with, and its headers. Not its programs, languages and papers.
libc=x86_64-conda-linux-gnu/sysroot
(cd "$libc" && rm -rf etc var root run sbin bin usr/bin usr/sbin usr/libexec usr/share usr/lib/locale usr/lib64/gconv usr/lib64/locale usr/lib64/audit)
cp -a "$new/got/musl/usr/lib/x86_64-linux-musl" "$root/musl/usr/lib/"; cp -a "$new/got/musl/usr/include" "$root/musl/usr/"
"$HERE/names.sh" "$root"
chmod -R a-w,a+rX "$root"
found=$("$HERE/sum.sh" "$root")
[ "$found" = "$WHOLE" ] || die "the folder came out as $found and not as $WHOLE. Nothing was put into $to"
cd "$parent"
chmod u+w "$root"
if mv -T -n "$root" "$to" 2>/dev/null && [ ! -e "$root" ]; then chmod a-w "$to"; echo "compiler: $to made"
elif whole; then echo "compiler: $to was made by another meanwhile, and is whole"
else die "$to appeared meanwhile, and is not what is pinned here"; fi
