#!/usr/bin/env bash
# Offline route test for the Alertmanager config in monitoring/values.yaml (alertmanager.config), using
# `amtool config routes test`. promtool proves a rule fires; this proves the alert is routed to someone.
# Checks that a warning service=api alert reaches slack, that *-staging namespaces and staging.* Kafka topics
# go to slack-staging, and that Watchdog / InfoInhibitor go to null. Then proves the test bites: a
# deliberately wrong expectation, and a values.yaml with the staging route removed, must both fail.
# Reads the config only; never contacts Alertmanager or Slack. Needs yq and amtool. Run from anywhere.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
values="${here}/../../../values.yaml"
work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

# Extracts alertmanager.config to a file amtool can load. The *_file secret paths do not exist off-cluster,
# so they are dropped; routing does not depend on them. A dummy api_url keeps the slack receivers valid.
extract() { # <values.yaml> <out>
  yq '.alertmanager.config
      | del(.global.slack_api_url_file)
      | .global.slack_api_url = "http://127.0.0.1/unused"
      | del(.receivers[].slack_configs[].api_url_file)' "$1" > "$2"
}

# expect <config> <expected receiver> <label...>: amtool prints the receiver(s) the labels reach.
expect() {
  local cfg="$1" want="$2" got
  shift 2
  got="$(amtool config routes test --config.file="${cfg}" "$@" | tr -d '[:space:]')"
  [[ "${got}" == "${want}" ]]
}

check() { # <description> <expected receiver> <label...>
  local desc="$1"
  shift
  if expect "${work}/am.yaml" "$@"; then
    echo "alertmanager-routes ok: ${desc} -> $1"
  else
    echo "alertmanager-routes FAIL: ${desc}: wanted $1, got '$(amtool config routes test --config.file="${work}/am.yaml" "${@:2}" | tr -d '[:space:]')'" >&2
    status=1
  fi
}

status=0
extract "${values}" "${work}/am.yaml"
amtool check-config "${work}/am.yaml" > /dev/null

check "warning api alert in gaia" slack severity=warning service=api namespace=gaia alertname=GatewayShadowComparedVolumeBelowFloor
check "critical api alert in gaia" slack severity=critical service=api namespace=gaia alertname=ApiHighErrorRate
check "info alert in gaia" slack severity=info namespace=gaia alertname=Anything
check "api response budget near ceiling (info)" slack severity=info service=api namespace=gaia alertname=ApiGraphqlResponseBudgetNearCeiling
check "alert with no namespace" slack severity=warning alertname=Anything
check "gaia-staging namespace" slack-staging severity=warning service=api namespace=gaia-staging alertname=GatewayShadowComparedVolumeBelowFloor
check "staging Kafka topic" slack-staging severity=warning namespace=monitoring topic=staging.x alertname=KafkaConsumerLag
check "production Kafka topic" slack severity=warning namespace=monitoring topic=production.x alertname=KafkaConsumerLag
check "Watchdog" null severity=none alertname=Watchdog namespace=monitoring
check "InfoInhibitor" null severity=none alertname=InfoInhibitor namespace=monitoring

# Self-tests: the assertions must be able to fail.
if expect "${work}/am.yaml" slack-staging severity=warning service=api namespace=gaia alertname=X; then
  echo "alertmanager-routes self-test FAIL: a wrong expectation was accepted" >&2
  status=1
else
  echo "alertmanager-routes self-test ok: wrong expectation rejected"
fi
# A route tree without the staging namespace route must send gaia-staging to slack, so the check above would fail.
yq 'del(.alertmanager.config.route.routes[] | select(.matchers[0] == "namespace =~ \".*-staging\""))' "${values}" > "${work}/broken-values.yaml"
extract "${work}/broken-values.yaml" "${work}/broken.yaml"
if expect "${work}/broken.yaml" slack-staging severity=warning namespace=gaia-staging alertname=X; then
  echo "alertmanager-routes self-test FAIL: broken route tree still routed gaia-staging to slack-staging" >&2
  status=1
else
  echo "alertmanager-routes self-test ok: removing the staging route is caught"
fi
exit "${status}"
