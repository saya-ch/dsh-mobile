#!/usr/bin/env bash
# Build with the official API 20 CLI, never a repackaged SDK or a saved user cert.
set -euo pipefail

PREPARE_ONLY=0
BUILD_MODE="debug"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --prepare-only)
      PREPARE_ONLY=1
      shift
      ;;
    --build-mode)
      if [[ $# -lt 2 ]]; then
        echo "Missing value for --build-mode (expected debug, release, or both)" >&2
        exit 2
      fi
      BUILD_MODE="$2"
      shift 2
      ;;
    --build-mode=*)
      BUILD_MODE="${1#--build-mode=}"
      shift
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

case "${BUILD_MODE}" in
  debug|release|both)
    ;;
  *)
    echo "Invalid --build-mode value: ${BUILD_MODE} (expected debug, release, or both)" >&2
    exit 2
    ;;
esac

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLI_SHA256="${HARMONY_CLI_SHA256:-e7259a012b0329267af6ac1c6885f3fcd4063c77c84c21999a9bbb5f2ee66e53}"
if [[ ! "${CLI_SHA256}" =~ ^[0-9a-f]{64}$ ]]; then
  echo "HARMONY_CLI_SHA256 must be 64 lowercase hexadecimal characters" >&2
  exit 1
fi

USE_DEFAULT_CLI_DIR=0
if [[ -z "${HARMONY_CLI_DIR:-}" ]]; then
  USE_DEFAULT_CLI_DIR=1
  RAW_CLI_PARENT="${XDG_CACHE_HOME:-${HOME:?Set HOME or HARMONY_CLI_DIR}/.cache}/dsh-mobile-harmony-cli"
else
  RAW_CLI_PARENT="${HARMONY_CLI_DIR}"
fi

verify_owner_and_dir() {
  local target="$1"
  if [[ -L "${target}" ]]; then
    echo "Refusing symlink directory: ${target}" >&2
    exit 1
  fi
  if [[ ! -d "${target}" ]]; then
    echo "Expected directory: ${target}" >&2
    exit 1
  fi
  local owner current_uid
  current_uid="$(id -u)"
  owner="$(stat -c '%u' "${target}")"
  if [[ "${owner}" != "${current_uid}" ]]; then
    echo "Directory ${target} is not owned by uid ${current_uid}" >&2
    exit 1
  fi
}

