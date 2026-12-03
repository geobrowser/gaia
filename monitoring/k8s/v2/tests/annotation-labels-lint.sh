#!/usr/bin/env bash
# Fails when an alert annotation interpolates {{ $labels.k }} but the expr aggregates k away (the annotation
# would render empty), with the justified exceptions in annotation-labels-allowlist.txt, then proves the lint
# bites with synthetic rules. Needs yq and python3. Run from anywhere; run.sh calls it.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
lint="${here}/annotation-labels-lint.py"
allow="${here}/annotation-labels-allowlist.txt"

shopt -s nullglob
files=()
for r in "${here}"/../*-alerts.yaml; do
  name="$(basename "${r}" .yaml)"
  yq -o=json '[.spec.groups[].rules[] | select(.alert) | {"alert": .alert, "expr": .expr, "labels": .labels, "annotations": .annotations}]' "${r}" > "${work}/${name}.json"
  files+=("${work}/${name}.json")
done
if [[ "${#files[@]}" -eq 0 ]]; then echo "annotation-labels-lint: no *-alerts.yaml found" >&2; exit 1; fi
python3 "${lint}" "${allow}" "${files[@]}"

# Negative and positive self-tests on synthetic rules.
: > "${work}/empty-allow.txt"
expect() {
  local verdict="$1" label="$2" rule="$3"
  printf '[%s]' "${rule}" > "${work}/t.json"
  if python3 "${lint}" "${work}/empty-allow.txt" "${work}/t.json" > "${work}/t.out" 2>&1; then got=pass; else got=fail; fi
  if [[ "${got}" != "${verdict}" ]]; then
    echo "annotation-labels-lint self-test FAIL: ${label} expected ${verdict}, got ${got}"; cat "${work}/t.out"; exit 1
  fi
  echo "annotation-labels-lint self-test ok: ${label} ${verdict}ed"
}
expect fail "label aggregated away" '{"alert":"T","expr":"sum(rate(x_total[5m])) > 0","annotations":{"summary":"{{ $labels.pod }}"}}'
expect fail "label missing from by list" '{"alert":"T","expr":"max by (service) (up) == 0","annotations":{"summary":"{{ $labels.pod }}"}}'
expect fail "absent keeps only = matchers" '{"alert":"T","expr":"absent(up{job=~\"x.*\"})","annotations":{"summary":"{{ $labels.job }}"}}'
expect pass "label in by list" '{"alert":"T","expr":"max by (pod) (up) == 0","annotations":{"summary":"{{ $labels.pod }}"}}'
expect pass "static rule label" '{"alert":"T","expr":"sum(up) == 0","labels":{"service":"api"},"annotations":{"summary":"{{ $labels.service }}"}}'
expect pass "no aggregation" '{"alert":"T","expr":"up == 0","annotations":{"summary":"{{ $labels.pod }}"}}'
expect pass "label_replace destination" '{"alert":"T","expr":"label_replace(sum by (a) (up), \"service\", \"$1\", \"a\", \"(.*)\") == 0","annotations":{"summary":"{{ $labels.service }}"}}'
