#!/usr/bin/env bash
# Runs promtool over every PrometheusRule that has a tests/<name>.test.yaml next to it, in monitoring/k8s/v2/tests
# and in monitoring/k8s/tests (the rules that live directly in monitoring/k8s).
# promtool reads plain rule files, so the PrometheusRule's spec is extracted with yq first
# (files that also hold a PodMonitor, like gateway-metrics.yaml, keep only their PrometheusRule document).
# check-alerts-have-tests.sh fails when a *-alerts.yaml has no test file (deploy applies them all).
# Finally lint-series.sh checks the geodb_* series, their label keys and the label values geodb-serve-alerts.yaml
# selects against the golden copy (geodb-metrics-golden.txt) and the pinned values (geodb-label-values.txt).
# lint-api-series.sh checks every gaia_api_* name the alert exprs select against the names api/src registers.
# lint-doc-series.sh checks the gaia_/geodb_/ranking_ names geodb/RUNBOOK.md and monitoring/README.md quote against source (allowlist: doc-series-allowlist.txt).
# dashboard-check.sh validates every dashboard ConfigMap found by glob (JSON, promtool-parsed exprs, geodb_ and gaia_api_ series lint).
# workload-lint.sh checks the cronjob/deployment/statefulset/container/PVC/job names the alerts select against the v2 manifests.
# annotation-labels-lint.sh fails an alert whose annotation uses $labels.k that the expr aggregates away.
# feeder-stalled-lint.sh guards the per-consumer GeoDbFeeder*Stalled alerts against sibling drift.
# runbook-alerts-lint.sh checks every alert name in monitoring/k8s/v2 appears in geodb/RUNBOOK.md (with a shrinking allowlist).
# alert-coverage.sh fails when an alert has no alertname: case in its test file and is not in untested-alerts-baseline.txt.
# check-alert-labels.sh checks every alert has a warning|critical severity (baseline: alert-severity-baseline.txt) and summary + description.
# check-runbook-refs.sh checks that every RUNBOOK section an alert cites is a real heading in geodb/RUNBOOK.md.
# lint-for-window.sh flags alerts whose `for` is under half their longest range window (baseline: for-window-baseline.txt).
# alertmanager-routes.sh runs amtool config routes test on alertmanager.config in monitoring/values.yaml (who gets told).
# pod-selector-lint.sh checks every pod=~ regex in the alerts matches its own workload's pods and no sibling's (api-.* vs api-cache).
# Needs promtool (brew install prometheus), amtool (alertmanager release tarball) and yq. Run from anywhere.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
status=0
# Runs every <dir>/*.test.yaml against <dir>/../<name>.yaml. Fails if the dir holds no tests, so an emptied
# or mistyped dir cannot pass silently.
run_dir() {
  local dir="$1" t name found=0
  for t in "${dir}"/*.test.yaml; do
    [[ -e "${t}" ]] || break
    found=1
    name="$(basename "${t}" .test.yaml)"
    yq 'select(.kind == "PrometheusRule") | .spec' "${dir}/../${name}.yaml" > "${work}/${name}.rules.yaml"
    sed "s#__RULES__#${work}/${name}.rules.yaml#" "${t}" > "${work}/${name}.test.yaml"
    promtool check rules "${work}/${name}.rules.yaml"
    promtool test rules "${work}/${name}.test.yaml" || status=1
  done
  if [[ "${found}" -eq 0 ]]; then
    echo "run.sh: no *.test.yaml in ${dir}" >&2
    status=1
  fi
}
# v2/ rules, then the live PrometheusRules one level up (kafka-consumer-lag, hermes-lag, analytics-source).
run_dir "${here}"
run_dir "${here}/../../tests"
"${here}/lint-series.sh" || status=1
"${here}/lint-api-series.sh" || status=1
"${here}/lint-doc-series.sh" || status=1
"${here}/dashboard-check.sh" || status=1
"${here}/workload-lint.sh" || status=1
"${here}/annotation-labels-lint.sh" || status=1
"${here}/feeder-stalled-lint.sh" || status=1
"${here}/runbook-alerts-lint.sh" || status=1
"${here}/pod-selector-lint.sh" || status=1
"${here}/alertmanager-routes.sh" || status=1
"${here}/check-alert-labels.sh" || status=1
"${here}/lint-for-window.sh" || status=1
exit "${status}"
