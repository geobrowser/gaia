#!/usr/bin/env python3
"""Series lint for the gaia_api_* names a PrometheusRule selects.

usage: lint-api-series.py API_SRC_DIR RULES_JSON [RULES_JSON ...]

Each RULES_JSON is `yq -o=json '[.spec.groups[].rules[] | {"alert": .alert, "record": .record, "expr": .expr}]'`
of a rule file. Every gaia_api_<name> in an expr must be a name that a non-test .ts file under API_SRC_DIR
mentions (the registered series are string literals there), or a recording rule defined by the same files.
A histogram's _bucket / _sum / _count suffix is stripped before the lookup. A misspelt name never matches any
series, so its alert never fires and nothing says so; this makes the spelling a CI failure.
Label keys and values are not checked here (the api's exporters build them at run time).
"""
import json
import pathlib
import re
import sys

NAME = re.compile(r"\bgaia_api_[a-z0-9_]+")
HIST = re.compile(r"_(bucket|sum|count)$")


def source_names(root):
    names = set()
    for path in pathlib.Path(root).rglob("*.ts"):
        if path.name.endswith(".test.ts") or "__tests__" in path.parts:
            continue
        names.update(NAME.findall(path.read_text()))
    return names


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    known = source_names(sys.argv[1])
    if not known:
        sys.exit(f"{sys.argv[1]}: no gaia_api_ names found; wrong directory?")
    rules = []
    for path in sys.argv[2:]:
        rules += json.load(open(path))
    known |= {r["record"] for r in rules if r.get("record")}
    bad = []
    for rule in rules:
        for name in sorted(set(NAME.findall(rule.get("expr") or ""))):
            if name in known or HIST.sub("", name) in known:
                continue
            bad.append(f"{rule.get('alert') or rule.get('record')}: {name} is not a series api/src registers")
    if bad:
        print("\n".join(bad))
        sys.exit(1)
    print(f"api series lint ok: {len(rules)} rules")


main()
