#!/usr/bin/env python3
"""Reads `yq -o=json -I0 .` of the v2 manifests on stdin (one JSON doc per line) and prints
{"names": [...], "containers": [...], "pvcs": [...]} for workload-lint.py: metadata.name of every object,
every container name, and PVC names (PersistentVolumeClaim objects, claimName references, and
volumeClaimTemplates expanded as <template>-<statefulset>-<ordinal>)."""
import json
import sys

out = {"names": set(), "containers": set(), "pvcs": set()}


def walk(o):
    if isinstance(o, dict):
        if isinstance(o.get("claimName"), str):
            out["pvcs"].add(o["claimName"])
        if isinstance(o.get("containers"), list):
            out["containers"].update(c["name"] for c in o["containers"] if isinstance(c, dict) and "name" in c)
        for v in o.values():
            walk(v)
    elif isinstance(o, list):
        for v in o:
            walk(v)


for line in sys.stdin:
    if not line.strip():
        continue
    doc = json.loads(line)
    if not isinstance(doc, dict):
        continue
    name = (doc.get("metadata") or {}).get("name")
    if name:
        out["names"].add(name)
        if doc.get("kind") == "PersistentVolumeClaim":
            out["pvcs"].add(name)
    for t in (doc.get("spec") or {}).get("volumeClaimTemplates") or []:
        for i in range(8):
            out["pvcs"].add(f"{t['metadata']['name']}-{name}-{i}")
    walk(doc)
json.dump({k: sorted(v) for k, v in out.items()}, sys.stdout)
