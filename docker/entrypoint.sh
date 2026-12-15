#!/bin/sh
set -eu

workspace_dir="${WORKSPACE_DIR:-/workspace}"
image_checksum_file="/usr/local/share/esxtop-viewer/dependency-manifest.sha256"
install_checksum_file="${workspace_dir}/node_modules/.docker-dependency-manifest.sha256"

cd "${workspace_dir}"

if [ ! -f package.json ] || [ ! -f yarn.lock ]; then
  echo "package.json and yarn.lock must be available in ${workspace_dir}." >&2
  exit 1
fi

if [ "${ESXTOP_CSV_PARSER:-wasm}" = wasm ] && ! (cd wasm-csv && sha256sum --check --status /opt/esxtop-csv/sources.sha256); then
  echo "CSV parser sources changed. Rebuild with: docker compose build workspace dev" >&2
  exit 1
fi

checksum="$(sha256sum package.json yarn.lock | sha256sum)"
workspace_checksum="${checksum%% *}"
image_checksum="$(sed -n '1p' "${image_checksum_file}")"

if [ "${workspace_checksum}" != "${image_checksum}" ]; then
  echo "package.json or yarn.lock changed after the dev-test image was built." >&2
  echo "Rebuild it with: docker compose build workspace dev" >&2
  exit 1
fi

installed_checksum=""
if [ -f "${install_checksum_file}" ]; then
  installed_checksum="$(sed -n '1p' "${install_checksum_file}")"
fi

if [ ! -f node_modules/.yarn-integrity ] || [ "${installed_checksum}" != "${workspace_checksum}" ]; then
  echo "Synchronizing the container dependency volume from yarn.lock..."
  corepack yarn install --frozen-lockfile --ignore-scripts --non-interactive
  printf '%s\n' "${workspace_checksum}" > "${install_checksum_file}"
fi

exec "$@"
