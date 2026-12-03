#!/usr/bin/env bash
# Guards the per-consumer GeoDbFeeder*Stalled alerts in geodb-feeder-alerts.yaml against sibling drift:
# every GeoDbFeeder*Stalled alert except GeoDbFeederStalled must either carry an `unless ... _events_total`
# clause or be listed in feeder-stalled-allowlist.txt, and its `*_consumer_lag` consumer must match both
# the alert name and `*_events_total`. Then proves the lint bites with synthetic rules.
# Needs yq and python3. Run from anywhere; run.sh calls it.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
lint="${here}/feeder-stalled-lint.py"
allow="${here}/feeder-stalled-allowlist.txt"

yq -o=json '[.spec.groups[].rules[] | select(.alert) | {"alert": .alert, "expr": .expr}]' \
  "${here}/../geodb-feeder-alerts.yaml" > "${work}/geodb-feeder-alerts.json"

python3 "${lint}" "${allow}" "${work}/geodb-feeder-alerts.json"

# Negative and positive self-tests on synthetic rules.
: > "${work}/empty-allow.txt"
expect() {
  local verdict="$1" label="$2" allow_file="$3" rules_json="$4"
  printf '%s' "${rules_json}" > "${work}/t.json"
  if python3 "${lint}" "${allow_file}" "${work}/t.json" > "${work}/t.out" 2>&1; then got=pass; else got=fail; fi
  if [[ "${got}" != "${verdict}" ]]; then
    echo "feeder-stalled-lint self-test FAIL: ${label} expected ${verdict}, got ${got}"
    cat "${work}/t.out"
    exit 1
  fi
  echo "feeder-stalled-lint self-test ok: ${label} ${verdict}ed"
}

expect fail "mismatched lag and events consumers" "${work}/empty-allow.txt" \
  '[{"alert":"GeoDbFeederRanksStalled","expr":"sum(geodb_feeder_ranks_consumer_lag) > 0 unless sum(increase(geodb_feeder_vote_events_total[30m])) > 0"}]'

expect fail "missing unless events_total clause" "${work}/empty-allow.txt" \
  '[{"alert":"GeoDbFeederFooStalled","expr":"sum(geodb_feeder_foo_consumer_lag) > 0"}]'

expect fail "lag consumer mismatches alert name" "${work}/empty-allow.txt" \
  '[{"alert":"GeoDbFeederFooStalled","expr":"sum(geodb_feeder_ranks_consumer_lag) > 0 unless sum(increase(geodb_feeder_ranks_events_total[30m])) > 0"}]'

printf 'GeoDbFeederRanksStalled # stale exception that is no longer needed\n' > "${work}/stale-allow.txt"
expect fail "unused allowlist entry" "${work}/stale-allow.txt" \
  '[{"alert":"GeoDbFeederRanksStalled","expr":"sum(geodb_feeder_ranks_consumer_lag) > 0 unless sum(increase(geodb_feeder_ranks_events_total[30m])) > 0"}]'

expect pass "matching lag and events consumers" "${work}/empty-allow.txt" \
  '[{"alert":"GeoDbFeederRanksStalled","expr":"sum(geodb_feeder_ranks_consumer_lag) > 0 unless sum(increase(geodb_feeder_ranks_events_total[30m])) > 0"}]'

expect pass "plural lag with singular events consumer" "${work}/empty-allow.txt" \
  '[{"alert":"GeoDbFeederVotesStalled","expr":"sum(geodb_feeder_votes_consumer_lag) > 0 unless sum(increase(geodb_feeder_vote_events_total[30m])) > 0"}]'

expect pass "plural -ies lag with singular -y events consumer" "${work}/empty-allow.txt" \
  '[{"alert":"GeoDbFeederSpaceEntitiesStalled","expr":"sum(geodb_feeder_space_entities_consumer_lag) > 0 unless sum(increase(geodb_feeder_space_entity_events_total[30m])) > 0"}]'

expect fail "-ies lag with an unrelated -y events consumer" "${work}/empty-allow.txt" \
  '[{"alert":"GeoDbFeederSpaceEntitiesStalled","expr":"sum(geodb_feeder_space_entities_consumer_lag) > 0 unless sum(increase(geodb_feeder_space_policy_events_total[30m])) > 0"}]'

expect pass "GeoDbFeederStalled is exempt" "${work}/empty-allow.txt" \
  '[{"alert":"GeoDbFeederStalled","expr":"sum(geodb_feeder_consumer_lag) > 0"},{"alert":"GeoDbFeederRanksStalled","expr":"sum(geodb_feeder_ranks_consumer_lag) > 0 unless sum(increase(geodb_feeder_ranks_events_total[30m])) > 0"}]'
