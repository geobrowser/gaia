#!/usr/bin/env python3
"""ci-gate: succeed only when every workflow that applies to this change has succeeded.

Applicable set:
  pull_request: workflows whose `pull_request` trigger matches the changed files
                (branches + paths, GitHub glob rules; no paths means always).
  merge_group:  every workflow that lists `merge_group` (GitHub ignores path filters there).
  push:         nothing to wait for; the merge queue already validated the commit.
Looks up each applicable workflow's run for HEAD_SHA through the Actions API and waits for it.
Env: EVENT BASE_SHA HEAD_SHA BASE_REF GH_TOKEN GITHUB_REPOSITORY. Stdlib + PyYAML only.
"""
import glob
import json
import os
import re
import subprocess
import sys
import time
import urllib.request

import yaml

SELF = ".github/workflows/ci-gate.yml"
GRACE = 600       # seconds a run may take to appear after the gate starts
TIMEOUT = 100 * 60
POLL = 20
OK = {"success", "skipped", "neutral"}


def glob_to_re(pat):
    out, i = "", 0
    while i < len(pat):
        c = pat[i]
        if pat.startswith("**/", i):
            out += "(?:.*/)?"; i += 3; continue
        if pat.startswith("**", i):
            out += ".*"; i += 2; continue
        if c == "*":
            out += "[^/]*"
        elif c == "?":
            out += "[^/]"
        elif c == "[":
            j = pat.find("]", i)
            if j > 0:
                out += pat[i:j + 1]; i = j + 1; continue
            out += r"\["
        else:
            out += re.escape(c)
        i += 1
    return re.compile("^" + out + "$")


def path_filter_matches(patterns, files):
    """GitHub semantics: patterns in order, a `!` pattern removes earlier matches."""
    for f in files:
        hit = False
        for p in patterns:
            neg = p.startswith("!")
            if glob_to_re(p[1:] if neg else p).match(f):
                hit = not neg
        if hit:
            return True
    return False


def load_triggers(path):
    d = yaml.safe_load(open(path))
    on = d.get(True, d.get("on"))  # YAML 1.1 reads a bare `on` as True
    if isinstance(on, str):
        on = {on: None}
    elif isinstance(on, list):
        on = {k: None for k in on}
    return on or {}


def changed_files(base, head):
    r = subprocess.run(["git", "diff", "--name-only", f"{base}...{head}"],
                       capture_output=True, text=True, check=True)
    return [l for l in r.stdout.splitlines() if l]


def expected(event, files, base_ref):
    out = {}
    for path in sorted(glob.glob(".github/workflows/*.yml")):
        if path == SELF:
            continue
        trig = load_triggers(path).get(event if event != "pull_request" else "pull_request", "absent")
        if trig == "absent":
            continue
        trig = trig or {}
        if event == "merge_group":
            out[path] = "merge_group"
            continue
        branches = trig.get("branches")
        if branches and not any(glob_to_re(b).match(base_ref) for b in branches):
            continue
        paths = trig.get("paths")
        if paths and not path_filter_matches(paths, files):
            continue
        out[path] = "paths match" if paths else "no path filter"
    return out


def api(url):
    req = urllib.request.Request(url, headers={
        "Authorization": "Bearer " + os.environ["GH_TOKEN"],
        "Accept": "application/vnd.github+json"})
    for attempt in range(4):
        try:
            return json.load(urllib.request.urlopen(req, timeout=30))
        except Exception as e:  # transient API errors must not fail the gate
            print(f"api retry {attempt}: {e}")
            time.sleep(5)
    raise SystemExit("GitHub API unreachable")


def latest_runs(repo, event, sha):
    """workflow path -> newest run for this sha and event."""
    runs, page = {}, 1
    while True:
        d = api(f"https://api.github.com/repos/{repo}/actions/runs"
                f"?head_sha={sha}&event={event}&per_page=100&page={page}")
        for r in d["workflow_runs"]:
            p = r["path"].split("@")[0]
            if p not in runs or r["created_at"] > runs[p]["created_at"]:
                runs[p] = r
        if len(d["workflow_runs"]) < 100:
            return runs
        page += 1


def main():
    event, head = os.environ["EVENT"], os.environ["HEAD_SHA"]
    base, repo = os.environ.get("BASE_SHA", ""), os.environ["GITHUB_REPOSITORY"]
    if event == "push":
        print("push to main: validated by the merge queue / PR; nothing to wait for.")
        return 0
    files = changed_files(base, head) if event == "pull_request" else []
    exp = expected(event, files, os.environ.get("BASE_REF", "main"))
    print(f"event={event} head={head} changed files={len(files)}")
    print(f"{len(exp)} applicable workflow(s):")
    for p, why in exp.items():
        print(f"  {p} ({why})")
    if not exp:
        print("ci-gate: no applicable workflow; green.")
        return 0
    start = time.time()
    while True:
        runs = latest_runs(repo, event, head)
        pending, failed = [], []
        for p in exp:
            r = runs.get(p)
            if r is None:
                if time.time() - start > GRACE:
                    failed.append(f"{p}: never started")
                else:
                    pending.append(p)
            elif r["status"] != "completed":
                pending.append(p)
            elif r["conclusion"] not in OK:
                failed.append(f"{p}: {r['conclusion']} {r['html_url']}")
        if failed:
            print("ci-gate FAILED:")
            for f in failed:
                print("  " + f)
            return 1
        if not pending:
            print("ci-gate: all applicable workflows succeeded.")
            return 0
        if time.time() - start > TIMEOUT:
            print("ci-gate FAILED: did not finish: " + ", ".join(pending))
            return 1
        print(f"waiting on {len(pending)}: {', '.join(pending)}")
        time.sleep(POLL)


if __name__ == "__main__":
    sys.exit(main())
