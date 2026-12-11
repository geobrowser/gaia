#!/usr/bin/env bash
# Validates every Grafana dashboard ConfigMap (monitoring/k8s/v2/*-dashboard.yaml and
# monitoring/k8s/*-dashboard.yaml, found by glob) without Grafana. Dashboards with a required-series list
# below also get the "this series is charted" check; the rest get the generic checks only. A dashboard
# ConfigMap with no embedded JSON fails. The known ones:
#   - geodb-serve-dashboard.yaml (geodb-serve-u5.json)
#   - geodb-relations-shadow-dashboard.yaml (geodb-relations-shadow.json)
#   - geodb-gateway-scorecard-dashboard.yaml (geodb-gateway-scorecard.json)
#   - geodb-feeder-dashboard.yaml (geodb-feeder.json)
#   - geodb-search-quality-dashboard.yaml (geodb-search-quality.json)
# Checks that each embedded JSON parses, panel ids are unique, every non-row/non-text panel has a PromQL
# expr that promtool parses (as a throwaway recording rule), any geodb_* series pass lint-series.py, and
# every required series is charted. gaia_api_* series must be names api/src registers (lint-api-series.py). Then proves the check bites on negative cases.
# Needs yq, jq, promtool and python3. Run from anywhere; run.sh calls it.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
gateway_shadow_required="gaia_api_gateway_shadow_total gaia_api_gateway_shadow_failed_total gaia_api_gateway_shadow_mismatch_total gaia_api_geodb_card_shadow_total gaia_api_geodb_row_skipped_total gaia_api_gateway_shadow_unsupported_shape_total gaia_api_gateway_shadow_order_check_skipped_total geodb_consumer_position_shadow_total geodb_consumer_position_writes_total geodb_consumer_position_write_errors_total gaia_api_gateway_shadow_stage_seconds_bucket gaia_api_gateway_shadow_would_be_read_budget_total gaia_api_gateway_shadow_feeder_lag_would_uncompare_total gaia_api_gateway_spaces_shadow_feeder_lag_would_uncompare_total"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

serve_required="geodb_store_fold_refused_total geodb_aura_sync_wait_ns_total geodb_store_aura_warm_jobs_total geodb_store_fenced geodb_wire_refused_total geodb_start_phase_seconds geodb_requests_refused_by_reason_total geodb_search_stage_duration_us{ quantile=\"0.500\" quantile=\"0.990\" geodb_search_stage_duration_us_sum geodb_search_stage_duration_us_count geodb_requests_parked_by_cause_total geodb_worker_queue_wait_seconds_total kube_statefulset_status_replicas_ready kube_pod_container_status_restarts_total geodb:read_source_last_flip_timestamp_seconds geodb:read_source_roll_freeze_active gaia_api_gateway_read_source_auto_revert_total"
relations_required="gaia_api_gateway_shadow_total gaia_api_gateway_shadow_unsupported_total gaia_api_gateway_shadow_failed_total gaia_api_gateway_shadow_mismatch_total gaia_api_gateway_shadow_geodb_seconds_bucket gaia_api_gateway_shadow_postgres_seconds_bucket relationsConnection"
scorecard_required="gaia_api_gateway_shadow_total gaia_api_gateway_shadow_mismatch_total gaia_api_gateway_shadow_geodb_seconds_bucket gaia_api_gateway_shadow_stage_seconds_bucket gaia_api_gateway_shadow_postgres_seconds_bucket gaia_api_gateway_shadow_search_total geodb:read_source_last_flip_timestamp_seconds"
feeder_required="geodb:feeder_behind_seconds geodb_feeder_serve_up geodb_feeder_consumer_running geodb_feeder_consumer_lag geodb_feeder_last_applied_timestamp_seconds geodb_feeder_membership_consumer_lag geodb_feeder_votes_consumer_lag geodb_feeder_proposal_votes_consumer_lag geodb_feeder_proposal_actions_consumer_lag geodb_feeder_proposal_versions_consumer_lag geodb_feeder_proposal_status_consumer_lag geodb_feeder_subspaces_consumer_lag geodb_feeder_space_voting_settings_consumer_lag geodb_feeder_space_topics_consumer_lag geodb_feeder_space_addresses_consumer_lag geodb_feeder_ranks_consumer_lag geodb_feeder_vote_events_total geodb_feeder_proposal_vote_events_total geodb_feeder_proposal_action_events_total geodb_feeder_proposal_version_events_total geodb_feeder_proposal_status_events_total geodb_feeder_subspace_events_total geodb_feeder_space_voting_settings_events_total geodb_feeder_space_topics_events_total geodb_feeder_space_addresses_events_total geodb_feeder_ranks_events_total geodb_feeder_dead_letters_total geodb_feeder_chunks_total geodb_feeder_applied_block_puts_total geodb_feeder_translate_total deleteRelation-predates-window kube_pod_container_status_restarts_total container_memory_working_set_bytes kube_pod_container_resource_limits"
search_quality_required="gaia_api_gateway_shadow_search_top1_total gaia_api_gateway_shadow_search_total gaia_api_gateway_shadow_total gaia_api_gateway_shadow_search_judged_total gaia_api_gateway_shadow_uncompared_total gaia_api_gateway_shadow_unsupported_total gaia_api_gateway_shadow_skipped_total gaia_api_search_tie_keys_timeout_total gaia_api_gateway_shadow_search_failed_total gaia_api_gateway_shadow_failed_total gaia_api_gateway_shadow_search_overlap_total gaia_api_gateway_shadow_search_results_total gaia_api_gateway_shadow_search_type_filter_total gaia_api_gateway_shadow_search_type_filter_seconds_bucket gaia_api_gateway_shadow_search_type_filter_hits_bucket searchConnection"

