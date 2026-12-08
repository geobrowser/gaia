#!/usr/bin/env python3
"""Pod-selector lint for the PrometheusRules under monitoring/k8s/v2.

usage: pod-selector-lint.py ALLOWLIST WORKLOADS_JSONL RULES_JSON...

workload-lint.py checks the cronjob/deployment/container names an alert selects but not `pod=~"..."`
regexes, which is where `pod=~"api-.*"` also matched the api-cache Valkey pod and a "guard" never closed.
Prometheus anchors the regex, so the lint generates the pod names each v2 manifest workload produces
(Deployment name-<rs-hash>-<5>, StatefulSet name-<n>, CronJob name-<minutes>-<5>, Job name-<5>) and, for
every positive `pod=~` matcher in an alert expr, finds the workloads whose pods it matches (minus anything the
same selector excludes with `pod!~`, and, when the selector pins `container="x"`, minus workloads that have
no container x). The intended workload is the one whose name is the longest `<name>-` prefix of the regex's
literal prefix. The rule fails when the regex matches no pod of the intended workload, or any other workload,
unless ALLOWLIST holds `<alert> <workload> # why (10+ chars)`.

WORKLOADS_JSONL is `yq -o=json -I0 .` of the v2 manifests, one JSON document per line.
RULES_JSON files are `yq -o=json '[.spec.groups[].rules[] | select(.alert) | {"alert": .alert, "expr": .expr}]'`.
"""
import json
import re
import sys

KINDS = {"Deployment", "StatefulSet", "CronJob", "Job"}
NAME = re.compile(r"\s*([A-Za-z_][A-Za-z0-9_]*)\s*(=~|!~|!=|=)\s*")
STRING = re.compile(r'"((?:[^"\\]|\\.)*)"')
META = set("\\.[](){}*+?|^$")


def sample_pods(kind, name):
    if kind == "Deployment":
        return [f"{name}-5d8f7c9b6d-x7k2m", f"{name}-7c9b6d5f4-b9c2d"]
    if kind == "StatefulSet":
        return [f"{name}-{i}" for i in range(3)]
    if kind == "CronJob":
        return [f"{name}-29412345-x7k2m"]
    return [f"{name}-x7k2m"]


def containers(doc):
    out = set()

    def walk(o):
        if isinstance(o, dict):
            if isinstance(o.get("containers"), list):
                out.update(c["name"] for c in o["containers"] if isinstance(c, dict) and "name" in c)
            for v in o.values():
                walk(v)
        elif isinstance(o, list):
            for v in o:
                walk(v)

    walk(doc.get("spec"))
    return out


def load_workloads(path):
    workloads = {}
    for line in open(path):
        if not line.strip():
            continue
        doc = json.loads(line)
        if not isinstance(doc, dict) or doc.get("kind") not in KINDS:
            continue
        name = doc["metadata"]["name"]
        workloads[name] = {"kind": doc["kind"], "pods": sample_pods(doc["kind"], name), "containers": containers(doc)}
    return workloads


def selectors(expr):
    """Yields {label: [(op, value), ...]} for each {...} selector, skipping braces inside quoted strings."""
    i = 0
    while i < len(expr):
        c = expr[i]
        if c in "\"'`":
            j = i + 1
            while j < len(expr) and expr[j] != c:
                j += 2 if expr[j] == "\\" else 1
            i = j + 1
            continue
        if c != "{":
            i += 1
            continue
        i += 1
        sel = {}
        while i < len(expr):
            while i < len(expr) and expr[i] in " \n\t,":
                i += 1
            if i < len(expr) and expr[i] == "}":
                i += 1
                break
            m = NAME.match(expr, i)
            s = STRING.match(expr, m.end()) if m else None
            if not m or not s:
                break  # not a label selector (e.g. a `{` in a template); give up on this one
            sel.setdefault(m.group(1), []).append((m.group(2), s.group(1)))
            i = s.end()
        yield sel


def literal_prefix(rx):
    out = ""
    for ch in rx:
        if ch in META:
            break
        out += ch
    return out


def load_allowlist(path):
    allowed = set()
    for n, line in enumerate(open(path), 1):
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        body, _, why = line.partition("#")
        parts = body.split()
        if len(parts) != 2 or len(why.strip()) < 10:
            sys.exit(f"{path}:{n}: want `<alert> <workload> # justification (10+ chars)`: {line}")
        allowed.add(tuple(parts))
    return allowed


def main():
    allowed = load_allowlist(sys.argv[1])
    workloads = load_workloads(sys.argv[2])
    if not workloads:
        sys.exit("pod-selector-lint: no workloads in the manifests")
    problems, used, checked = 0, set(), 0
    for path in sys.argv[3:]:
        for rule in json.load(open(path)):
            for sel in selectors(rule["expr"]):
                for op, rx in sel.get("pod", []):
                    if op != "=~":
                        continue
                    checked += 1
                    pinned = [v for o, v in sel.get("container", []) if o == "="]
                    excl = [re.compile(v) for o, v in sel.get("pod", []) if o == "!~"]

                    def hit(w):
                        return [p for p in w["pods"] if re.fullmatch(rx, p) and not any(e.fullmatch(p) for e in excl)]

                    matched = {n for n, w in workloads.items()
                               if hit(w) and (not pinned or pinned[0] in w["containers"])}
                    prefix = literal_prefix(rx)
                    owners = [n for n in workloads if prefix.startswith(n + "-")]
                    intended = max(owners, key=len) if owners else None
                    if intended is None or intended not in matched:
                        problems += 1
                        print(f"{rule['alert']}: pod=~{rx!r} matches no pod of its own workload "
                              f"(intended {intended!r}; matches {sorted(matched)})")
                    for extra in sorted(matched - {intended}):
                        if (rule["alert"], extra) in allowed:
                            used.add((rule["alert"], extra))
                            continue
                        problems += 1
                        print(f"{rule['alert']}: pod=~{rx!r} (for {intended}) also matches a pod of {extra} "
                              f"({workloads[extra]['kind']}): tighten the regex or add `pod!~\"{extra}-.*\"` "
                              f"(or allowlist `{rule['alert']} {extra} # why`)")
    for entry in sorted(allowed - used):
        problems += 1
        print(f"allowlist entry `{' '.join(entry)}` is unused: remove it")
    if problems:
        sys.exit(1)
    print(f"pod-selector-lint: {checked} pod=~ selectors, 0 problems")


main()
