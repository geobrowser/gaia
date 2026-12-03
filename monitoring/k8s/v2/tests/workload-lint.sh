#!/usr/bin/env bash
# Checks that the workload names monitoring/k8s/v2/*-alerts.yaml selects (cronjob, deployment, statefulset,
# container, persistentvolumeclaim, job_name) exist in the v2 manifests (*/k8s/v2/*.yaml and */deployment/v2/*.yaml), with the
# justified exceptions in workload-allowlist.txt, then proves the lint bites: a rule naming a CronJob that
# no manifest defines must fail. Needs yq and python3. Run from anywhere; run.sh calls it.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "${here}/../../../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

shopt -s nullglob
manifests=()
for f in "${root}"/*/k8s/v2/*.yaml "${root}"/*/deployment/v2/*.yaml; do
  [[ "${f}" == "${root}/monitoring/"* ]] && continue
  manifests+=("${f}")
done
if [[ "${#manifests[@]}" -eq 0 ]]; then echo "workload-lint: no v2 manifests found under ${root}" >&2; exit 1; fi

# Every doc: its metadata.name, container names (also under a CronJob's jobTemplate), PVC names
# (volumeClaimTemplates name-<sts>-<ordinal>, PersistentVolumeClaim objects, claimName references).
yq -o=json -I0 '.' "${manifests[@]}" | python3 -I "${here}/workload-names.py" > "${work}/names.json"

rules=()
for r in "${here}"/../*-alerts.yaml; do
  name="$(basename "${r}" .yaml)"
  yq -o=json '[.spec.groups[].rules[] | select(.alert) | {"alert": .alert, "expr": .expr}]' "${r}" > "${work}/${name}.json"
  rules+=("${work}/${name}.json")
done

python3 "${here}/workload-lint.py" "${here}/workload-allowlist.txt" "${work}/names.json" "${rules[@]}"

# Negative test: a CronJob no manifest defines must be rejected.
printf '[{"alert":"T","expr":"kube_cronjob_info{cronjob=\\"geodb-no-such-cronjob\\"}"}]' > "${work}/neg.json"
if python3 "${here}/workload-lint.py" "${here}/workload-allowlist.txt" "${work}/names.json" "${rules[@]}" "${work}/neg.json" > "${work}/neg.out"; then
  echo "workload-lint self-test FAIL: unknown cronjob was accepted"; cat "${work}/neg.out"; exit 1
fi
echo "workload-lint self-test ok: unknown cronjob rejected"
