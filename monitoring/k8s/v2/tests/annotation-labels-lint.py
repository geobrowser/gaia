#!/usr/bin/env python3
"""Annotation-label lint for PrometheusRules.

usage: annotation-labels-lint.py ALLOWLIST RULES_JSON...

RULES_JSON is `yq -o=json '[.spec.groups[].rules[] | select(.alert) | {alert, expr, labels, annotations}]'`.
An annotation that interpolates `{{ $labels.k }}` renders an empty string when the expr aggregated k away,
and promtool only notices if a test happens to assert that annotation. For every `$labels.k` in an alert's
annotations this checks that the expr can still carry k. k is kept when it is a static label of the rule,
or when the expr
  - aggregates `by (...)` and k is listed in one of the by lists, or `without (...)` and k is not listed,
  - names k in a label_replace/label_join destination, or
  - has no aggregation at all (the labels come from the selected series; that needs the series list, which
    only the promtool cases see, so it is accepted here).
absent()/absent_over_time() keep only the labels of their `=` matchers. Anything else is a hit; a deliberate
one goes in ALLOWLIST as `<alert> <label> # why (10+ chars)`.
"""
import json
import re
import sys

AGG = r"(?:sum|min|max|avg|count|group|stddev|stdvar|topk|bottomk|quantile|count_values)"
BY = re.compile(r"\b" + AGG + r"\s*(?:\(\s*[^()]*?\)\s*)?\b(by|without)\s*\(([^)]*)\)", re.I)
BY_AFTER = re.compile(r"\)\s*(by|without)\s*\(([^)]*)\)")
AGG_ANY = re.compile(r"\b" + AGG + r"\b\s*(?:by|without|\()")
USE = re.compile(r"\$labels\.([A-Za-z_][A-Za-z0-9_]*)")
REPLACE = re.compile(r'label_(?:replace|join)\s*\(.*?,\s*"([A-Za-z_][A-Za-z0-9_]*)"', re.S)
EQ_MATCHER = re.compile(r'([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"')


def groups(expr):
    """All (kind, labels) from `agg by (..)` / `agg (..) by (..)` clauses."""
    out = []
    for m in re.finditer(r"\b(by|without)\s*\(([^)]*)\)", expr):
        out.append((m.group(1), {x.strip() for x in m.group(2).split(",") if x.strip()}))
    return out


def kept(rule, k):
    expr = rule["expr"]
    if k in (rule.get("labels") or {}):
        return True
    if re.search(r"\babsent(?:_over_time)?\s*\(", expr):
        return k in set(EQ_MATCHER.findall(expr))
    if k in set(REPLACE.findall(expr)):
        return True
    gs = groups(expr)
    if not AGG_ANY.search(expr) and not gs:
        return True
    for kind, labs in gs:
        if kind == "by" and k in labs:
            return True
        if kind == "without" and k not in labs:
            return True
    return False


def main():
    allowed = {}
    for n, line in enumerate(open(sys.argv[1]), 1):
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        body, _, why = line.partition("#")
        parts = body.split()
        if len(parts) != 2 or len(why.strip()) < 10:
            sys.exit(f"{sys.argv[1]}:{n}: want `<alert> <label> # justification (10+ chars)`: {line}")
        allowed[tuple(parts)] = False
    problems = 0
    checked = 0
    for path in sys.argv[2:]:
        for rule in json.load(open(path)):
            used = set()
            for text in (rule.get("annotations") or {}).values():
                used.update(USE.findall(str(text)))
            for k in sorted(used):
                checked += 1
                if kept(rule, k):
                    continue
                key = (rule["alert"], k)
                if key in allowed:
                    allowed[key] = True
                    continue
                problems += 1
                print(f"{rule['alert']}: annotation uses $labels.{k} but the expr aggregates it away "
                      f"(add it to `by (...)` or allowlist `{rule['alert']} {k} # why`)")
    for (alert, k), used in allowed.items():
        if not used:
            problems += 1
            print(f"allowlist entry `{alert} {k}` is unused: remove it")
    if problems:
        sys.exit(1)
    print(f"annotation-labels-lint: {checked} annotation labels, 0 problems")


main()
