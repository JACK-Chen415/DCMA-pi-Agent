#!/usr/bin/env bash
set -euo pipefail

# Keep model IDs stable in CI. Refresh the SHA-512 pin with the pi-ai release.
cd packages/ai
version=$(node -p "require('./package.json').version")
archive=$(npm pack "@earendil-works/pi-ai@$version" --ignore-scripts --silent --pack-destination "$RUNNER_TEMP")
archive="$RUNNER_TEMP/$archive"
expected='1T7LAkc/5Bvc0v6w4vAGVdCrli0o/E0pEmYKTnixu95vSFArBjvbhS/G4ZwI0RUePgf0Imcu0VyqlM4EcXxqfw=='
test "$(openssl dgst -sha512 -binary "$archive" | openssl base64 -A)" = "$expected"
tar -xzf "$archive" -C src/providers --strip-components=3 package/dist/providers/data
