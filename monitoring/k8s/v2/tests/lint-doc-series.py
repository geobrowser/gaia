#!/usr/bin/env python3
"""Series lint for the metric names the operator docs tell an on-call person to query.

usage: lint-doc-series.py REPO_ROOT ALLOWLIST DOC.md [DOC.md ...]

lint-api-series checks names inside alert expressions; nothing checked the prose. A stale name in a doc sends the
reader to an empty graph mid-incident. Every gaia_*, geodb_* or ranking_* name inside an inline code span or a
fenced block of a DOC must be a name some non-test source file mentions, or a name in the golden geodb copy
(geodb-metrics-golden.txt), or an ALLOWLIST entry. A _bucket / _sum / _count suffix is stripped before the lookup.
A name written with a trailing `*` or `_` (`gaia_api_geodb_serve_*`, `geodb_outbox_mirror_{a,b}_total`) is a
prefix: some known name must start with it. Label sets are not checked.
ALLOWLIST lines are `name  # reason`; an entry that now resolves in source is itself an error (shrink it).
"""
import os
import re
import sys

NAME = re.compile(r"(?<![A-Za-z0-9_])(?:gaia|geodb|ranking)_[a-z0-9_]+(?:\*|\{)?")
BARE = re.compile(r"(?<![A-Za-z0-9_])(?:gaia|geodb|ranking)_[a-z0-9_]+")
HIST = re.compile(r"_(bucket|sum|count)$")
SKIP_DIRS = {"node_modules", "target", ".git", "tests", "__tests__", "dist"}
EXT = (".rs", ".ts", ".py", ".sh", ".yaml", ".yml", ".json")


def source_names(root):
    names = set()
    for d, dirs, files in os.walk(root):
        dirs[:] = [x for x in dirs if x not in SKIP_DIRS]
        for f in files:
            if f.endswith(EXT) and ".test." not in f:
                try:
                    names.update(BARE.findall(open(os.path.join(d, f), errors="ignore").read()))
                except OSError:
                    pass
    golden = os.path.join(root, "monitoring/k8s/v2/tests/geodb-metrics-golden.txt")
    for line in open(golden):
        if not line.startswith("#"):
            names.update(BARE.findall(line))
    return names


def known(name, names):
    return name in names or HIST.sub("", name) in names


def doc_names(path):
    fence = False
    for i, line in enumerate(open(path), 1):
        if line.lstrip().startswith("```"):
            fence = not fence
            continue
        for seg in [line] if fence else re.findall(r"`([^`]*)`", line):
            for m in NAME.finditer(seg):
                yield i, m.group(0)


def main():
    if len(sys.argv) < 4:
        sys.exit(__doc__)
    root, allow_path, docs = sys.argv[1], sys.argv[2], sys.argv[3:]
    names = source_names(root)
    if not names:
        sys.exit(f"{root}: no series names found; wrong directory?")
    allow = {}
    for line in open(allow_path):
        line = line.strip()
        if line and not line.startswith("#"):
            name, _, reason = line.partition("#")
            if not reason.strip():
                sys.exit(f"{allow_path}: entry without a reason: {line}")
            allow[name.strip()] = reason.strip()
    bad, used = [], set()
    for doc in docs:
        for lineno, raw in doc_names(doc):
            n = raw.rstrip("*{")
            prefix = raw.endswith("*") or n.endswith("_")
            ok = any(x.startswith(n) for x in names) if prefix else known(n, names)
            if n in allow or HIST.sub("", n) in allow:
                used.add(n if n in allow else HIST.sub("", n))
                if ok:
                    bad.append(f"{allow_path}: {n} resolves in source now; drop its allowlist entry")
                continue
            if not ok:
                bad.append(f"{os.path.relpath(doc, root)}:{lineno}: {n} is not a series any source registers")
    for n in sorted(set(allow) - used):
        bad.append(f"{allow_path}: {n} is not quoted in any doc; drop its allowlist entry")
    if bad:
        print("\n".join(sorted(set(bad))))
        sys.exit(1)
    print(f"doc series lint ok: {len(docs)} docs, {len(allow)} allowlisted")


main()
