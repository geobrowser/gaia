#!/usr/bin/env bash
# Validates the Grafana dashboard ConfigMaps under monitoring/k8s/v2/ without Grafana:
#   - geodb-serve-dashboard.yaml (geodb-serve-u5.json)
#   - geodb-relations-shadow-dashboard.yaml (geodb-relations-shadow.json)
#   - geodb-gateway-scorecard-dashboard.yaml (geodb-gateway-scorecard.json)
#   - geodb-feeder-dashboard.yaml (geodb-feeder.json)
#   - geodb-search-quality-dashboard.yaml (geodb-search-quality.json)
#   - geodb-gateway-shadow-dashboard.yaml (geodb-gateway-shadow.json)
# Checks that each embedded JSON parses, panel ids are unique, every non-row/non-text panel has a PromQL
# expr that promtool parses (as a throwaway recording rule), any geodb_* series pass lint-series.py, and
# every required series is charted. Then proves the check bites on negative cases.
# Needs yq, jq, promtool and python3. Run from anywhere; run.sh calls it.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
serve_dash="${here}/../geodb-serve-dashboard.yaml"
relations_dash="${here}/../geodb-relations-shadow-dashboard.yaml"
scorecard_dash="${here}/../geodb-gateway-scorecard-dashboard.yaml"
feeder_dash="${here}/../geodb-feeder-dashboard.yaml"
search_quality_dash="${here}/../geodb-search-quality-dashboard.yaml"
gateway_shadow_dash="${here}/../geodb-gateway-shadow-dashboard.yaml"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

serve_required="geodb_store_fold_refused_total geodb_aura_sync_wait_ns_total geodb_store_aura_warm_jobs_total geodb_store_fenced geodb_wire_refused_total geodb_start_phase_seconds geodb_requests_refused_by_reason_total kube_statefulset_status_replicas_ready kube_pod_container_status_restarts_total"
relations_required="gaia_api_gateway_shadow_total gaia_api_gateway_shadow_unsupported_total gaia_api_gateway_shadow_failed_total gaia_api_gateway_shadow_mismatch_total gaia_api_gateway_shadow_geodb_seconds_bucket gaia_api_gateway_shadow_postgres_seconds_bucket relationsConnection"
scorecard_required="gaia_api_gateway_shadow_total gaia_api_gateway_shadow_mismatch_total gaia_api_gateway_shadow_geodb_seconds_bucket gaia_api_gateway_shadow_postgres_seconds_bucket gaia_api_gateway_shadow_search_total"
feeder_required="geodb:feeder_behind_seconds geodb_feeder_serve_up geodb_feeder_consumer_running geodb_feeder_consumer_lag geodb_feeder_last_applied_timestamp_seconds geodb_feeder_membership_consumer_lag geodb_feeder_votes_consumer_lag geodb_feeder_proposal_votes_consumer_lag geodb_feeder_proposal_actions_consumer_lag geodb_feeder_proposal_versions_consumer_lag geodb_feeder_proposal_status_consumer_lag geodb_feeder_subspaces_consumer_lag geodb_feeder_space_voting_settings_consumer_lag geodb_feeder_space_topics_consumer_lag geodb_feeder_space_addresses_consumer_lag geodb_feeder_ranks_consumer_lag geodb_feeder_vote_events_total geodb_feeder_proposal_vote_events_total geodb_feeder_proposal_action_events_total geodb_feeder_proposal_version_events_total geodb_feeder_proposal_status_events_total geodb_feeder_subspace_events_total geodb_feeder_space_voting_settings_events_total geodb_feeder_space_topics_events_total geodb_feeder_space_addresses_events_total geodb_feeder_ranks_events_total geodb_feeder_dead_letters_total geodb_feeder_chunks_total geodb_feeder_applied_block_puts_total geodb_feeder_translate_total deleteRelation-predates-window kube_pod_container_status_restarts_total container_memory_working_set_bytes kube_pod_container_resource_limits"
search_quality_required="gaia_api_gateway_shadow_search_top1_total gaia_api_gateway_shadow_search_total gaia_api_gateway_shadow_total gaia_api_gateway_shadow_search_judged_total gaia_api_gateway_shadow_uncompared_total gaia_api_gateway_shadow_unsupported_total gaia_api_gateway_shadow_skipped_total gaia_api_search_tie_keys_timeout_total gaia_api_gateway_shadow_search_failed_total gaia_api_gateway_shadow_failed_total searchConnection"
gateway_shadow_required="gaia_api_gateway_shadow_total gaia_api_gateway_shadow_failed_total gaia_api_gateway_shadow_mismatch_total gaia_api_geodb_card_shadow_total gaia_api_geodb_row_skipped_total gaia_api_gateway_shadow_unsupported_shape_total gaia_api_gateway_shadow_order_check_skipped_total"

