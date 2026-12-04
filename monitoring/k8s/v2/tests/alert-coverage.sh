#!/usr/bin/env bash
# Fails when an alert in monitoring/k8s/v2/*-alerts.yaml has no `alertname:` case in tests/<same name>.test.yaml
# and is not listed in untested-alerts-baseline.txt ("<rules file>:<Alert>" per line).
# The baseline holds the alerts that were untested when the guard landed. It must only shrink: add tests and
# delete the line. A baseline line whose alert is now tested, or no longer exists, is reported as stale (not a failure,
# so parallel test PRs do not break each other).
# Usage: alert-coverage.sh [rules-dir] [baseline-file]   (defaults: the v2 dir above this one, the checked-in baseline)
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
dir="${1:-${here}/..}"
baseline="${2:-${here}/untested-alerts-baseline.txt}"
untested="$(mktemp)"
trap 'rm -f "${untested}"' EXIT
for f in "${dir}"/*-alerts.yaml; do
  name="$(basename "${f}" .yaml)"
  t="${dir}/tests/${name}.test.yaml"
  tested=""
  if [[ -f "${t}" ]]; then
    tested="$(grep -oE 'alertname: *[A-Za-z0-9_]+' "${t}" | sed -E 's/alertname: *//' | sort -u)"
  fi
  { grep -E '^[[:space:]]*-?[[:space:]]*alert:[[:space:]]*[A-Za-z0-9_]+' "${f}" || true; } \
    | sed -E 's/.*alert:[[:space:]]*//; s/[[:space:]]+$//' | sort -u | while read -r a; do
    if ! grep -qxF "${a}" <<<"${tested}"; then
      echo "${name}.yaml:${a}"
    fi
  done
done | sort -u > "${untested}"

wanted="$(grep -vE '^[[:space:]]*(#|$)' "${baseline}" | sort -u || true)"
status=0
new="$(comm -23 "${untested}" <(printf '%s\n' "${wanted}"))"
if [[ -n "${new}" ]]; then
  echo "alert-coverage: alerts with no alertname: case in their tests/<file>.test.yaml (add a firing and a quiet case):" >&2
  printf '  %s\n' ${new} >&2
  status=1
fi
stale="$(comm -13 "${untested}" <(printf '%s\n' "${wanted}"))"
if [[ -n "${stale}" ]]; then
  echo "alert-coverage: baseline lines now tested or gone, delete them from untested-alerts-baseline.txt:" >&2
  printf '  %s\n' ${stale} >&2
fi
if [[ "${status}" -eq 0 ]]; then
  echo "alert-coverage ok: $(wc -l < "${untested}" | tr -d ' ') baseline-untested, no new untested alerts"
fi
exit "${status}"
