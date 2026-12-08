#!/usr/bin/env bash
# Checks that every positive `pod=~"..."` regex in monitoring/k8s/v2/*-alerts.yaml and *-dashboard.yaml exprs matches pods of its own workload
# and of no sibling workload defined in the v2 manifests (the api-cache bug: `pod=~"api-.*"` also matched the
# api-cache Valkey pod). Pod names are generated offline from the manifests, so CI needs no cluster. Then proves the
# lint bites: the old api-.* form must fail, the fixed form must pass. Needs yq and python3. run.sh calls it.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "${here}/../../../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

shopt -s nullglob
manifests=()
for f in "${root}"/*/k8s/v2/*.yaml "${root}"/*/deployment/v2/*.yaml; do manifests+=("${f}"); done
if [[ "${#manifests[@]}" -eq 0 ]]; then echo "pod-selector-lint: no v2 manifests found under ${root}" >&2; exit 1; fi
yq -o=json -I0 '.' "${manifests[@]}" > "${work}/workloads.jsonl"

rules=()
for r in "${here}"/../*-alerts.yaml; do
  name="$(basename "${r}" .yaml)"
  yq -o=json '[.spec.groups[].rules[] | select(.alert) | {"alert": .alert, "expr": .expr}]' "${r}" > "${work}/${name}.json"
  rules+=("${work}/${name}.json")
done
# Dashboards: every expr in the embedded Grafana JSON (ConfigMap data values), named dashboard:<file>.
for d in "${here}"/../*-dashboard.yaml; do
  name="$(basename "${d}" .yaml)"
  yq -r '.data | to_entries | .[].value' "${d}" \
    | jq -s --arg n "dashboard:${name}" '[.[] | .. | objects | .expr? | strings | select(. != "") | {"alert": $n, "expr": .}]' > "${work}/${name}.json"
  rules+=("${work}/${name}.json")
done
lint=(python3 -I "${here}/pod-selector-lint.py" "${here}/pod-selector-allowlist.txt" "${work}/workloads.jsonl")
"${lint[@]}" "${rules[@]}"

# Negative test: pod=~"api-.*" also matches the api-cache pod, so it must fail.
printf '[{"alert":"T","expr":"sum(kube_pod_status_ready{namespace=\\"gaia\\", pod=~\\"api-.*\\"})"}]' > "${work}/neg.json"
if "${lint[@]}" "${work}/neg.json" > "${work}/neg.out"; then
  echo "pod-selector-lint self-test FAIL: pod=~\"api-.*\" was accepted"; cat "${work}/neg.out"; exit 1
fi
grep -q "api-cache" "${work}/neg.out" || { echo "pod-selector-lint self-test FAIL: rejected without naming api-cache"; cat "${work}/neg.out"; exit 1; }
echo "pod-selector-lint self-test ok: pod=~\"api-.*\" rejected (matches api-cache)"
# Positive test: the fixed form passes.
printf '[{"alert":"T","expr":"sum(kube_pod_status_ready{pod=~\\"api-[a-z0-9]+-[a-z0-9]{5}\\", pod!~\\"api-cache-.*\\"})"}]' > "${work}/pos.json"
"${lint[@]}" "${work}/pos.json" > /dev/null
echo "pod-selector-lint self-test ok: fixed api selector accepted"
# Dashboard negative test: a loose pod=~"geodb-.*" in a dashboard expr matches geodb-feeder and geodb-0.
printf '[{"alert":"dashboard:T","expr":"sum(kube_pod_container_status_restarts_total{namespace=\\"gaia\\", pod=~\\"geodb-.*\\"})"}]' > "${work}/dneg.json"
if "${lint[@]}" "${work}/dneg.json" > "${work}/dneg.out"; then
  echo "pod-selector-lint self-test FAIL: dashboard pod=~\"geodb-.*\" was accepted"; cat "${work}/dneg.out"; exit 1
fi
grep -q "geodb-feeder" "${work}/dneg.out" || { echo "pod-selector-lint self-test FAIL: dashboard selector rejected without naming geodb-feeder"; cat "${work}/dneg.out"; exit 1; }
echo "pod-selector-lint self-test ok: dashboard pod=~\"geodb-.*\" rejected (matches geodb-feeder)"
