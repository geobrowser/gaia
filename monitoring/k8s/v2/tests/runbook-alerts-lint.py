#!/usr/bin/env python3
"""Check that every alert name in monitoring/k8s/v2 appears in geodb/RUNBOOK.md.

usage: runbook-alerts-lint.py ALLOWLIST RUNBOOK_MD RULES_JSON...

RULES_JSON is `yq -o=json 'select(.kind == "PrometheusRule") | [.spec.groups[]?.rules[]? | select(.alert) | .alert]'`.
Every alert name defined in a PrometheusRule under monitoring/k8s/v2 must appear
as a whole identifier in RUNBOOK_MD, or be listed in ALLOWLIST as:
  <AlertName> # justification (10+ chars)

An allowlist entry whose alert now appears in RUNBOOK_MD (or no longer exists in
any rule file) is rejected so the baseline allowlist only shrinks.
"""
import json
import os
import re
import sys


def load_allowlist(path):
    allowed = {}
    with open(path, encoding="utf-8") as fh:
        for lineno, raw in enumerate(fh, 1):
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            body, sep, why = line.partition("#")
            parts = body.split()
            if not sep or len(parts) != 1 or len(why.strip()) < 10:
                sys.exit(
                    f"{path}:{lineno}: want `<AlertName> # justification (10+ chars)`: {line}"
                )
            alert = parts[0]
            if alert in allowed:
                sys.exit(f"{path}:{lineno}: duplicate allowlist entry `{alert}`")
            allowed[alert] = False
    return allowed


def load_alerts(path):
    """Read one or more JSON arrays of alert names from a yq output file."""
    text = open(path, encoding="utf-8").read()
    dec = json.JSONDecoder()
    idx = 0
    n = len(text)
    alerts = []
    while idx < n:
        while idx < n and text[idx].isspace():
            idx += 1
        if idx >= n:
            break
        obj, idx = dec.raw_decode(text, idx)
        if isinstance(obj, list):
            for item in obj:
                if isinstance(item, str) and item:
                    alerts.append(item)
    return alerts


def mentioned_in_runbook(alert, runbook_text):
    pattern = r"(?<![A-Za-z0-9_])" + re.escape(alert) + r"(?![A-Za-z0-9_])"
    return re.search(pattern, runbook_text) is not None


def main():
    if len(sys.argv) < 4:
        sys.exit("usage: runbook-alerts-lint.py ALLOWLIST RUNBOOK_MD RULES_JSON...")

    allow_path = sys.argv[1]
    runbook_path = sys.argv[2]
    rule_paths = sys.argv[3:]

    allowed = load_allowlist(allow_path)
    runbook_text = open(runbook_path, encoding="utf-8").read()

    seen = {}
    for path in rule_paths:
        src = os.path.basename(path)
        for alert in load_alerts(path):
            seen.setdefault(alert, src)

    if not seen:
        sys.exit("runbook-alerts-lint: no alerts found in input rule files")

    problems = 0
    documented = 0
    allowlisted = 0

    for alert in sorted(seen):
        if mentioned_in_runbook(alert, runbook_text):
            documented += 1
            continue
        if alert in allowed:
            allowed[alert] = True
            allowlisted += 1
            continue
        problems += 1
        print(
            f"{seen[alert]}: alert `{alert}` is not mentioned in {os.path.basename(runbook_path)} "
            f"(document it in geodb/RUNBOOK.md or allowlist `{alert} # why`)"
        )

    for alert, used in allowed.items():
        if not used:
            problems += 1
            reason = (
                "already mentioned in RUNBOOK.md"
                if mentioned_in_runbook(alert, runbook_text)
                else "no longer defined in monitoring/k8s/v2"
            )
            print(f"allowlist entry `{alert}` is unused ({reason}): remove it")

    if problems:
        sys.exit(1)
    print(
        f"runbook-alerts-lint: {len(seen)} alerts "
        f"({documented} in RUNBOOK.md, {allowlisted} allowlisted), 0 problems"
    )


if __name__ == "__main__":
    main()
