#!/usr/bin/env python3
"""List relation ids published in more than one Space that geo-db holds in only some of them (read only).

The feeder journalled statements globally, and the PG-reading Space backfill keyed `relations` by one global id, so
a relation id that two Spaces both publish could reach geo-db in only one of them. #1902 fixes the live path; the
Spaces that already missed a copy need a replay-edit. This finds them (302 pairs on 2026-12-02, W-ZAYV).

Every source is injectable and nothing here writes.

  1. relations   keyset sweep of the public GraphQL relationVersions (validToKey null), ~7.3k calls, ~18 min.
       check-shared-relation-gaps.py relations > relations.tsv     # relation id, space, from entity, valid_from_key
  2. holds       for every (Space, from entity) of a shared id, ask geo-db for the entity card with relations. --cmd
                 is the read-only client that takes `<geo space>\\t<query>` lines on stdin, e.g. through an existing
                 api pod (exec only):
       check-shared-relation-gaps.py holds --relations relations.tsv --space-map space-map.json \\
           --cmd 'kubectl -n gaia exec -i -c api <api-pod> -- /geodb/geodb-client --binding /geodb/binding.txt \\
                  --key /etc/geodb/key/reader.key pipe' > holds.txt           # lines "<gaia space>|<relation id>"
  3. check       gaps: (Space, relation id), block, sequence, class, and a per-Space count.
       check-shared-relation-gaps.py check --relations relations.tsv --holds holds.txt [--space-map space-map.json]

Classes: `gap` (held in another Space, missing here: replay the edit), `held-nowhere` (no Space holds it: a
different fault, not a shared-id gap), `unmapped-space` (Space not in the space-map, geo-db has no such Space).
Only current rows are compared, so a shared id whose second copy was later superseded is not seen. Exit 1 on any gap.
"""
import argparse
import hashlib
import json
import re
import shlex
import subprocess
import sys
import time
import urllib.request

GRAPHQL = "https://api-testnet.geobrowser.io/graphql"
UUID_V4 = re.compile(r"^[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}$")
PAGE = 1000
CHUNK = 400


def compact(i):
    return i.replace("-", "").lower()


def conforming_id(kind, legacy_id):
    """api/src/geodb/card.ts conformingId: a v4 id is itself, any other is a sha256 remap."""
    i = compact(legacy_id)
    if UUID_V4.match(i):
        return i
    b = bytearray(bytes.fromhex(hashlib.sha256(f"geo:legacy-{kind}:v1\0{i}".encode()).hexdigest()[:32]))
    b[6] = (b[6] & 0x0F) | 0x40
    b[8] = (b[8] & 0x3F) | 0x80
    return b.hex()


def find_gaps(rows, held, unmapped=frozenset()):
    """rows: dicts relation/space/from/key (current rows). held: {(space, relation)}."""
    by_rel = {}
    for r in rows:
        by_rel.setdefault(r["relation"], {})[r["space"]] = r
    gaps, per_space, nowhere = [], {}, 0
    for rel in sorted(by_rel):
        spaces = by_rel[rel]
        if len(spaces) < 2:
            continue
        holders = [sp for sp in spaces if (sp, rel) in held]
        if not holders:
            nowhere += 1
        for sp in sorted(spaces):
            if (sp, rel) in held:
                continue
            kind = "held-nowhere" if not holders else "unmapped-space" if sp in unmapped else "gap"
            key = int(spaces[sp]["key"])
            gaps.append({"space": sp, "relation": rel, "kind": kind, "block": key >> 32, "sequence": key & 0xFFFFFFFF})
            if kind == "gap" or kind == "unmapped-space":
                per_space[sp] = per_space.get(sp, 0) + 1
    return {"gaps": gaps, "per_space": per_space, "held_nowhere": nowhere}


def sweep_relations(page, page_size=PAGE):
    """page(after) -> rows with relation id >= after (None = from the start), ordered by relation id."""
    after = None
    while True:
        rows = page(after)
        yield from rows
        if len(rows) < page_size:
            return
        if rows[-1]["relation"] == after:
            raise RuntimeError(f"more than {page_size} rows share relation id {rows[-1]['relation']}")
        after = rows[-1]["relation"]


def gql(query):
    for attempt in range(5):
        try:
            req = urllib.request.Request(
                GRAPHQL, json.dumps({"query": query}).encode(), {"content-type": "application/json", "user-agent": "check-shared-relation-gaps"}
            )
            with urllib.request.urlopen(req, timeout=60) as resp:
                body = json.load(resp)
            if body.get("errors"):
                raise RuntimeError(str(body["errors"])[:200])
            return body["data"]
        except Exception:
            if attempt == 4:
                raise
            time.sleep(2 + 3 * attempt)


def graphql_page(after):
    cond = f'relationId: {{greaterThanOrEqualTo: "{after}"}}, ' if after else ""
    q = (
        f"{{ relationVersions(first: {PAGE}, orderBy: RELATION_ID_ASC, filter: {{{cond}validToKey: {{isNull: true}}}}) "
        "{ relationId spaceId fromEntityId validFromKey } }"
    )
    return [
        {"relation": n["relationId"], "space": n["spaceId"], "from": n["fromEntityId"], "key": n["validFromKey"]}
        for n in gql(q)["relationVersions"]
    ]