# check_json FILE REQUIRED_TOKENS: prints problems, returns non-zero on any.
check_json() {
  local json="$1" required="$2" dup n=0
  jq -e . "${json}" > /dev/null || { echo "dashboard-check FAIL: not valid JSON"; return 1; }
  dup="$(jq -r '[.panels[].id] | group_by(.) | map(select(length > 1) | .[0]) | .[]' "${json}")"
  [ -z "${dup}" ] || { echo "dashboard-check FAIL: duplicate panel id(s): ${dup}"; return 1; }
  jq -r '.panels[] | select(.type != "row" and .type != "text") | (.targets // [])[] | .expr' "${json}" > "${work}/exprs.txt"
  [ -s "${work}/exprs.txt" ] || { echo "dashboard-check FAIL: no panel targets"; return 1; }
  jq -e '[.panels[] | select(.type != "row" and .type != "text") | select((.targets // []) | length == 0)] | length == 0' "${json}" > /dev/null \
    || { echo "dashboard-check FAIL: a panel has no targets"; return 1; }
  {
    echo "groups:"; echo "  - name: dash"; echo "    rules:"
    while IFS= read -r e; do
      n=$((n + 1))
      # Grafana variables are not PromQL: substitute plain values.
      e="${e//\$__rate_interval/5m}"; e="${e//\$__interval/1m}"; e="${e//\$__range/24h}"
      printf '      - record: dash:q%d\n        expr: %s\n' "${n}" "$(jq -Rn --arg e "${e}" '$e')"
    done < "${work}/exprs.txt"
  } > "${work}/dash.rules.yaml"
  promtool check rules "${work}/dash.rules.yaml" > "${work}/promtool.out" 2>&1 \
    || { echo "dashboard-check FAIL: promtool rejected an expr"; cat "${work}/promtool.out"; return 1; }
  jq -R '{"alert": "dashboard", "expr": .}' "${work}/exprs.txt" | jq -s . > "${work}/series.json"
  python3 "${here}/lint-series.py" "${here}/geodb-metrics-golden.txt" "${here}/geodb-label-values.txt" "${work}/series.json" > "${work}/lint.out" \
    || { cat "${work}/lint.out"; return 1; }
  for s in ${required}; do
    grep -q "${s}" "${work}/exprs.txt" || { echo "dashboard-check FAIL: no panel charts ${s}"; return 1; }
  done
  echo "dashboard-check ($(basename "${json}")): ${n} exprs ok"
}

yq -r '.data["geodb-serve-u5.json"]' "${serve_dash}" > "${work}/geodb-serve-u5.json"
check_json "${work}/geodb-serve-u5.json" "${serve_required}"

yq -r '.data["geodb-relations-shadow.json"]' "${relations_dash}" > "${work}/geodb-relations-shadow.json"
check_json "${work}/geodb-relations-shadow.json" "${relations_required}"

yq -r '.data["geodb-gateway-scorecard.json"]' "${scorecard_dash}" > "${work}/geodb-gateway-scorecard.json"
check_json "${work}/geodb-gateway-scorecard.json" "${scorecard_required}"

yq -r '.data["geodb-feeder.json"]' "${feeder_dash}" > "${work}/geodb-feeder.json"
check_json "${work}/geodb-feeder.json" "${feeder_required}"

yq -r '.data["geodb-search-quality.json"]' "${search_quality_dash}" > "${work}/geodb-search-quality.json"
check_json "${work}/geodb-search-quality.json" "${search_quality_required}"
jq -e '.panels[] | select(.id == 6) | .fieldConfig.defaults.custom.thresholdsStyle.mode == "line" and ([.fieldConfig.defaults.thresholds.steps[].value] | index(60) != null)' "${work}/geodb-search-quality.json" > /dev/null \
  || { echo "dashboard-check FAIL: geodb-search-quality.json missing 60% bar line on top1 panel"; exit 1; }
jq -e '.panels[] | select(.id == 7) | .fieldConfig.defaults.custom.thresholdsStyle.mode == "line" and ([.fieldConfig.defaults.thresholds.steps[].value] | index(95) != null)' "${work}/geodb-search-quality.json" > /dev/null \
  || { echo "dashboard-check FAIL: geodb-search-quality.json missing 95% bar line on compared panel"; exit 1; }

yq -r '.data["geodb-gateway-shadow.json"]' "${gateway_shadow_dash}" > "${work}/geodb-gateway-shadow.json"
check_json "${work}/geodb-gateway-shadow.json" "${gateway_shadow_required}"

