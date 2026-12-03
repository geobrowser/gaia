#!/usr/bin/env bash
# Every monitoring/k8s/v2/*-alerts.yaml is applied by deploy-monitoring-rules.yml, but run.sh only walks the
# tests/*.test.yaml files, so an alerts file with no test file would ship untested without any failure.
# This check fails for any alerts file that has no tests/<name>.test.yaml, unless its basename is listed in
# tests/alerts-without-tests.txt (one per line, # comments allowed). The list is empty on purpose: add a name
# only with a reason on the line above it.
# Usage: check-alerts-have-tests.sh [alerts-dir] [tests-dir]   (defaults: the repo's v2 dir and this dir)
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
alerts_dir="${1:-${here}/..}"
tests_dir="${2:-${here}}"
allow="${tests_dir}/alerts-without-tests.txt"
status=0
for f in "${alerts_dir}"/*-alerts.yaml; do
  [ -e "${f}" ] || continue
  name="$(basename "${f}" .yaml)"
  [ -f "${tests_dir}/${name}.test.yaml" ] && continue
  if [ -f "${allow}" ] && grep -qxF "${name}" <(grep -v '^[[:space:]]*#' "${allow}"); then
    continue
  fi
  echo "check-alerts-have-tests: ${name}.yaml has no tests/${name}.test.yaml (and is not in alerts-without-tests.txt)" >&2
  status=1
done
[ "${status}" -eq 0 ] && echo "check-alerts-have-tests ok"
# Self-test: a scratch alerts file with no test file must be rejected.
if [ "${1:-}" = "" ]; then
  scratch="$(mktemp -d)"
  trap 'rm -rf "${scratch}"' EXIT
  : > "${scratch}/scratch-alerts.yaml"
  if "${BASH_SOURCE[0]}" "${scratch}" "${scratch}" >/dev/null 2>&1; then
    echo "check-alerts-have-tests self-test FAILED: untested alerts file accepted" >&2
    status=1
  else
    echo "check-alerts-have-tests self-test ok: untested alerts file rejected"
  fi
fi
exit "${status}"
