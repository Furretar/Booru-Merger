#!/usr/bin/env bash
# Writes config.local.json (git-ignored) with Gelbooru credentials from the NixOS secrets, so the
# extension starts with them filled in. Don't publish a build that contains this file.
set -euo pipefail
cd "$(dirname "$0")/.."
key=$(jq -r '.extractor.gelbooru["api-key"] // empty' /var/lib/secrets/gallery-dl.json)
uid=$(grep -oP 'gelbooru\.userId\s*=\s*"\K[0-9]+' /etc/nixos/variables.nix)
[ -n "$key" ] && [ -n "$uid" ] || { echo "gelbooru credentials not found" >&2; exit 1; }
umask 077
jq -n --arg k "$key" --arg u "$uid" '{gelApiKey: $k, gelUserId: $u}' > config.local.json
echo "wrote config.local.json (user $uid)"
