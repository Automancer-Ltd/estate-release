#!/bin/sh
set -eu

launcher=$(cd "$(dirname "$0")" && pwd)/release
scratch=$(mktemp -d "${TMPDIR:-/tmp}/estate-release-test.XXXXXXXX")
trap 'find "$scratch" -depth -delete' 0
cd "$scratch"
unset RELEASE_MACHINE_REF
export HOME="$scratch/home" ESTATE_RELEASE_TEST_ASSETS="$scratch/assets"
export GITHUB_ACTIONS=false

assets() {
  mkdir -p "assets/$1"
  (
    cd "assets/$1"
    printf 'console.log(JSON.stringify({ref: "%s", args: process.argv.slice(2)}))\n' "$1" > release.mjs
    sha256sum release.mjs > SHA256SUMS
  )
}
expect_run() {
  result=$("$launcher" plan "two words")
  [ "$result" = "{\"ref\":\"$1\",\"args\":[\"plan\",\"two words\"]}" ]
  printf '%s\n' "$2"
}
expect_refusal() {
  code=0
  result=$("$launcher" plan) || code=$?
  [ "$code" -eq 10 ]
  node -e '
    const assert = require("node:assert/strict");
    const [line, reason] = process.argv.slice(1);
    assert.equal(line.split("\n").length, 1);
    const refusal = JSON.parse(line);
    assert.deepEqual(refusal, {
      release: null, project: null, commit: null, state: "refused", failedAt: null,
      reason, retrySafe: false, toLiveMs: null, overCeiling: false, store: "file",
      next: refusal.next
    });
    assert.ok(refusal.next.length);
  ' "$result" "$1"
  printf '%s\n' "$2"
}

# Stand-ins exercise the GitHub transports and provenance check with no network.
mkdir fake-bin
cat > fake-bin/git <<'MOCK'
#!/bin/sh
printf '%s\t%s\n' \
  1111111111111111111111111111111111111111 refs/tags/v1 \
  2222222222222222222222222222222222222222 refs/tags/v1.2.3 \
  1111111111111111111111111111111111111111 'refs/tags/v1.2.3^{}'
MOCK
cat > fake-bin/curl <<'MOCK'
#!/bin/sh
[ "${TEST_TRANSPORT:-}" = public ] || exit 22
while [ "$#" -gt 0 ]; do
  case "$1" in
    https://github.com/Automancer-Ltd/estate-release/releases/download/*)
      asset=${1#*/releases/download/} ;;
    -o) shift; destination=$1 ;;
  esac
  shift
done
cp "$TEST_ASSETS/$asset" "$destination"
MOCK
# The publish workflow attests genuine fixture bundles. Forged ones say so.
cat > fake-bin/gh <<'MOCK'
#!/bin/sh
if [ "$1 $2" = "attestation verify" ]; then
  file=$3
  shift 3
  printf '%s|%s\n' "${GH_TOKEN:-}" "$*" >> "$VERIFY_LOG"
  [ "${TEST_GH_SIGNED_IN:-yes}" = yes ] || exit 4
  ! grep -q forged "$file"
  exit
fi
[ "${TEST_TRANSPORT:-}" = private ] || exit 1
case "$*" in "release download v1.2.3 "*) ;; *) exit 1 ;; esac
while [ "$1" != --dir ]; do shift; done
cp "$TEST_ASSETS/v1.2.3/release.mjs" "$TEST_ASSETS/v1.2.3/SHA256SUMS" "$2/"
MOCK
chmod +x fake-bin/git fake-bin/curl fake-bin/gh
export PATH="$scratch/fake-bin:$PATH" VERIFY_LOG="$scratch/verify.log"
unset GH_TOKEN ESTATE_RELEASE_GH_TOKEN

printf '%s\n' '{"release":{"machine":"v1"}}' > deploy.json
assets v1
assets v1.2.3
assets v1.2.4
printf 'tampered\n' >> assets/v1.2.4/release.mjs
expect_run v1 'Fresh fetch: fixture assets'
[ "$(cat verify.log)" = '|--repo Automancer-Ltd/estate-release --signer-workflow Automancer-Ltd/estate-release/.github/workflows/release.yml --source-ref refs/tags/v1 --deny-self-hosted-runners' ]
printf '%s\n' 'Fresh fetch checks build provenance for the tag'
mv assets/v1 assets/fetched
expect_run v1 'Cached run: local cache'
RELEASE_MACHINE_REF=v1.2.3 expect_run v1.2.3 'Ref override: fixture assets'
RELEASE_MACHINE_REF=v1.2.4 expect_refusal release-hash-mismatch 'Wrong hash: fixture assets'
# A forged bundle can carry a matching SHA256SUMS. Only provenance tells them apart.
assets v1.2.6
printf '// forged\n' >> assets/v1.2.6/release.mjs
(cd assets/v1.2.6 && sha256sum release.mjs > SHA256SUMS)
RELEASE_MACHINE_REF=v1.2.6 expect_refusal release-provenance-unverified 'Forged numbered release: fixture assets'
[ ! -e home/.cache/estate-release/v1.2.6/release.mjs ]
assets v1.2.7
TEST_GH_SIGNED_IN=no RELEASE_MACHINE_REF=v1.2.7 \
  expect_refusal release-provenance-unverified 'Unverifiable release without a GitHub sign-in'
