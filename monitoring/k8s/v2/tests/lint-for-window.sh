#!/usr/bin/env bash
# Runs lint-for-window.py over monitoring/k8s/v2/*-alerts.yaml against for-window-baseline.txt, then self-tests it:
# a scratch alert with for: 1m on a rate over [1h] must be rejected, and a baselined or well-formed one accepted.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
status=0
python3 "${here}/lint-for-window.py" "${here}/.." "${here}/for-window-baseline.txt" || status=1
scratch="$(mktemp -d)"
trap 'rm -rf "${scratch}"' EXIT
mk() { # mk <for> <window>
  cat > "${scratch}/scratch-alerts.yaml" <<YAML
apiVersion: monitoring.coreos.com/v1
kind: PrometheusRule
spec:
  groups:
    - name: scratch
      rules:
        - alert: ScratchFlappy
          expr: rate(up[$2]) > 0
          for: $1
YAML
}
: > "${scratch}/empty.txt"
mk 1m 1h
if python3 "${here}/lint-for-window.py" "${scratch}" "${scratch}/empty.txt" >/dev/null 2>&1; then
  echo "lint-for-window self-test FAILED: for 1m on a 1h window accepted" >&2; status=1
else
  echo "lint-for-window self-test ok: for 1m on a 1h window rejected"
fi
mk 30m 1h
if python3 "${here}/lint-for-window.py" "${scratch}" "${scratch}/empty.txt" >/dev/null 2>&1; then
  echo "lint-for-window self-test ok: for 30m on a 1h window accepted"
else
  echo "lint-for-window self-test FAILED: for 30m on a 1h window rejected" >&2; status=1
fi
exit "${status}"
