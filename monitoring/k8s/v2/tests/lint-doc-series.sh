#!/usr/bin/env bash
# Lints the gaia_*, geodb_* and ranking_* metric names that geodb/RUNBOOK.md and monitoring/README.md tell an
# on-call person to query against the names source registers (allowlist: doc-series-allowlist.txt), then proves
# the lint bites: a misspelt name must fail, a real one must pass. Needs python3. run.sh calls it.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "${here}/../../../.." && pwd)"
allow="${here}/doc-series-allowlist.txt"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
lint="${here}/lint-doc-series.py"

python3 "${lint}" "${root}" "${allow}" "${root}/geodb/RUNBOOK.md" "${root}/monitoring/README.md"

expect_fail() {
  printf '%s\n' "$2" > "${work}/neg.md"
  if python3 "${lint}" "${root}" "${allow}" "${work}/neg.md" > "${work}/neg.out"; then
    echo "doc-series-lint self-test FAIL: $1 was accepted"; cat "${work}/neg.out"; exit 1
  fi
  echo "doc-series-lint self-test ok: $1 rejected"
}
expect_fail "misspelt api series" 'Query `gaia_api_gateway_shadow_totl` first.'
expect_fail "removed geodb series" 'Check `geodb_claim_queued` for backlog.'
expect_fail "stale name in a fenced block" $'```\nrate(geodb_derived_rows_in_use[5m])\n```'
expect_fail "prefix matching nothing" 'See `ranking_nosuchfamily_*`.'
printf 'Query `gaia_api_gateway_shadow_total{field="x"}` and `geodb_derived_rows`.\n' > "${work}/pos.md"
: > "${work}/empty-allow.txt"
python3 "${lint}" "${root}" "${work}/empty-allow.txt" "${work}/pos.md" > /dev/null
echo "doc-series-lint self-test ok: registered series accepted"
