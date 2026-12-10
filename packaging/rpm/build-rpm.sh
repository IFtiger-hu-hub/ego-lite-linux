#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
SPEC_FILE="$SCRIPT_DIR/ego-lite-linux.spec"
OUT_DIR="$REPO_ROOT/dist-rpm"

command -v node >/dev/null 2>&1 || { echo "error: node not found" >&2; exit 1; }
command -v npm >/dev/null 2>&1 || { echo "error: npm not found" >&2; exit 1; }
command -v rpmbuild >/dev/null 2>&1 || { echo "error: rpmbuild not found (install rpm-build)" >&2; exit 1; }

VERSION="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version)' "$REPO_ROOT/package/ego-linux-host/package.json")"

echo "Building ego-browser and ego-linux-host (version $VERSION) ..."
(
  cd "$REPO_ROOT/package/ego-browser"
  CI=true npm ci
  npm run build
)
(
  cd "$REPO_ROOT/package/ego-linux-host"
  CI=true npm ci
  npm run build
)

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/ego-rpmbuild.XXXXXX")"
trap 'rm -rf "$WORK_DIR"' EXIT

TOPDIR="$WORK_DIR/rpmbuild"
PAYLOAD="$TOPDIR/SOURCES/payload"
mkdir -p "$TOPDIR/BUILD" "$TOPDIR/BUILDROOT" "$TOPDIR/RPMS" "$TOPDIR/SOURCES" "$TOPDIR/SPECS" "$TOPDIR/SRPMS"
mkdir -p "$PAYLOAD/package/ego-browser" "$PAYLOAD/package/ego-linux-host" "$PAYLOAD/skills"

# Stage ego-browser runtime + production deps
cp -a \
  "$REPO_ROOT/package/ego-browser/package.json" \
  "$REPO_ROOT/package/ego-browser/package-lock.json" \
  "$REPO_ROOT/package/ego-browser/dist" \
  "$PAYLOAD/package/ego-browser/"
(
  cd "$PAYLOAD/package/ego-browser"
  CI=true npm ci --omit=dev --ignore-scripts
)

# Stage ego-linux-host runtime + production deps (strip test artifacts)
cp -a \
  "$REPO_ROOT/package/ego-linux-host/package.json" \
  "$REPO_ROOT/package/ego-linux-host/package-lock.json" \
  "$REPO_ROOT/package/ego-linux-host/bin" \
  "$REPO_ROOT/package/ego-linux-host/dist" \
  "$PAYLOAD/package/ego-linux-host/"
find "$PAYLOAD/package/ego-linux-host/dist" \( -name "*.test.js" -o -name "*.test.js.map" \) -delete
rm -rf "$PAYLOAD/package/ego-linux-host/dist/fixtures"
chmod +x \
  "$PAYLOAD/package/ego-linux-host/bin/ego-browser.mjs" \
  "$PAYLOAD/package/ego-linux-host/bin/ego-linux-hostd.mjs"
(
  cd "$PAYLOAD/package/ego-linux-host"
  CI=true npm ci --omit=dev --ignore-scripts
)

# Stage skill workspace & metadata
cp -a "$REPO_ROOT/skills/ego-browser" "$PAYLOAD/skills/ego-browser"
cp -a "$REPO_ROOT/LICENSE" "$REPO_ROOT/README.md" "$PAYLOAD/"

# Sanity-check staged runtime before packing
node "$PAYLOAD/package/ego-linux-host/bin/ego-browser.mjs" --help >/dev/null

echo "Building RPM package ..."
rpmbuild -bb \
  --define "_topdir $TOPDIR" \
  --define "_ego_version $VERSION" \
  "$SPEC_FILE"

mkdir -p "$OUT_DIR"
find "$TOPDIR/RPMS" -type f -name "*.rpm" -exec cp -v {} "$OUT_DIR/" \;

BUILT_RPM="$(find "$OUT_DIR" -maxdepth 1 -type f -name "ego-lite-linux-${VERSION}-*.rpm" | head -n 1)"
if [ -n "$BUILT_RPM" ]; then
  echo ""
  echo "RPM ready: $BUILT_RPM"
  echo "Install on openSUSE Tumbleweed with:"
  echo "  sudo zypper --no-gpg-checks in -y \"$BUILT_RPM\""
fi
