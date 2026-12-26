# One compiler, and one way to build

The same commit gives the same bytes on every machine: on one of our own, on a rented one, and on the runner that releases. So what was proved can be held against what goes live, as one sum. Linux on x86-64, Blood 0.0.20.

```sh
compiler/get.sh                                  # once for each machine: /opt/blood-tools/21.1.8
compiler/build.sh --from dist/app --to OUT CHECKOUT COMMIT -- ./build.sh          # the proof: the last line is `built SUM`
compiler/build.sh --expect SUM --from dist/app --to OUT CHECKOUT COMMIT -- ./build.sh   # the release: any other sum stops it
compiler/sum.sh OUT                              # the same sum again, right before the upload
```

`build.sh` runs your own command at the top of a clean copy of the commit. In it `blood` is the version that `workspace.blood` names, and the compiler and linkers are the ones in the folder. It sees no variable of yours but those you name with `--pass`. A script of yours that sets `BLOOD_WASM_LD` to a wrapper is fine, as long as that calls `$WASM_LD` or `wasm-ld`.

## What changes the bytes, and what keeps it out

Each was seen with Blood 0.0.20 and clang 21.1.8.

| What | How it gets in | Here |
|---|---|---|
| The real folder of the compiler | Blood names what it compiles after it, links followed. The names decide the order of linking | One real folder everywhere. A link in its place is refused |
| Who packed the compiler | The same version from two places makes different programs | Packages of conda-forge, each by its sum, and one sum over the finished folder |
| Another linker on the machine | For a native program Blood looks for `ld.lld-23`, then `-22`, then `-21` in every folder of `PATH`, and only then for a plain `ld.lld`. There is no setting for it. It remembers the find in the home folder | The folder is first on `PATH` and has all these names |
| Earlier builds | Blood divides a program as it did before, and remembers that in the project's `.blood` and in the home folder | A clean copy, and an empty home folder |
| The machine's C library | A native program holds start files of the machine's glibc and gcc, a static one those of its musl and gcc | glibc 2.34, musl 1.2.4 and gcc's part 15.3.0 are in the folder; two settings files beside clang name them |
| The age of the machine's glibc | From 2.36 on Blood packs a native program's relocations more tightly. Such a program does not start on an older one | `BLOOD_NO_RELR=1` |
| Your surroundings | `BLOOD_CPU`, `BLOOD_LTO`, `CFLAGS` and so on | The build gets none of them. `--cpu` sets the first on purpose |

glibc is the oldest one with which Blood 0.0.20 links: it wants the thread functions in `libc` itself. A program made here runs on any Linux with 2.34 or later. Blood builds for `x86-64-v3` unless `--cpu` says otherwise. That setting is for native programs only: with `--cpu generic` a Worker did not build.

## Who linked it

- **A native program says so itself**: `Linker: LLD 21.1.8 (https://github.com/conda-forge/…`. `build.sh` looks for exactly that.
- **A Worker's file cannot say it**: Blood leaves no section that names a maker, stripped or not. So `bin/wasm-ld` in the folder is a small script. It calls the real one and writes down the sum of what came out, and `build.sh` refuses a `.wasm` whose sum is not on that list. That proves the linker, not each compiled piece. For those there are the sum of the folder, checked before every build, and the sum of the result.
- A program that lies in the commit to the byte was made by nobody here, and is let through.

## What it does not do

- It does not make the parts of a build equal that Blood has no hand in: a bundler or an image tool has to be pinned by the project.
- It fetches Blood's packages anew for each build, by the sums in `package.lock`.
- `clang` for a Mac or for arm64 is not here.
- Whoever can write to the folder can change it. Every build checks its sum first, which takes about a second.

## Change it

Try it all with `compiler/trial.sh`: a made-up project whose sum is in `made-up.sum`, and the mistakes that have to be caught. For another part or version change the line in `get.sh`, run it with a folder of your own, and take the sum that it names; then give the folder another name, for a whole one is never written over. A new version of Blood needs a line in `blood-sums.txt`: `compiler/sum.sh` over the unpacked archive that its release publishes.

Where the parts come from, and their licences: clang, lld and LLVM (Apache 2.0 with the LLVM exception), glibc (LGPL 2.1), gcc's runtime (GPL 3 with the runtime exception), musl (MIT), and zlib, zstd, liblzma, libiconv and libxml2 under their own. Nothing of them is in this repository.
