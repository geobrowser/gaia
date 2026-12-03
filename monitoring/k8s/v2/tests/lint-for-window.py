#!/usr/bin/env python3
"""Flags alerts whose `for` is shorter than half of the longest range-vector window in their expr.

A rule like `rate(x[1h]) > 0` with `for: 5m` re-evaluates on mostly the same samples, so it flaps in and out
of pending as the window slides. Existing offenders are listed in for-window-baseline.txt (one alertname per
line, # comments allowed); the list only shrinks. A new offender, or a baseline entry that no longer offends or
no longer exists, fails the check.

Usage: lint-for-window.py <alerts-dir> <baseline-file>     (reads the PrometheusRule docs with yq)
"""
import json
import re
import subprocess
import sys
from pathlib import Path

UNITS = {"ms": 0.001, "s": 1, "m": 60, "h": 3600, "d": 86400, "w": 604800, "y": 31536000}


def seconds(text):
    """Parses a Prometheus duration such as 1h30m. Returns None when it is not one."""
    parts = re.findall(r"(\d+)(ms|s|m|h|d|w|y)", text)
    if not parts or "".join(a + b for a, b in parts) != text:
        return None
    return sum(int(n) * UNITS[u] for n, u in parts)


def longest_window(expr):
    """Longest range-vector window in expr; subquery brackets [5m:1m] count their range part."""
    best = 0
    for m in re.finditer(r"\[([0-9a-z]+)(?::[0-9a-z]*)?\]", expr):
        s = seconds(m.group(1))
        if s:
            best = max(best, s)
    return best


def offenders(alerts_dir):
    found = {}
    for f in sorted(Path(alerts_dir).glob("*-alerts.yaml")):
        out = subprocess.run(["yq", "-o=json", "-I=0", "select(.kind == \"PrometheusRule\")", str(f)],
                             check=True, capture_output=True, text=True).stdout
        for line in out.splitlines():
            if not line.strip():
                continue
            doc = json.loads(line)
            for group in doc.get("spec", {}).get("groups", []):
                for rule in group.get("rules", []):
                    if "alert" not in rule:
                        continue
                    window = longest_window(rule.get("expr", ""))
                    held = seconds(rule.get("for", "0s")) or 0
                    if window and held * 2 < window:
                        found[rule["alert"]] = (f.name, rule.get("for", "0s"), window)
    return found


def main():
    alerts_dir, baseline_path = sys.argv[1], sys.argv[2]
    base = set()
    p = Path(baseline_path)
    if p.exists():
        base = {l.strip() for l in p.read_text().splitlines() if l.strip() and not l.lstrip().startswith("#")}
    found = offenders(alerts_dir)
    status = 0
    for name, (file, held, window) in sorted(found.items()):
        if name not in base:
            print(f"lint-for-window: {file}: {name} has for={held} but its longest range window is {window}s "
                  f"(for should be at least half); fix it or add '{name}' to for-window-baseline.txt", file=sys.stderr)
            status = 1
    for name in sorted(base - set(found)):
        print(f"lint-for-window: baseline entry {name} no longer offends or no longer exists; delete its line",
              file=sys.stderr)
        status = 1
    if status == 0:
        print(f"lint-for-window ok ({len(found)} baselined offenders)")
    return status


if __name__ == "__main__":
    sys.exit(main())
