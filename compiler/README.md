# One compiler, and one way to build

The same commit gives the same bytes on every machine: on one of our own, on a rented one, and on the runner that releases. So what was proved can be held against what goes live, as one sum. Linux on x86-64, Blood 0.0.28 and 0.0.20.

```sh
compiler/get.sh                                  # once for each machine: /opt/blood-tools/21.1.8
compiler/build.sh --from dist/app --to OUT CHECKOUT COMMIT -- ./build.sh          # the proof: the last line is `built SUM`
compiler/build.sh --expect SUM --from dist/app --to OUT CHECKOUT COMMIT -- ./build.sh   # the release: any other sum stops it
compiler/sum.sh OUT                              # the same sum again, right before the upload
```

`build.sh` runs your own command at the top of a clean copy of the commit. In it `blood` is the version that `workspace.blood` names, and the compiler and linkers are the ones in the folder. It sees no variable of yours but those you name with `--pass`. A script of yours that sets `BLOOD_WASM_LD` to a wrapper is fine, as long as that calls `$WASM_LD` or `wasm-ld`.

## What changes the bytes, and what keeps it out

Each was seen with Blood 0.0.20 and clang 21.1.8. What `compiler/trial.sh` tries was tried again with 0.0.28.

| What | How it gets in | Here |
|---|---|---|
| The real folder of the compiler | Blood names what it compiles after it, links followed. The names decide the order of linking | One real folder everywhere. A link in its place is refused |
| Who packed the compiler | The same version from two places makes different programs | Packages of conda-forge, each by its sum, and one sum over the finished folder |
| Another linker on the machine | For a native program Blood looks for `ld.lld-23`, then `-22`, then `-21` in every folder of `PATH`, and only then for a plain `ld.lld`. There is no setting for it. It remembers the find in the home folder | The folder is first on `PATH` and has all these names |
| Earlier builds | Blood divides a program as it did before, and remembers that in the project's store, `.blood`: after another version of the same project the same commit gives another file. The home folder alone did not do it | A clean copy with an empty store, and an empty home folder. From 0.0.27 on the store is in the home folder, `.cache/blood`. A build that kept it anywhere else is refused |
| The machine's C library | A native program holds start files of the machine's glibc and gcc, a static one those of its musl and gcc | glibc 2.34, musl 1.2.4 and gcc's part 15.3.0 are in the folder; two settings files beside clang name them |
| The age of the machine's glibc | From 2.36 on Blood packs a native program's relocations more tightly. Such a program does not start on an older one | `BLOOD_NO_RELR=1` |
| Your surroundings | `BLOOD_CPU`, `BLOOD_LTO`, `CFLAGS` and so on | The build gets none of them. `--cpu` sets the first on purpose |

glibc is the oldest one with which Blood 0.0.20 links, and the made-up project links with it under 0.0.28 too: it wants the thread functions in `libc` itself. **A native program made here runs on any Linux with glibc 2.34 or later**: Ubuntu 22.04, Debian 12, Red Hat 9. **A static one asks for no C library at all.** Blood builds for `x86-64-v3` unless `--cpu` says otherwise. That setting is for native programs only: with `--cpu generic` a Worker did not build.

## Who linked it

- **A native program says so itself**: `Linker: LLD 21.1.8 (https://github.com/conda-forge/…`. `build.sh` looks for exactly that.
- **A Worker's file cannot say it**: Blood leaves no section that names a maker, stripped or not. So `bin/wasm-ld` in the folder is a small script. It calls the real one and writes down the sum of what came out, and `build.sh` refuses a `.wasm` whose sum is not on that list. That list belongs to one build: it is made anew in a folder that no other build knows, and a list that you name is not taken. So neither an earlier build nor one beside it can vouch for a file. The project's own build could write into it, for it has to be able to call the linker: this finds mistakes, and not somebody who means to deceive. It proves the linker, not each compiled piece. For those there are the sum of the folder, checked before every build, and the sum of the result.
- A program that lies in the commit to the byte was made by nobody here, and is let through.

## What it does not do

- It does not make the parts of a build equal that Blood has no hand in: a bundler or an image tool has to be pinned by the project.
- It fetches Blood's packages anew for each build, by the sums in `package.lock`.
- `clang` for a Mac or for arm64 is not here.
- Whoever can write to the folder can change it. Every build checks its sum first, which takes about a second.

## What is not shown

- **A large native program on a GitHub runner.** Small ones came out the same there, and so did one whole product with a Worker. A large native program and a very large Worker were compared on four machines, none of them a GitHub runner.
- A large program or a Worker of a real product with Blood 0.0.28: only the made-up project was built with it, and on our own machines.
- Another version of Blood than those two. `build.sh` refuses one that has no line in `blood-sums.txt`.

## If your project takes it up

- Its build is called through `compiler/build.sh --from … --to … CHECKOUT COMMIT -- YOUR COMMAND`, by the proof and by the release, and the release adds `--expect` with the sum that was proved.
- **Its bytes change once**, because the compiler comes from another place. So it goes with the project's next version, and never into a commit that is already judged or proved.
- Whatever your build sets for itself has to let the compiler through: `BLOOD_CC`, `WASM_LD` and `PATH` as it finds them.

## Where the start files come from

| Part | Package | SHA-256 |
|---|---|---|
| glibc 2.34: `crt1.o`, `crti.o`, `crtn.o`, `libc` and headers. conda-forge takes them out of Red Hat 9's own | conda-forge `noarch/sysroot_linux-64-2.34-h087de78_3` | `08c50c314b331730eeb8f87c39a45e5426a5463e078392ab283e2552d753443e` |
| Linux headers 5.14 | conda-forge `noarch/kernel-headers_linux-64-5.14.0-he073ed8_3` | `c4d973dd80ab10028b3e4c58c1c6d8f437bfeaf6069dafb1130dabc550e9caf4` |
| gcc 15.3.0: `crtbegin.o`, `crtend.o`, `libgcc.a`, for both kinds of program | conda-forge `noarch/libgcc-devel_linux-64-15.3.0-h8150cd1_10` | `2cc1f36fec8bca0a093a3fcfed437637e5fc873ddb91938ed679214407700bcb` |
| musl 1.2.4: `crt1.o`, `crti.o`, `crtn.o`, `libc.a` | Ubuntu 24.04 `musl-dev_1.2.4-2_amd64.deb`, from its snapshot of 24 December 2026 | `4b451ecb6a0f8469883058cf22a807f3bd9cc16d115cc08b7efc35fe8eb44db2` |

## Change it

Try it all with `compiler/trial.sh`: a made-up project whose sum is in `made-up.sum`, and the mistakes that have to be caught. For another part or version change the line in `get.sh`, run it with a folder of your own, and take the sum that it names; then give the folder another name, for a whole one is never written over. A new version of Blood needs a line in `blood-sums.txt`: `compiler/sum.sh` over the unpacked archive that its release publishes.

Where the parts come from, and their licences: clang, lld and LLVM (Apache 2.0 with the LLVM exception), glibc (LGPL 2.1), gcc's runtime (GPL 3 with the runtime exception), musl (MIT), and zlib, zstd, liblzma, libiconv and libxml2 under their own. Nothing of them is in this repository.