# required_for KEY: the required-series list for a dashboard's JSON key, empty for the rest.
required_for() {
  case "$1" in
    geodb-serve-u5.json) echo "${serve_required}" ;;
    geodb-relations-shadow.json) echo "${relations_required}" ;;
    geodb-gateway-scorecard.json) echo "${scorecard_required}" ;;
    geodb-feeder.json) echo "${feeder_required}" ;;
    geodb-search-quality.json) echo "${search_quality_required}" ;;
    geodb-gateway-shadow.json) echo "${gateway_shadow_required}" ;;
    *) echo "" ;;
  esac
}

# check_json FILE REQUIRED_TOKENS: prints problems, returns non-zero on any.
check_json() {
  local json="$1" required="$2" dup n=0
  jq -e . "${json}" > /dev/null || { echo "dashboard-check FAIL: not valid JSON"; return 1; }
  dup="$(jq -r '[.panels[].id] | group_by(.) | map(select(length > 1) | .[0]) | .[]' "${json}")"
  [ -z "${dup}" ] || { echo "dashboard-check FAIL: duplicate panel id(s): ${dup}"; return 1; }
  jq -r '(.panels[] | select(.type != "row" and .type != "text") | (.targets // [])[] | .expr), ((.annotations.list // [])[] | select(.expr != null and .expr != "") | .expr)' "${json}" > "${work}/exprs.txt"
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
  # Label values (an envoy cluster name like ".*gaia_api_3000") are not series: blank the quoted strings first.
  jq '[.[] | .expr |= gsub("\"[^\"]*\""; "\"\"")]' "${work}/series.json" > "${work}/series-noval.json"
  python3 "${here}/lint-api-series.py" "${here}/../../../../api/src" "${work}/series-noval.json" > "${work}/apilint.out" \
    || { echo "dashboard-check FAIL: gaia_api_ series not registered in api/src"; cat "${work}/apilint.out"; return 1; }
  # Pods older than gaia#2423 emit the stage-seconds histogram with no shape label on space/spaces: every
  # expr reading it (except stage="geodb_read", which has no shape) must relabel an empty shape to "unlabelled" so the old series stay visible but labelled.
  if grep 'gaia_api_gateway_shadow_stage_seconds_' "${work}/exprs.txt" | grep -v 'stage="geodb_read"' | grep -v 'label_replace(.*"shape", *"unlabelled", *"shape", *"^\$")' > "${work}/stage.out"; then
    echo "dashboard-check FAIL: stage_seconds expr does not label a missing shape as unlabelled:"; cat "${work}/stage.out"; return 1
  fi
  for s in ${required}; do
    grep -q "${s}" "${work}/exprs.txt" || { echo "dashboard-check FAIL: no panel charts ${s}"; return 1; }
  done
  echo "dashboard-check ($(basename "${json}")): ${n} exprs ok"
}

