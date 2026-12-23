#!/usr/bin/env bash
# Build with the official API 20 CLI, never a repackaged SDK or a saved user cert.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLI_PARENT="${HARMONY_CLI_DIR:-${TMPDIR:-/tmp}/dsh-harmony-cli}"
CLI_SHA256="${HARMONY_CLI_SHA256:-e7259a012b0329267af6ac1c6885f3fcd4063c77c84c21999a9bbb5f2ee66e53}"
ARCHIVE="${CLI_PARENT}/commandline-tools-linux-x64-6.0.0.878.zip"
TOOLS="${CLI_PARENT}/command-line-tools"
mkdir -p "${CLI_PARENT}"
# A caller may select a cache below this repository. Keep the CLI's CommonJS
# files out of the root package's ESM scope either way.
printf '{"type":"commonjs"}\n' > "${CLI_PARENT}/package.json"

if [[ ! -x "${TOOLS}/bin/hvigorw" ]]; then
  : "${HARMONY_CLI_URL:?Set HARMONY_CLI_URL to the official API 20 command-line-tools URL}"
  command -v curl >/dev/null
  command -v unzip >/dev/null
  command -v sha256sum >/dev/null
  curl --fail --location --retry 3 --output "${ARCHIVE}" "${HARMONY_CLI_URL}"
  echo "${CLI_SHA256}  ${ARCHIVE}" | sha256sum -c -
  unzip -q "${ARCHIVE}" -d "${CLI_PARENT}"
fi

export PATH="${TOOLS}/bin:${PATH}"
java -version
hvigorw -v
ohpm -v
cd "${ROOT}/apps/harmony"
ohpm install --all
(cd entry && ohpm install --all)
hvigorw clean --no-daemon
hvigorw assembleHap --mode module -p product=default -p buildMode=debug --no-daemon
