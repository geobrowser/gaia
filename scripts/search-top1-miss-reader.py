#!/usr/bin/env python3
"""Reads sampled `top1 miss` log lines (gateway search / searchConnection shadow) for the non-exact weight refit.

Input: files or stdin holding kubectl log lines (JSON, optionally behind a timestamp prefix). Read only.

Per line it keeps the evidence a refit needs (postgresTop1Name/Scores, geodbTop5) and drops, counting each kind:
  - not_miss_line       not a `top1 miss` line
  - bad_json            unparseable
  - no_scores           an older build: no postgresTop1Scores / geodbTop5
  - tie_keys_timeout    tieKeys == "timeout": geo-db kept its raw order, so the miss is a harness effect
  - tie_keys_failed     tieKeys == "failed": same
  - old_build           line timestamp (kubectl --timestamps prefix) before 2026-12-03T01:00Z, when the old build with no
                        geodb_build label (top1 ratio about 0.38, outbox/W-ZCMB) was replaced. The miss line carries no
                        build label itself, so the cutoff is by time; lines with no timestamp are kept (pods run now
                        are all newer) and counted as `untimed`.
  - duplicate           the identical line seen twice
tieKeys == "none" (no rerank ran, so the weights did not decide the order) is not dropped as noise: it is
reported as its own count and kept out of the fit pool.

The pool is then split by where geo-db ranked Postgres's top1 (geodbRankOfPostgresTop1, 0-based, -1 absent):
rank 2-3, rank 4-20 (the refit set), rank >20 or absent. A line's name is only known for Postgres's top1, so
coverage/length of geo-db's own picks cannot be rebuilt from the line; the replay therefore covers the bm25 and
global-score terms only and says so.
"""
import argparse
import json
import sys
from collections import Counter

# Current NON_EXACT_* weights in api/src/gateway/searchShadow.ts.
BM25_W = 0.1
GLOBAL_W = 0.1
SCORE_SHIFT = 1
SCORE_BOOST = 75

OLD_BUILD_CUTOFF = "2026-12-03T01:00:00"  # ISO prefix compare; kubectl --timestamps is UTC

DROPS = ("not_miss_line", "bad_json", "no_scores", "old_build", "tie_keys_timeout", "tie_keys_failed", "duplicate")


def parse_line(raw):
    """Returns (record, None) for a miss line or (None, reason) for one that is not."""
    start = raw.find("{")
    if start < 0 or "top1 miss" not in raw:
        return None, "not_miss_line"
    try:
        rec = json.loads(raw[start:])
    except ValueError:
        return None, "bad_json"
    if not isinstance(rec, dict) or "top1 miss" not in str(rec.get("message", "")):
        return None, "not_miss_line"
    return rec, None


def field_of(rec):
    return "searchConnection" if "searchConnection" in str(rec.get("message", "")) else "search"


def rank_bucket(rank):
    if not isinstance(rank, int) or rank < 0:
        return "absent"
    if rank <= 2:
        return "rank2-3"
    if rank <= 19:
        return "rank4-20"
    return "rank>20"


def load(lines):
    """Returns (kept, drops, none_count). kept = records in the fit pool (tieKeys ok), each with `_field`."""
    drops = Counter({k: 0 for k in DROPS})
    drops["untimed"] = 0  # kept lines without a timestamp, not a drop
    seen = set()
    kept = []
    none_rows = []
    for raw in lines:
        raw = raw.rstrip("\n")
        if not raw.strip():
            continue
        rec, why = parse_line(raw)
        if why:
            drops[why] += 1
            continue
        stamp = raw[: raw.find("{")].strip()[:19]
        if len(stamp) == 19 and stamp[:4].isdigit():
            if stamp < OLD_BUILD_CUTOFF:
                drops["old_build"] += 1
                continue
        else:
            drops["untimed"] += 1
        if "postgresTop1Scores" not in rec or not isinstance(rec.get("geodbTop5"), list):
            drops["no_scores"] += 1
            continue
        if raw[raw.find("{"):] in seen:
            drops["duplicate"] += 1
            continue
        seen.add(raw[raw.find("{"):])
        tk = rec.get("tieKeys")
        if tk == "timeout":
            drops["tie_keys_timeout"] += 1
            continue
        if tk == "failed":
            drops["tie_keys_failed"] += 1
            continue
        rec["_field"] = field_of(rec)
        if tk == "none":
            none_rows.append(rec)
            continue
        kept.append(rec)
    return kept, drops, none_rows


def num(x):
    return x if isinstance(x, (int, float)) and not isinstance(x, bool) else None


def pair_terms(rec):
    """bm25+global score of Postgres's top1 and geo-db's top1 under the current weights, or None when unscored."""
    pg = rec.get("postgresTop1Scores") or {}
    top = rec["geodbTop5"][0] if rec["geodbTop5"] else {}
    vals = [num(pg.get("bm25")), num(pg.get("global")), num(top.get("bm25")), num(top.get("global"))]
    if any(v is None for v in vals):
        return None
    pb, pgl, gb, ggl = vals

    def term(b, g):
        return BM25_W * b + GLOBAL_W * (g + SCORE_SHIFT) * SCORE_BOOST

    return term(pb, pgl), term(gb, ggl), pb - gb, pgl - ggl


def summarize(kept):
    out = {}
    for field in ("search", "searchConnection"):
        rows = [r for r in kept if r["_field"] == field]
        buckets = Counter(rank_bucket(r.get("geodbRankOfPostgresTop1")) for r in rows)
        refit = [r for r in rows if rank_bucket(r.get("geodbRankOfPostgresTop1")) == "rank4-20"]
        paired = [(r, pair_terms(r)) for r in refit]
        paired = [(r, t) for r, t in paired if t]
        flips = sum(1 for _, (p, g, _, _) in paired if p > g)
        out[field] = {
            "pool": len(rows),
            "buckets": dict(buckets),
            "rest_reranked": sum(1 for r in rows if r.get("restReranked") is True),
            "refit_rank4_20": len(refit),
            "refit_with_both_scores": len(paired),
            "refit_pg_top1_ahead_on_bm25_global_terms": flips,
            "refit_pg_top1_name_known": sum(1 for r in refit if r.get("postgresTop1Name")),
        }
    return out


def report(kept, drops, none_rows):
    lines = ["top1 miss reader", "dropped (lines of each kind):"]
    lines += [f"  {k}: {drops[k]}" for k in DROPS]
    lines.append(f"kept without a timestamp (old-build rule not checkable): {drops['untimed']}")
    nb = Counter(r["_field"] for r in none_rows)
    lines.append(f"tie_keys none (separate, not in the pool): {len(none_rows)} (search {nb['search']}, searchConnection {nb['searchConnection']})")
    lines.append(f"pool (tieKeys ok): {len(kept)}")
    for field, s in summarize(kept).items():
        lines.append(f"{field}: {json.dumps(s, sort_keys=True)}")
    lines.append("replay scope: bm25 + global terms only; coverage/length need geo-db's Names, which the line does not carry")
    return "\n".join(lines)


def main(argv):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("files", nargs="*", help="log files (default: stdin)")
    ap.add_argument("--json", action="store_true", help="emit the summary as JSON")
    args = ap.parse_args(argv)
    lines = []
    for path in args.files or ["-"]:
        lines += (sys.stdin if path == "-" else open(path, encoding="utf-8", errors="replace")).readlines()
    kept, drops, none_rows = load(lines)
    if args.json:
        print(json.dumps({"drops": dict(drops), "none": len(none_rows), "pool": len(kept), "fields": summarize(kept)}, sort_keys=True))
    else:
        print(report(kept, drops, none_rows))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
