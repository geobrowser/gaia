#!/usr/bin/env bash
# Checks that every alert name defined in monitoring/k8s/v2/*.yaml appears in geodb/RUNBOOK.md,
# with a shrinking baseline allowlist in runbook-alerts-allowlist.txt, then proves the check
# bites on synthetic rules and stale allowlist entries. Needs yq and python3.
# Run from anywhere; run.sh calls it.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "${here}/../../../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
lint="${here}/runbook-alerts-lint.py"
allow="${here}/runbook-alerts-allowlist.txt"
runbook="${root}/geodb/RUNBOOK.md"

if [[ ! -f "${runbook}" ]]; then
  echo "runbook-alerts-lint: missing ${runbook}" >&2
  exit 1
fi

shopt -s nullglob
files=()
for r in "${here}"/../*.yaml; do
  name="$(basename "${r}" .yaml)"
  yq -o=json 'select(.kind == "PrometheusRule") | [.spec.groups[]?.rules[]? | select(.alert) | .alert]' "${r}" > "${work}/${name}.json"
  files+=("${work}/${name}.json")
done
if [[ "${#files[@]}" -eq 0 ]]; then
  echo "runbook-alerts-lint: no *.yaml found in ${here}/.." >&2
  exit 1
fi

python3 "${lint}" "${allow}" "${runbook}" "${files[@]}"

# Self-tests on synthetic alert lists and runbook text.
: > "${work}/empty-allow.txt"
printf '## 6. Alerts\n| `ExistingAlert` | documented |\n| `ExistingAlertExtended` | documented |\n' > "${work}/sample-runbook.md"

expect() {
  local verdict="$1" label="$2" allow_file="$3" rb_file="$4" alerts_json="$5"
  printf '%s\n' "${alerts_json}" > "${work}/t.json"
  if python3 "${lint}" "${allow_file}" "${rb_file}" "${work}/t.json" > "${work}/t.out" 2>&1; then
    got=pass
  else
    got=fail
  fi
  if [[ "${got}" != "${verdict}" ]]; then
    echo "runbook-alerts-lint self-test FAIL: ${label} expected ${verdict}, got ${got}" >&2
    cat "${work}/t.out" >&2
    exit 1
  fi
  echo "runbook-alerts-lint self-test ok: ${label} ${verdict}ed"
}

expect fail "scratch undocumented alert" "${work}/empty-allow.txt" "${work}/sample-runbook.md" \
  '["ScratchUndocumentedAlert"]'

expect fail "prefix-only match in runbook" "${work}/empty-allow.txt" "${work}/sample-runbook.md" \
  '["Existing"]'

printf 'ExistingAlert # stale entry already documented in runbook\n' > "${work}/stale-doc-allow.txt"
expect fail "unused allowlist entry (already documented)" "${work}/stale-doc-allow.txt" "${work}/sample-runbook.md" \
  '["ExistingAlert"]'

printf 'RemovedAlert # stale entry for an alert that no longer exists\n' > "${work}/stale-gone-allow.txt"
expect fail "unused allowlist entry (alert removed)" "${work}/stale-gone-allow.txt" "${work}/sample-runbook.md" \
  '["ExistingAlert"]'

expect pass "documented alert" "${work}/empty-allow.txt" "${work}/sample-runbook.md" \
  '["ExistingAlert"]'

printf 'ScratchAllowlistedAlert # baseline exception while runbook row is pending\n' > "${work}/valid-allow.txt"
expect pass "allowlisted undocumented alert" "${work}/valid-allow.txt" "${work}/sample-runbook.md" \
  '["ExistingAlert", "ScratchAllowlistedAlert"]'