check_private_dir() {
  local target="$1"
  verify_owner_and_dir "${target}"
  local mode
  mode="$(stat -c '%a' "${target}")"
  if (( (8#${mode} & 8#022) != 0 )); then
    echo "Directory ${target} must not be group- or world-writable (mode ${mode})" >&2
    exit 1
  fi
}

if [[ -L "${RAW_CLI_PARENT}" ]]; then
  echo "Refusing symlink CLI cache directory: ${RAW_CLI_PARENT}" >&2
  exit 1
fi
if [[ ! -e "${RAW_CLI_PARENT}" ]]; then
  (umask 077 && mkdir -p "${RAW_CLI_PARENT}")
fi
verify_owner_and_dir "${RAW_CLI_PARENT}"
if [[ "${USE_DEFAULT_CLI_DIR}" -eq 1 ]]; then
  chmod 0700 "${RAW_CLI_PARENT}"
fi
check_private_dir "${RAW_CLI_PARENT}"

CLI_PARENT="$(cd "${RAW_CLI_PARENT}" && pwd -P)"
check_private_dir "${CLI_PARENT}"

TOOLS="${CLI_PARENT}/command-line-tools"
STAMP="${CLI_PARENT}/.verified-sha256"
if [[ -L "${TOOLS}" ]]; then
  echo "Refusing symlink CLI tools directory: ${TOOLS}" >&2
  exit 1
fi
if [[ -e "${TOOLS}" ]]; then
  check_private_dir "${TOOLS}"
fi
if [[ -L "${STAMP}" ]]; then
  echo "Refusing symlink verification stamp: ${STAMP}" >&2
  exit 1
fi
if [[ -L "${CLI_PARENT}/package.json" ]]; then
  echo "Refusing symlink package marker: ${CLI_PARENT}/package.json" >&2
  exit 1
fi

# A caller may select a cache below this repository. Keep the CLI's CommonJS
# files out of the root package's ESM scope either way.
printf '{"type":"commonjs"}\n' > "${CLI_PARENT}/package.json"

tools_verified() {
  [[ ! -L "${TOOLS}" && -d "${TOOLS}" && -x "${TOOLS}/bin/hvigorw" && -x "${TOOLS}/bin/ohpm" && \
     ! -L "${STAMP}" && -f "${STAMP}" && "$(<"${STAMP}")" == "${CLI_SHA256}" ]]
}

if ! tools_verified; then
  : "${HARMONY_CLI_URL:?Set HARMONY_CLI_URL to the official API 20 command-line-tools URL}"
  command -v curl >/dev/null
  command -v unzip >/dev/null
  command -v sha256sum >/dev/null
  tmp_work="$(mktemp -d "${CLI_PARENT}/.stage.XXXXXX")"
  trap '[[ -n "${tmp_work:-}" ]] && rm -rf "${tmp_work}"' EXIT
  tmp_archive="${tmp_work}/cli.zip"
  curl --proto '=https' --tlsv1.2 --fail --location --retry 3 --output "${tmp_archive}" "${HARMONY_CLI_URL}"
  echo "${CLI_SHA256}  ${tmp_archive}" | sha256sum -c -
  unzip -q "${tmp_archive}" -d "${tmp_work}"
  rm -f "${tmp_archive}"
  staged_tools="${tmp_work}/command-line-tools"
  if [[ -L "${staged_tools}" || ! -d "${staged_tools}" || ! -x "${staged_tools}/bin/hvigorw" || ! -x "${staged_tools}/bin/ohpm" ]]; then
    echo "Extracted CLI archive did not contain executable hvigorw and ohpm binaries" >&2
    exit 1
  fi
  chmod go-w "${staged_tools}"
  rm -f "${STAMP}"
  if [[ -e "${TOOLS}" || -L "${TOOLS}" ]]; then
    mv "${TOOLS}" "${tmp_work}/previous-tools"
  fi
  if ! mv "${staged_tools}" "${TOOLS}"; then
    if [[ -e "${tmp_work}/previous-tools" ]]; then
      mv "${tmp_work}/previous-tools" "${TOOLS}" || true
    fi
    echo "Failed to install verified CLI tools into ${TOOLS}" >&2
    exit 1
  fi
  printf '%s\n' "${CLI_SHA256}" > "${tmp_work}/.verified-sha256"
  mv "${tmp_work}/.verified-sha256" "${STAMP}"
  rm -rf "${tmp_work}"
  tmp_work=""
  trap - EXIT
fi

check_private_dir "${TOOLS}"
if ! tools_verified; then
  echo "Verified CLI tools check failed at ${TOOLS}" >&2
  exit 1
fi

if [[ "${PREPARE_ONLY}" -eq 1 ]]; then
  exit 0
fi

export PATH="${TOOLS}/bin:${PATH}"
java -version
hvigorw -v
ohpm -v
cd "${ROOT}/apps/harmony"
ohpm install --all
(cd entry && ohpm install --all)
hvigorw clean --no-daemon
case "${BUILD_MODE}" in
  debug)
    hvigorw assembleHap --mode module -p product=default -p buildMode=debug --no-daemon
    ;;
  release)
    hvigorw assembleHap --mode module -p product=default -p buildMode=release --no-daemon
    ;;
  both)
    hvigorw assembleHap --mode module -p product=default -p buildMode=debug --no-daemon
    hvigorw assembleHap --mode module -p product=default -p buildMode=release --no-daemon
    ;;
esac
