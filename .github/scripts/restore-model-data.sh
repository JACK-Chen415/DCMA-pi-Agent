#!/usr/bin/env bash
set -euo pipefail

# Keep model IDs stable in CI. Refresh the SHA-512 pin with the pi-ai release.
cd packages/ai
version=$(node -p "require('./package.json').version")
archive=$(npm pack "@earendil-works/pi-ai@$version" --ignore-scripts --silent --pack-destination "$RUNNER_TEMP")
archive="$RUNNER_TEMP/$archive"
expected='1T7LAkc/5Bvc0v6w4vAGVdCrli0o/E0pEmYKTnixu95vSFArBjvbhS/G4ZwI0RUePgf0Imcu0VyqlM4EcXxqfw=='
test "$(openssl dgst -sha512 -binary "$archive" | openssl base64 -A)" = "$expected"
snapshot=$(mktemp -d "$RUNNER_TEMP/catalog.XXXXXXXX")
tar -xzf "$archive" -C "$snapshot" --strip-components=4 package/dist/providers/data

# The fork adopted newer provider metadata without changing its SDK version.
# Public fixtures use pi-ai 1.4.0 except kimi-coding and Xiaomi, generated
# by this checkout for its Anthropic adapter and MiMo reasoning protocol.
# Replace entire providers so that retired IDs do not leak into the tests.
jq -s --slurpfile providers ../../.github/fixtures/ci-providers.json \
  'map([.[][]]) | map({key: .[0].provider, value: .}) | from_entries + $providers[0]' \
  "$snapshot"/*.json > "$RUNNER_TEMP/models.all.json"
node scripts/hydrate-model-catalog.ts "$RUNNER_TEMP/models.all.json"
