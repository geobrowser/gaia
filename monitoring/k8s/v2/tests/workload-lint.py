#!/usr/bin/env python3
"""Workload-name lint for the PrometheusRules under monitoring/k8s/v2.

usage: workload-lint.py ALLOWLIST MANIFEST_NAMES_JSON RULES_JSON...

Alerts hard-code workload names (cronjob="geodb-snapshot-4h", container="atlas", ...). A rename in a
manifest leaves the rule valid and silent forever, and promtool cannot see it. For every selector on
cronjob, deployment, statefulset, daemonset, container, persistentvolumeclaim and job_name in an alert
expr, each literal alternative must match a name found in the v2 manifests (metadata.name of any
object, container names, PVC names derived from volumeClaimTemplates and claimName). job_name matches
by prefix (Job names carry a suffix). A name that is not in a manifest must be in ALLOWLIST with a
justification: `<label> <name> # why`.

MANIFEST_NAMES_JSON is {"names": [...], "containers": [...], "pvcs": [...]}.
RULES_JSON files are `yq -o=json '[.spec.groups[].rules[] | {"alert": .alert, "expr": .expr}]'` output.
"""
import json
import re
import sys

LABELS = {
    "cronjob": "names",
    "deployment": "names",
    "statefulset": "names",
    "daemonset": "names",
    "job_name": "names",
    "container": "containers",
    "persistentvolumeclaim": "pvcs",
}
MATCHER = re.compile(r'\b(' + "|".join(LABELS) + r')\s*(=~|!~|!=|=)\s*"((?:[^"\\]|\\.)*)"')


def load_allowlist(path):
    allowed = set()
    for n, line in enumerate(open(path), 1):
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        body, _, why = line.partition("#")
        parts = body.split()
        if len(parts) != 2 or len(why.strip()) < 10:
            sys.exit(f"{path}:{n}: want `<label> <name> # justification (10+ chars)`: {line}")
        allowed.add((parts[0], parts[1]))
    return allowed


def main():
    allowed = load_allowlist(sys.argv[1])
    known = json.load(open(sys.argv[2]))
    problems = 0
    used = set()
    checked = 0
    for path in sys.argv[3:]:
        for rule in json.load(open(path)):
            for label, op, value in MATCHER.findall(rule["expr"]):
                if op in ("!=", "!~"):
                    continue  # exclusions may name anything
                pool = known[LABELS[label]]
                alts = [value] if op == "=" else value.split("|")
                for alt in alts:
                    checked += 1
                    if op == "=":
                        ok = alt in pool
                    else:
                        rx = re.compile(alt)
                        ok = any((rx.match if label == "job_name" else rx.fullmatch)(p) for p in pool)
                    if ok:
                        continue
                    if (label, alt) in allowed:
                        used.add((label, alt))
                        continue
                    problems += 1
                    print(f"{rule['alert']}: {label}{op}{alt!r} matches no name in the v2 manifests "
                          f"(rename? or add `{label} {alt} # why` to the allowlist)")
    for label, alt in sorted(allowed - used):
        problems += 1
        print(f"allowlist entry `{label} {alt}` is unused: remove it")
    if problems:
        sys.exit(1)
    print(f"workload-lint: {checked} selector names, 0 problems")


main()