# Every dashboard ConfigMap by glob; each data key is one dashboard JSON.
ndash=0
for f in "${here}"/../*-dashboard.yaml "${here}"/../../*-dashboard.yaml; do
  [ -e "${f}" ] || continue
  keys="$(yq -r '.data | keys | .[]' "${f}")"
  [ -n "${keys}" ] || { echo "dashboard-check FAIL: $(basename "${f}") has no embedded dashboard JSON"; exit 1; }
  for key in ${keys}; do
    ndash=$((ndash + 1))
    yq -r ".data[\"${key}\"]" "${f}" > "${work}/${key}"
    check_json "${work}/${key}" "$(required_for "${key}")"
  done
done
[ "${ndash}" -ge 5 ] || { echo "dashboard-check FAIL: only ${ndash} dashboards found by glob"; exit 1; }
echo "dashboard-check: ${ndash} dashboards covered by glob"

jq -e '.panels[] | select(.id == 6) | .fieldConfig.defaults.custom.thresholdsStyle.mode == "line" and ([.fieldConfig.defaults.thresholds.steps[].value] | index(60) != null)' "${work}/geodb-search-quality.json" > /dev/null \
  || { echo "dashboard-check FAIL: geodb-search-quality.json missing 60% bar line on top1 panel"; exit 1; }
jq -e '.panels[] | select(.id == 7) | .fieldConfig.defaults.custom.thresholdsStyle.mode == "line" and ([.fieldConfig.defaults.thresholds.steps[].value] | index(95) != null)' "${work}/geodb-search-quality.json" > /dev/null \
  || { echo "dashboard-check FAIL: geodb-search-quality.json missing 95% bar line on compared panel"; exit 1; }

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
expect_fail "${work}/geodb-serve-u5.json" "${serve_required}" "unparsable annotation PromQL" '.annotations.list[1].expr = "changes(geodb:read_source_last_flip_timestamp_seconds[2m]"'
expect_fail "${work}/geodb-serve-u5.json" "${serve_required}" "read-source roll-freeze panel dropped" '.panels |= map(select(.id != 18))'
expect_fail "${work}/geodb-serve-u5.json" "${serve_required}" "read-source auto-revert annotation dropped" '.annotations.list |= map(select(.name != "Read-source auto-revert"))'
expect_fail "${work}/geodb-serve-u5.json" "${serve_required}" "search stage duration p50 panel dropped" '.panels |= map(select(.id != 21))'
expect_fail "${work}/geodb-serve-u5.json" "${serve_required}" "search stage duration p99 panel dropped" '.panels |= map(select(.id != 22))'
expect_fail "${work}/geodb-serve-u5.json" "${serve_required}" "search stage mean duration panel dropped" '.panels |= map(select(.id != 23))'
expect_fail "${work}/geodb-serve-u5.json" "${serve_required}" "requests parked by cause panel dropped" '.panels |= map(select(.id != 26))'
expect_fail "${work}/geodb-serve-u5.json" "${serve_required}" "worker queue wait by op panel dropped" '.panels |= map(select(.id != 27))'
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
# A dashboard with no required-series list is still checked: a bogus metric in it must fail.
yq -r '.data["geodb-gateway-served.json"]' "${here}/../geodb-gateway-served-dashboard.yaml" > "${work}/served.json"
expect_fail "${work}/served.json" "" "gateway-served bogus gaia_api_ series" '.panels |= map(if .id == (.panels // [] | length) then . else . end) | .panels[1].targets[0].expr = "sum(rate(gaia_api_no_such_series_total[5m]))"'
expect_fail "${work}/served.json" "" "gateway-served bogus geodb_ series" '.panels[1].targets[0].expr = "sum(geodb_no_such_series_total)"'
yq -r '.data["gaia-api-security.json"]' "${here}/../api-security-dashboard.yaml" > "${work}/sec.json"
expect_fail "${work}/sec.json" "" "api-security duplicate panel id" '.panels[2].id = .panels[1].id'
expect_fail "${work}/geodb-gateway-shadow.json" "${gateway_shadow_required}" "gateway shadow unparsable PromQL" '.panels[1].targets[0].expr = "sum by (field) (rate(gaia_api_gateway_shadow_total[5m])"'
expect_fail "${work}/geodb-gateway-shadow.json" "${gateway_shadow_required}" "stage seconds expr without the unlabelled shape relabel" '.panels |= map(if .id == 36 then .targets[0].expr |= gsub("label_replace\\("; "label_replace_x(") else . end)'
expect_fail "${work}/geodb-gateway-shadow.json" "${gateway_shadow_required}" "gateway shadow duplicate panel id" '.panels[2].id = .panels[1].id'
expect_fail "${work}/geodb-gateway-shadow.json" "${gateway_shadow_required}" "gateway shadow skip-counter panels dropped" '.panels |= map(select(.id != 28 and .id != 29 and .id != 30))'
