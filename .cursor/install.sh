#!/usr/bin/env bash
set -euo pipefail

export PATH="/usr/local/bin:${PATH}"

# The minimum Node version: keep in step with .nvmrc and package.json engines.
NODE_VERSION="24.15.0"
# sha256 of node-v${NODE_VERSION}-linux-x64.tar.xz, from https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt.
# Update both lines together.
NODE_SHA256="472655581fb851559730c48763e0c9d3bc25975c59d518003fc0849d3e4ba0f6"
need_node=0
if ! command -v node >/dev/null 2>&1; then
  need_node=1
else
  # Any 24.x at or above NODE_VERSION passes package.json engines; anything else is replaced.
  if ! node -e '
    const [ma, mi, pa] = process.versions.node.split(".").map(Number);
    const [wa, wi, wp] = process.argv[1].split(".").map(Number);
    process.exit(ma === wa && (mi > wi || (mi === wi && pa >= wp)) ? 0 : 1);
  ' "$NODE_VERSION"; then
    need_node=1
  fi
fi

if [[ "$need_node" -eq 1 ]]; then
  tarball="$(mktemp)"
  trap 'rm -f "$tarball"' EXIT
  curl --proto '=https' --tlsv1.2 -fsSL -o "$tarball" \
    "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz"
  echo "${NODE_SHA256}  ${tarball}" | sha256sum -c -
  sudo tar -xJf "$tarball" -C /usr/local --strip-components=1 --no-same-owner
fi

node -v
npm -v

cd /workspace
npm ci --ignore-scripts
