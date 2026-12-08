#!/usr/bin/env bash
# Offline route test for the Alertmanager config in monitoring/values.yaml (alertmanager.config), using
# `amtool config routes test`. promtool proves a rule fires; this proves the alert is routed to someone.
# Checks that a warning service=api alert reaches slack, that *-staging namespaces and staging.* Kafka topics
# go to slack-staging, and that Watchdog / InfoInhibitor go to null. Then proves the test bites: a
# deliberately wrong expectation, and a values.yaml with the staging route removed, must both fail.
# Reads the config only; never contacts Alertmanager or Slack. Needs yq and amtool (plus alertmanager and curl for the inhibit checks). Run from anywhere.
set -euo pipefail
# Finds amtool (and alertmanager): PATH first, then $AMTOOL / $ALERTMANAGER, then $HOME/opt/bin. Missing locally is a loud
# SKIPPED and exit 0 so run.sh stays usable; with CI set it is a hard failure so CI can never silently skip.
find_tool() { # <name> <override path>
  local name="$1" override="${2:-}" c
  if command -v "${name}" > /dev/null; then command -v "${name}"; return 0; fi
  for c in "${override}" "${HOME}/opt/bin/${name}"; do
    if [[ -n "${c}" && -x "${c}" ]]; then echo "${c}"; return 0; fi
  done
  return 1
}
if amtool_bin="$(find_tool amtool "${AMTOOL:-}")"; then
  amtool() { "${amtool_bin}" "$@"; }
else
  if [[ -n "${CI:-}" ]]; then
    echo "alertmanager-routes FAIL: amtool not found and CI is set; the workflow must install it" >&2
    exit 1
  fi
  echo "alertmanager-routes SKIPPED (amtool missing): route and inhibit checks NOT run. Install from the alertmanager release tarball, put amtool on PATH or in ~/opt/bin, or set AMTOOL=/path/to/amtool" >&2
  exit 0
fi
if alertmanager_bin="$(find_tool alertmanager "${ALERTMANAGER:-}")"; then
  alertmanager() { "${alertmanager_bin}" "$@"; }
fi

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

check "feeder group empty (critical, from kafka-exporter)" slack severity=critical namespace=monitoring alertname=KafkaConsumerGroupEmpty consumergroup=geodb-feeder-v1-testnet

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

# Inhibition: amtool cannot evaluate inhibit_rules, so run a real Alertmanager on a loopback port, post
# alerts with the labels the live rules produce (checked against Prometheus ALERTS on 2026-12-08), and read
# back which are inhibited. Skipped, loudly, when no alertmanager binary is on PATH (CI installs it).
if [[ -n "${alertmanager_bin:-}" ]]; then
  port="$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')"
  alertmanager --config.file="${work}/am.yaml" --storage.path="${work}/data" \
    --web.listen-address="127.0.0.1:${port}" --cluster.listen-address= --log.level=error > "${work}/am.log" 2>&1 &
  am_pid=$!
  trap 'kill "${am_pid}" 2> /dev/null || true; rm -rf "${work}"' EXIT
  for _ in $(seq 50); do curl -fs "http://127.0.0.1:${port}/-/ready" > /dev/null && break; sleep 0.2; done

  down='{"labels":{"alertname":"GeoDbFeederDown","severity":"warning","service":"geodb-feeder","namespace":"gaia","job":"geodb-feeder"}}'
  mk() { # <alertname> <consumergroup>
    echo "{\"labels\":{\"alertname\":\"$1\",\"severity\":\"critical\",\"namespace\":\"monitoring\",\"job\":\"kafka-exporter\",\"consumergroup\":\"$2\"}}"
  }
  # inhibited <alertname> <consumergroup>: prints true/false for that alert in Alertmanager's current view.
  inhibited() {
    curl -fs "http://127.0.0.1:${port}/api/v2/alerts?inhibited=true&active=true" |
      yq -p json "[.[] | select(.labels.alertname == \"$1\" and .labels.consumergroup == \"$2\") | (.status.inhibitedBy | length > 0)] | .[0]"
  }
  post() { curl -fs -X POST -H 'Content-Type: application/json' "http://127.0.0.1:${port}/api/v2/alerts" -d "[$(IFS=,; echo "$*")]" > /dev/null; }
  inh_check() { # <description> <expected true|false> <alertname> <consumergroup>
    local got
    got="$(inhibited "$3" "$4")"
    if [[ "${got}" == "$2" ]]; then
      echo "alertmanager-routes ok: ${1} (inhibited=${got})"
    else
      echo "alertmanager-routes FAIL: ${1}: wanted inhibited=$2, got '${got}'" >&2
      status=1
    fi
  }

  # Feeder up (GeoDbFeederDown not firing): an empty feeder group, and other consumers' groups, must page.
  post "$(mk KafkaConsumerGroupEmpty geodb-feeder-v1-testnet)" "$(mk KafkaConsumerGroupEmpty kg-indexer-v8-testnet)"
  sleep 1
  inh_check "feeder up, empty feeder group still pages" false KafkaConsumerGroupEmpty geodb-feeder-v1-testnet
  inh_check "feeder up, empty kg-indexer group pages" false KafkaConsumerGroupEmpty kg-indexer-v8-testnet

  # Feeder down: its groups are inhibited, everyone else's are not.
  post "${down}" "$(mk KafkaConsumerGroupEmpty geodb-feeder-v1-testnet)" "$(mk KafkaConsumerStuck geodb-feeder-proposal-votes-keyed-v1-testnet)" \
    "$(mk KafkaConsumerGroupEmpty kg-indexer-v8-testnet)" "$(mk KafkaConsumerGroupEmpty testnet-search-indexer-group-edits-v4)" \
    "$(mk KafkaConsumerStuck notification-indexer-governance-testnet-v1)" "$(mk KafkaConsumerLagHigh geodb-feeder-v1-testnet)"
  sleep 1
  inh_check "feeder down inhibits KafkaConsumerGroupEmpty on its group" true KafkaConsumerGroupEmpty geodb-feeder-v1-testnet
  inh_check "feeder down inhibits KafkaConsumerStuck on its group" true KafkaConsumerStuck geodb-feeder-proposal-votes-keyed-v1-testnet
  inh_check "feeder down leaves kg-indexer empty group paging" false KafkaConsumerGroupEmpty kg-indexer-v8-testnet
  inh_check "feeder down leaves search-indexer empty group paging" false KafkaConsumerGroupEmpty testnet-search-indexer-group-edits-v4
  inh_check "feeder down leaves another indexer's stuck group paging" false KafkaConsumerStuck notification-indexer-governance-testnet-v1
  inh_check "feeder down does not hide other alert names on its group" false KafkaConsumerLagHigh geodb-feeder-v1-testnet
else
  if [[ -n "${CI:-}" ]]; then
    echo "alertmanager-routes FAIL: alertmanager not found and CI is set; the workflow must install it" >&2
    status=1
  else
    echo "alertmanager-routes SKIPPED (alertmanager missing): inhibit_rules not exercised" >&2
  fi
fi
exit "${status}"
