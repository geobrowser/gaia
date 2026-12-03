#!/usr/bin/env python3
"""Guard against sibling drift across GeoDbFeeder*Stalled alerts.

usage: feeder-stalled-lint.py ALLOWLIST RULES_JSON...

RULES_JSON is `yq -o=json '[.spec.groups[].rules[] | select(.alert) | {alert, expr}]'`.
Every per-consumer `GeoDbFeeder<Consumer>Stalled` alert (all `GeoDbFeeder*Stalled` alerts
except `GeoDbFeederStalled`) must:
  1. Select a `geodb_feeder_<x>_consumer_lag` series whose `<x>` matches `<Consumer>` in
     snake_case (catches copy-pasted alerts whose series were never renamed).
  2. Either carry an `unless ... geodb_feeder_<y>_events_total` clause or be listed in
     ALLOWLIST as `<alert> # justification (10+ chars)`.
  3. Match `<x>` in `*_consumer_lag` with `<y>` in `*_events_total` (allowing singular
     `<y>` for plural `<x>`, e.g. `votes_consumer_lag` with `vote_events_total`, or
     `space_entities_consumer_lag` with `space_entity_events_total`).

An allowlist entry whose alert already carries an `unless ... _events_total` clause (or
no longer exists) is reported as unused so exceptions are removed once fixed.
"""
import json
import re
import sys

ALERT_RE = re.compile(r"^GeoDbFeeder(.+)Stalled$")
LAG_RE = re.compile(r"\bgeodb_feeder_([a-z0-9_]+)_consumer_lag\b")
EVENTS_RE = re.compile(r"\bgeodb_feeder_([a-z0-9_]+)_events_total\b")
UNLESS_RE = re.compile(r"\bunless\b", re.I)


def camel_to_snake(name):
    s = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", name)
    s = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1_\2", s)
    return s.lower()


def consumers_match(lag_consumer, events_consumer):
    if lag_consumer in (events_consumer, events_consumer + "s"):
        return True
    # `space_entities_consumer_lag` with `space_entity_events_total`: plural -ies, singular -y.
    return events_consumer.endswith("y") and lag_consumer == events_consumer[:-1] + "ies"


def load_allowlist(path):
    allowed = {}
    with open(path) as fh:
        for lineno, raw in enumerate(fh, 1):
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            body, _, why = line.partition("#")
            parts = body.split()
            if len(parts) != 1 or len(why.strip()) < 10:
                sys.exit(
                    f"{path}:{lineno}: want `<alert> # justification (10+ chars)`: {line}"
                )
            allowed[parts[0]] = False
    return allowed


def main():
    if len(sys.argv) < 3:
        sys.exit("usage: feeder-stalled-lint.py ALLOWLIST RULES_JSON...")

    allowed = load_allowlist(sys.argv[1])
    problems = 0
    checked = 0

    for path in sys.argv[2:]:
        with open(path) as fh:
            rules = json.load(fh)
        for rule in rules:
            alert = rule.get("alert") or ""
            m = ALERT_RE.match(alert)
            if not m:
                continue
            checked += 1
            expected_consumer = camel_to_snake(m.group(1))
            expr = rule.get("expr") or ""

            lag_matches = sorted(set(LAG_RE.findall(expr)))
            if len(lag_matches) != 1:
                problems += 1
                print(
                    f"{alert}: expected exactly one geodb_feeder_<consumer>_consumer_lag series, "
                    f"found {lag_matches}"
                )
                continue
            lag_consumer = lag_matches[0]
            if lag_consumer != expected_consumer:
                problems += 1
                print(
                    f"{alert}: lag consumer `{lag_consumer}` does not match alert name "
                    f"(expected `{expected_consumer}`)"
                )

            unless_match = UNLESS_RE.search(expr)
            events_matches = (
                sorted(set(EVENTS_RE.findall(expr[unless_match.end() :])))
                if unless_match
                else []
            )
            if not events_matches:
                if alert in allowed:
                    allowed[alert] = True
                else:
                    problems += 1
                    print(
                        f"{alert}: missing `unless ... geodb_feeder_<consumer>_events_total` clause "
                        f"(add it or allowlist `{alert} # why`)"
                    )
                continue

            if len(events_matches) != 1:
                problems += 1
                print(
                    f"{alert}: expected exactly one geodb_feeder_<consumer>_events_total series "
                    f"after `unless`, found {events_matches}"
                )
                continue

            events_consumer = events_matches[0]
            if not consumers_match(lag_consumer, events_consumer):
                problems += 1
                print(
                    f"{alert}: consumer mismatch between `geodb_feeder_{lag_consumer}_consumer_lag` "
                    f"and `geodb_feeder_{events_consumer}_events_total`"
                )

    if checked == 0:
        sys.exit("feeder-stalled-lint: no GeoDbFeeder*Stalled alerts found")

    for alert, used in allowed.items():
        if not used:
            problems += 1
            print(f"allowlist entry `{alert}` is unused: remove it")

    if problems:
        sys.exit(1)
    print(f"feeder-stalled-lint: {checked} per-consumer stalled alerts, 0 problems")


if __name__ == "__main__":
    main()
