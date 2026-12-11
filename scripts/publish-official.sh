#!/usr/bin/env bash
# ==============================================================================
# Publish the classic SSLZ to the official Microsoft repository clone.
#
# Usage: scripts/publish-official.sh <official-clone-dir> [--date YYYY-MM-DD] [--skip-validate]
#
# Reads .github/official-publish.json. Refuses to run unless the target is a
# clean clone of the official repository and this repository has no uncommitted
# changes. Works on branch sync/<date> in the target, keeps official-only blocks,
# strips agent-only blocks, rewrites personal URLs, updates
# .github/migration-provenance.json, prints the classic workflow diff for manual
# review, runs the validation steps and commits. It never pushes.
# ==============================================================================
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec node "${SCRIPT_DIR}/publish-official.mjs" "$@"