mkdir -p assets/v1.2.8
cat > assets/v1.2.8/release.mjs <<'BUNDLE'
console.log(JSON.stringify({
  launcherToken: process.env.ESTATE_RELEASE_GH_TOKEN ?? null, gh: process.env.GH_TOKEN ?? null,
  launcher: process.env.ESTATE_RELEASE_LAUNCHER ?? null,
}))
BUNDLE
(cd assets/v1.2.8 && sha256sum release.mjs > SHA256SUMS)
: > verify.log
result=$(ESTATE_RELEASE_GH_TOKEN=dummy-token RELEASE_MACHINE_REF=v1.2.8 "$launcher" plan)
[ "$result" = '{"launcherToken":null,"gh":null,"launcher":"2"}' ]
[ "$(cut -d'|' -f1 verify.log)" = dummy-token ]
printf '%s\n' 'Action token reaches the provenance check and not the bundle'
assets v0.3.0
: > verify.log
RELEASE_MACHINE_REF=v0.3.0 expect_refusal release-provenance-unverified 'Legacy release must match its pinned hash'
[ ! -s verify.log ]
ESTATE_RELEASE_TEST_ASSETS=$scratch/offline expect_run v1 'Offline with cache: local cache'
ESTATE_RELEASE_TEST_ASSETS=$scratch/offline RELEASE_MACHINE_REF=v1.2.5 \
  expect_refusal release-assets-unavailable 'Offline without cache: absent fixture assets'
# A bundle cached by an older launcher carries no record that its provenance was checked.
cached=home/.cache/estate-release
mkdir -p "$cached/v1.3.0"
printf 'console.log(JSON.stringify({ref: "unchecked"}))\n' > "$cached/v1.3.0/release.mjs"
ESTATE_RELEASE_TEST_ASSETS=$scratch/offline RELEASE_MACHINE_REF=v1.3.0 \
  expect_refusal release-assets-unavailable 'Unchecked cached bundle from an older launcher is not run'
assets v1.3.0
: > verify.log
RELEASE_MACHINE_REF=v1.3.0 expect_run v1.3.0 'Unchecked cached bundle is fetched and checked again'
grep -q 'refs/tags/v1.3.0' verify.log
# A checked bundle that changes in the cache is not run.
printf '// changed\n' >> "$cached/v1.3.0/release.mjs"
ESTATE_RELEASE_TEST_ASSETS=$scratch/offline RELEASE_MACHINE_REF=v1.3.0 \
  expect_refusal release-assets-unavailable 'Changed cached bundle is not run'
RELEASE_MACHINE_REF=v1.3.0 expect_run v1.3.0 'Changed cached bundle is fetched and checked again'
ESTATE_RELEASE_TEST_ASSETS=$scratch/offline RELEASE_MACHINE_REF=v1.3.0 \
  expect_run v1.3.0 'Checked cached bundle runs offline'

mkdir bad-tools
printf '#!/bin/sh\nexit 1\n' > bad-tools/timeout
printf '#!/bin/sh\nprintf "wrong hash\\n"\n' > bad-tools/sha256sum
chmod +x bad-tools/timeout bad-tools/sha256sum
PATH="$scratch/bad-tools:$PATH" expect_refusal required-tools-missing 'Timeout command fails its probe'
printf '#!/bin/sh\nshift\nexec "$@"\n' > bad-tools/timeout
PATH="$scratch/bad-tools:$PATH" expect_refusal required-tools-missing 'Hash command fails its probe'
rm bad-tools/sha256sum
PATH="$scratch/bad-tools:$PATH" expect_run v1 'Compatible timeout works without GNU metadata'

printf '%s\n' '{"environments":{"staging":{"machine":"v1.2.3"},"production":{"machine":"v1"}}}' > deploy.json
expect_refusal environment-required 'Multiple environments require a selection'
result=$("$launcher" plan --env staging)
[ "$result" = '{"ref":"v1.2.3","args":["plan","--env","staging"]}' ]
release_id=rel_00000000-0000-4000-8000-000000000001
mkdir journal
printf '%s\n' '{"env":"staging"}' > "journal/$release_id.json"
result=$(RELEASE_JOURNAL_DIR=journal "$launcher" resume "$release_id")
[ "$result" = "{\"ref\":\"v1.2.3\",\"args\":[\"resume\",\"$release_id\"]}" ]
printf '%s\n' 'Selected environment and saved release use the matching bundle'
printf '%s\n' '{"release":{"machine":"v1"}}' > deploy.json

export TEST_ASSETS="$ESTATE_RELEASE_TEST_ASSETS" ESTATE_RELEASE_TEST_ASSETS=
HOME="$scratch/public" TEST_TRANSPORT=public expect_run v1.2.3 'Moving tag: simulated public download'
HOME="$scratch/private" TEST_TRANSPORT=private RELEASE_MACHINE_REF=1111111111111111111111111111111111111111 \
  expect_run v1.2.3 'Commit pin: simulated private gh download after curl refusal'
# A cached SHA can run with neither GitHub transport available.
HOME="$scratch/private" TEST_TRANSPORT=offline RELEASE_MACHINE_REF=1111111111111111111111111111111111111111 \
  expect_run v1.2.3 'Commit pin offline: local cache'
# A forged bundle behind the moving tag or a commit pin is refused before it is cached.
mkdir -p forged/v1.2.3
printf '// forged\n' > forged/v1.2.3/release.mjs
(cd forged/v1.2.3 && sha256sum release.mjs > SHA256SUMS)
HOME="$scratch/forged-public" TEST_TRANSPORT=public TEST_ASSETS="$scratch/forged" \
  expect_refusal release-provenance-unverified 'Forged bundle behind v1: simulated public download'
HOME="$scratch/forged-private" TEST_TRANSPORT=private TEST_ASSETS="$scratch/forged" \
  RELEASE_MACHINE_REF=1111111111111111111111111111111111111111 \
  expect_refusal release-provenance-unverified 'Forged bundle behind a commit pin: simulated private download'
[ -z "$(find "$scratch/forged-public" "$scratch/forged-private" -name release.mjs)" ]
