#!/usr/bin/env bash
# Every alert in monitoring/k8s/v2/*-alerts.yaml needs a severity label in {warning, critical} and non-empty
# summary and description annotations. Alerts that deliberately use another severity (today: info) are listed
# in tests/alert-severity-baseline.txt as "<alertname> <severity>"; the list only shrinks.
# Usage: check-alert-labels.sh [alerts-dir] [baseline-file]   (defaults: the repo's v2 dir and this dir's baseline)
# Needs yq.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
alerts_dir="${1:-${here}/..}"
baseline="${2:-${here}/alert-severity-baseline.txt}"
status=0
for f in "${alerts_dir}"/*-alerts.yaml; do
  [ -e "${f}" ] || continue
  while IFS=$'\t' read -r name sev summary desc; do
    [ -n "${name}" ] || continue
    if [ "${sev}" != "warning" ] && [ "${sev}" != "critical" ]; then
      if [ -f "${baseline}" ] && grep -qxF "${name} ${sev}" <(grep -v '^[[:space:]]*#' "${baseline}"); then
        :
      else
        echo "check-alert-labels: $(basename "${f}"): ${name} has severity '${sev}' (want warning|critical, or a baseline line '${name} ${sev}')" >&2
        status=1
      fi
    fi
    if [ -z "${summary}" ]; then
      echo "check-alert-labels: $(basename "${f}"): ${name} has no summary annotation" >&2
      status=1
    fi
    if [ -z "${desc}" ]; then
      echo "check-alert-labels: $(basename "${f}"): ${name} has no description annotation" >&2
      status=1
    fi
  done < <(yq -r 'select(.kind == "PrometheusRule") | .spec.groups[].rules[] | select(.alert) | [.alert, (.labels.severity // ""), (.annotations.summary // ""), (.annotations.description // "")] | @tsv' "${f}")
done
[ "${status}" -eq 0 ] && echo "check-alert-labels ok"
# Self-test: a scratch alert with no severity and no annotations must be rejected.
if [ "${1:-}" = "" ]; then
  scratch="$(mktemp -d)"
  trap 'rm -rf "${scratch}"' EXIT
  cat > "${scratch}/scratch-alerts.yaml" <<'YAML'
apiVersion: monitoring.coreos.com/v1
kind: PrometheusRule
spec:
  groups:
    - name: scratch
      rules:
        - alert: ScratchNoSeverity
          expr: up == 0
YAML
  if "${BASH_SOURCE[0]}" "${scratch}" "${scratch}/none.txt" >/dev/null 2>&1; then
    echo "check-alert-labels self-test FAILED: alert without severity accepted" >&2
    status=1
  else
    echo "check-alert-labels self-test ok: alert without severity rejected"
  fi
fi
exit "${status}"