expect_fail() {
  local src="$1" required="$2" label="$3" filter="$4"
  jq "${filter}" "${src}" > "${work}/neg.json"
  if check_json "${work}/neg.json" "${required}" > "${work}/neg.out" 2>&1; then
    echo "dashboard-check self-test FAIL: ${label} was accepted"; exit 1
  fi
  echo "dashboard-check self-test ok: ${label} rejected"
}
expect_fail "${work}/geodb-serve-u5.json" "${serve_required}" "unparsable PromQL" '.panels[2].targets[0].expr = "sum(rate(geodb_aura_sync_wait_ns_total[5m])"'
expect_fail "${work}/geodb-serve-u5.json" "${serve_required}" "series not in the golden list" '.panels[2].targets[0].expr = "sum(geodb_no_such_series_total)"'
expect_fail "${work}/geodb-serve-u5.json" "${serve_required}" "duplicate panel id" '.panels[3].id = .panels[2].id'
expect_fail "${work}/geodb-serve-u5.json" "${serve_required}" "U5 series dropped" '.panels |= map(select(.id != 5 and .id != 14))'
expect_fail "${work}/geodb-serve-u5.json" "${serve_required}" "post-roll fenced panels dropped" '.panels |= map(select(.id != 7 and .id != 13))'
expect_fail "${work}/geodb-serve-u5.json" "${serve_required}" "serve open br_* spans panel dropped" '.panels |= map(select(.id != 16))'
expect_fail "${work}/geodb-serve-u5.json" "${serve_required}" "request refusals by reason panel dropped" '.panels |= map(select(.id != 17))'
expect_fail "${work}/geodb-relations-shadow.json" "${relations_required}" "relations shadow unparsable PromQL" '.panels[1].targets[0].expr = "sum(rate(gaia_api_gateway_shadow_total[5m])"'
expect_fail "${work}/geodb-relations-shadow.json" "${relations_required}" "relations shadow latency panel dropped" '.panels |= map(select(.id != 5 and .id != 9))'
expect_fail "${work}/geodb-gateway-scorecard.json" "${scorecard_required}" "scorecard unparsable PromQL" '.panels[1].targets[0].expr = "sum by (field)(increase(gaia_api_gateway_shadow_total[$__range])"'
expect_fail "${work}/geodb-gateway-scorecard.json" "${scorecard_required}" "scorecard duplicate panel id" '.panels[2].id = .panels[1].id'
expect_fail "${work}/geodb-gateway-scorecard.json" "${scorecard_required}" "scorecard latency series dropped" '.panels[1].targets |= map(select(.refId != "D" and .refId != "E" and .refId != "F"))'
expect_fail "${work}/geodb-gateway-scorecard.json" "${scorecard_required}" "scorecard search panel dropped" '.panels |= map(select(.id != 4))'
expect_fail "${work}/geodb-feeder.json" "${feeder_required}" "feeder unparsable PromQL" '.panels[7].targets[0].expr = "max(geodb:feeder_behind_seconds"'
expect_fail "${work}/geodb-feeder.json" "${feeder_required}" "feeder duplicate panel id" '.panels[2].id = .panels[1].id'
expect_fail "${work}/geodb-feeder.json" "${feeder_required}" "feeder behind-Postgres series dropped" '.panels |= map(select(.id != 4 and .id != 8))'
expect_fail "${work}/geodb-feeder.json" "${feeder_required}" "feeder per-consumer lag panel dropped" '.panels |= map(select(.id != 13))'
expect_fail "${work}/geodb-feeder.json" "${feeder_required}" "feeder memory headroom panel dropped" '.panels |= map(select(.id != 19))'
expect_fail "${work}/geodb-search-quality.json" "${search_quality_required}" "search quality unparsable PromQL" '.panels[5].targets[0].expr = "sum(increase(gaia_api_gateway_shadow_search_top1_total[1h])"'
expect_fail "${work}/geodb-search-quality.json" "${search_quality_required}" "search quality duplicate panel id" '.panels[2].id = .panels[1].id'
expect_fail "${work}/geodb-search-quality.json" "${search_quality_required}" "search quality tie-key timeouts panel dropped" '.panels |= map(select(.id != 13))'
expect_fail "${work}/geodb-search-quality.json" "${search_quality_required}" "search quality shadow failed panels dropped" '.panels |= map(select(.id != 14 and .id != 15))'
expect_fail "${work}/geodb-feeder.json" "${feeder_required}" "feeder deleteRelation-predates-window panel dropped" '.panels |= map(select(.id != 21))'
expect_fail "${work}/geodb-gateway-shadow.json" "${gateway_shadow_required}" "gateway shadow unparsable PromQL" '.panels[1].targets[0].expr = "sum by (field) (rate(gaia_api_gateway_shadow_total[5m])"'
expect_fail "${work}/geodb-gateway-shadow.json" "${gateway_shadow_required}" "gateway shadow duplicate panel id" '.panels[2].id = .panels[1].id'
expect_fail "${work}/geodb-gateway-shadow.json" "${gateway_shadow_required}" "gateway shadow skip-counter panels dropped" '.panels |= map(select(.id != 24 and .id != 25 and .id != 26))'
