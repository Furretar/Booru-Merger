#!/usr/bin/env bash
# Builds the Chrome (MV3) version into dist/chrome. Load it via chrome://extensions → Load unpacked.
set -euo pipefail
cd "$(dirname "$0")/.."
rm -rf dist/chrome && mkdir -p dist/chrome/icons
cp -r src options dist/chrome/
cp manifest.chrome.json dist/chrome/manifest.json
for s in 48 128; do [ -f icons/icon$s.png ] && cp icons/icon$s.png dist/chrome/icons/; done
[ -f config.local.json ] && cp config.local.json dist/chrome/
echo "built dist/chrome"