def shared_rows(rows):
    seen = {}
    for r in rows:
        seen.setdefault(r["relation"], {})[r["space"]] = r
    return [r for spaces in seen.values() if len(spaces) > 1 for r in spaces.values()]


def card_requests(rows, space_map):
    """[(gaia space, geo space, from-entity cid, {relation: statement cid})] one per (Space, from entity)."""
    need = {}
    for r in rows:
        geo = space_map.get(r["space"])
        if geo is None:
            continue
        k = (r["space"], geo, conforming_id("entity", r["from"]))
        need.setdefault(k, {})[r["relation"]] = conforming_id("statement", r["relation"])
    return [(sp, g, e, rels) for (sp, g, e), rels in sorted(need.items())]


def card_query(geo, entity):
    return f'{geo}\t.{{ .version = 1, .select = .{{ .c = .{{ .field = "entity", .args = .{{ .id = "{entity}", .relations = true }} }} }} }}\n'


def parse_card_frames(out, chunk):
    """Frames: 'ready', then '+<n>\\n' and n bytes per request. Card rows are tab separated: statement id is
    column 3, from-entity column 4."""
    held = set()
    pos = out.index(b"\n") + 1
    k = 0
    while pos < len(out) and k < len(chunk):
        nl = out.index(b"\n", pos)
        header = out[pos:nl].decode()
        if not header or header[0] not in ("+", "-"):
            raise RuntimeError(f"unexpected frame header {header!r}")
        n = int(header[1:])
        body = out[nl + 1 : nl + 1 + n].decode()
        pos = nl + 1 + n
        if pos < len(out) and out[pos : pos + 1] == b"\n":
            pos += 1
        space, _geo, entity, rels = chunk[k]
        k += 1
        if header[0] == "-":
            raise RuntimeError(f"refused frame for {space} {entity}: {body.strip()}")
        by_statement = {s: r for r, s in rels.items()}
        for line in body.split("\n"):
            c = line.split("\t")
            if len(c) >= 4 and c[3] == entity and c[2] in by_statement:
                held.add((space, by_statement[c[2]]))
    if k != len(chunk):
        raise RuntimeError(f"frames {k} of {len(chunk)}")
    return held


def read_relations(path):
    rows = []
    for line in open(path):
        f = line.rstrip("\n").split("\t")
        if len(f) >= 4 and f[0] != "relation":
            rows.append({"relation": f[0], "space": f[1], "from": f[2], "key": f[3]})
    return rows


def main(argv):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="subcmd", required=True)
    sub.add_parser("relations")
    p = sub.add_parser("holds")
    p.add_argument("--relations", required=True)
    p.add_argument("--space-map", required=True)
    p.add_argument("--cmd", required=True)
    p = sub.add_parser("check")
    p.add_argument("--relations", required=True)
    p.add_argument("--holds", required=True)
    p.add_argument("--space-map")
    a = ap.parse_args(argv)
    if a.subcmd == "relations":
        print("relation\tspace\tfrom\tkey")
        for r in sweep_relations(graphql_page):
            print("\t".join([r["relation"], r["space"], r["from"], str(r["key"])]))
        return 0
    rows = read_relations(a.relations)
    if a.subcmd == "holds":
        space_map = {compact(k): compact(v if isinstance(v, str) else v["geo"]) for k, v in json.load(open(a.space_map)).items()}
        reqs = card_requests(shared_rows(rows), space_map)
        held = set()
        for i in range(0, len(reqs), CHUNK):
            chunk = reqs[i : i + CHUNK]
            inp = "".join(card_query(g, e) for _s, g, e, _r in chunk).encode()
            for attempt in range(3):
                p = subprocess.run(shlex.split(a.cmd), input=inp, capture_output=True, timeout=300)
                if p.returncode == 0:
                    break
                time.sleep(5)
            else:
                raise RuntimeError(p.stderr[:300])
            held |= parse_card_frames(p.stdout, chunk)
            print(f"chunk {i}", file=sys.stderr, flush=True)
        for sp, rel in sorted(held):
            print(f"{sp}|{rel}")
        return 0
    held = {tuple(l.strip().split("|")) for l in open(a.holds) if l.strip()}
    unmapped = set()
    if a.space_map:
        sm = {compact(k) for k in json.load(open(a.space_map))}
        unmapped = {r["space"] for r in rows} - sm
    res = find_gaps(rows, held, unmapped)
    print("space\trelation\tblock\tsequence\tclass")
    for g in res["gaps"]:
        print(f"{g['space']}\t{g['relation']}\t{g['block']}\t{g['sequence']}\t{g['kind']}")
    print(f"# held-nowhere ids: {res['held_nowhere']}", file=sys.stderr)
    for sp, n in sorted(res["per_space"].items(), key=lambda x: -x[1]):
        print(f"# {sp}\t{n}", file=sys.stderr)
    return 1 if any(g["kind"] == "gap" for g in res["gaps"]) else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
