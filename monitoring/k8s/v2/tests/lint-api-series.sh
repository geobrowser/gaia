#!/usr/bin/env bash
# Lints the gaia_api_* series that every PrometheusRule under monitoring/k8s selects against the names api/src
# registers, then proves the lint bites: a rule naming a misspelt series must fail.
# Needs yq and python3. Run from anywhere; run.sh calls it.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
src="${here}/../../../../api/src"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

files=()
n=0
for f in "${here}"/../*-alerts.yaml "${here}"/../../*-alerts.yaml; do
  [[ -e "${f}" ]] || continue
  n=$((n + 1))
  yq -o=json 'select(.kind == "PrometheusRule") | [.spec.groups[].rules[] | {"alert": .alert, "record": .record, "expr": .expr}]' "${f}" > "${work}/r${n}.json"
  files+=("${work}/r${n}.json")
done
[[ "${n}" -gt 0 ]] || { echo "lint-api-series.sh: no *-alerts.yaml found" >&2; exit 1; }
python3 "${here}/lint-api-series.py" "${src}" "${files[@]}"

expect_fail() {
  printf '[{"alert":"T","expr":"%s"}]' "$2" > "${work}/neg.json"
  if python3 "${here}/lint-api-series.py" "${src}" "${work}/neg.json" > "${work}/neg.out"; then
    echo "api-series-lint self-test FAIL: $1 was accepted"; cat "${work}/neg.out"; exit 1
  fi
  echo "api-series-lint self-test ok: $1 rejected"
}
expect_fail "misspelt series" 'sum(rate(gaia_api_gateway_shadow_totl{field=\"search\"}[5m]))'
expect_fail "misspelt histogram" 'histogram_quantile(0.99, sum by (le) (rate(gaia_api_no_such_seconds_bucket[5m])))'
printf '[{"alert":"T","expr":"sum(rate(gaia_api_gateway_shadow_total[5m]))"}]' > "${work}/pos.json"
python3 "${here}/lint-api-series.py" "${src}" "${work}/pos.json" > /dev/null
echo "api-series-lint self-test ok: a registered series accepted"
