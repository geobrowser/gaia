#!/usr/bin/env bash
# Runs promtool over every PrometheusRule that has a tests/<name>.test.yaml next to it.
# promtool reads plain rule files, so the PrometheusRule's spec is extracted with yq first
# (files that also hold a PodMonitor, like gateway-metrics.yaml, keep only their PrometheusRule document).
# check-alerts-have-tests.sh fails when a *-alerts.yaml has no test file (deploy applies them all).
# Finally lint-series.sh checks the geodb_* series, their label keys and the label values geodb-serve-alerts.yaml
# selects against the golden copy (geodb-metrics-golden.txt) and the pinned values (geodb-label-values.txt).
# dashboard-check.sh validates geodb-serve-dashboard.yaml and geodb-relations-shadow-dashboard.yaml (JSON, promtool-parsed exprs, series lint).
# check-alert-labels.sh checks every alert has a warning|critical severity (baseline: alert-severity-baseline.txt) and summary + description.
# Needs promtool (brew install prometheus) and yq. Run from anywhere.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
status=0
for t in "${here}"/*.test.yaml; do
  name="$(basename "${t}" .test.yaml)"
  yq 'select(.kind == "PrometheusRule") | .spec' "${here}/../${name}.yaml" > "${work}/${name}.rules.yaml"
  sed "s#__RULES__#${work}/${name}.rules.yaml#" "${t}" > "${work}/${name}.test.yaml"
  promtool check rules "${work}/${name}.rules.yaml"
  promtool test rules "${work}/${name}.test.yaml" || status=1
done
"${here}/check-alerts-have-tests.sh" || status=1
"${here}/lint-series.sh" || status=1
"${here}/dashboard-check.sh" || status=1
"${here}/check-alert-labels.sh" || status=1
exit "${status}"
