#!/bin/sh
# What a project of its own would do: a Worker with a file beside it, a native program, and a static one.
set -e
mkdir made && cp page/page.js made/
blood build page --target wasm32-unknown-unknown --emit cdylib --release -o made/page.wasm
blood build tool.main --release -o made/tool
blood build tool.main --release --target x86_64-unknown-linux-musl -o made/tool-static
