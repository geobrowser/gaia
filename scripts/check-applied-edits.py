#!/usr/bin/env python3
"""Report edits Postgres holds that the geodb-feeder's live path never applied (read only).

The feeder appends one line per live edit to /data/feeder/applied-edits.log
(geodb-feeder/src/appliedEdits.ts): "<space>|<edit>|<block>|<partition>:<offset>|<ok|partial>".
Postgres edits come as lines "<edit>|<space>[|<block>]", for example from the psql output that
check-pg-only-edits.py `sql` produces (edit|space|entity):

    cut -d'|' -f1,2 pairs.txt | sort -u > pg-edits.txt
    kubectl exec <feeder pod> -- cat /data/feeder/applied-edits.log > applied-edits.log
    check-applied-edits.py --pg pg-edits.txt --ledger applied-edits.log [--from-block N] [--to-block N]

Exit 1 when any edit is missing (or only `partial`). Edits created before the ledger existed (feeder deploy
of this change) are not in it: pass --from-block with the first block in the ledger, and give --pg lines a block.
Edits applied only by a backfill or replay are in the ledger only if the live path saw them: a report is a
candidate for `geodb-replay-edit`, not proof of loss.
"""
import argparse
import sys


def compact(i):
    return i.replace("-", "").lower()


def parse_pg(lines):
    out = []
    for n, line in enumerate(lines, 1):
        line = line.strip()
        if not line:
            continue
        f = line.split("|")
        if len(f) < 2 or len(f) > 3:
            raise ValueError(f"pg line {n}: want edit|space[|block], got {line!r}")
        out.append((compact(f[0]), compact(f[1]), int(f[2]) if len(f) == 3 and f[2] else None))
    return out


def parse_ledger(lines):
    """{(space, edit): status}; ok wins over partial when an edit repeats."""
    out = {}
    for line in lines:
        f = line.strip().split("|")
        if len(f) < 5 or not f[0] or not f[1] or f[4] not in ("ok", "partial"):
            continue
        key = (f[0], f[1])
        if out.get(key) != "ok":
            out[key] = f[4]
    return out


def missing(pg, ledger, from_block=None, to_block=None):
    """Rows (edit, space, block, reason) for PG edits the ledger lacks or holds only as partial."""
    rows = []
    for edit, space, block in sorted(set(pg), key=lambda r: (r[0], r[1], r[2] is not None, r[2] or 0)):
        if block is not None and ((from_block is not None and block < from_block) or (to_block is not None and block > to_block)):
            continue
        status = ledger.get((space, edit))
        if status is None:
            rows.append((edit, space, block, "never applied"))
        elif status != "ok":
            rows.append((edit, space, block, "partial"))
    return rows


def main(argv):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--pg", required=True)
    ap.add_argument("--ledger", required=True)
    ap.add_argument("--from-block", type=int)
    ap.add_argument("--to-block", type=int)
    a = ap.parse_args(argv)
    with open(a.pg) as pg_f, open(a.ledger) as ledger_f:
        rows = missing(parse_pg(pg_f), parse_ledger(ledger_f), a.from_block, a.to_block)
    for edit, space, block, why in rows:
        print(f"{space}\t{edit}\t{block if block is not None else ''}\t{why}")
    print(f"{len(rows)} edit(s) missing from the ledger", file=sys.stderr)
    return 1 if rows else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
