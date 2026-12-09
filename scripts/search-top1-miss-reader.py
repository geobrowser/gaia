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
rank 2-3, rank 4-20 (the refit set), rank >20 or absent. The replay rebuilds the full non-exact score (bm25 and global terms, the
coverage bonus and the log length penalty, as in api/src/gateway/searchShadow.ts) for Postgres's top1 and geo-db's top1
when both carry a Name (geodbTop5[].name, gaia#2469). A line with a null name is counted as `refit_no_name`, left out
of the coverage/length replay and kept for the bm25 and global terms.
"""
import argparse
import json
import math
import re
import sys
from collections import Counter

# Current NON_EXACT_* weights in api/src/gateway/searchShadow.ts.
BM25_W = 0.1
GLOBAL_W = 0.1
SCORE_SHIFT = 1
SCORE_BOOST = 75
COVERAGE_BONUS = 200
LENGTH_PENALTY = 40
# COVERAGE_STOPWORDS in api/src/gateway/searchShadow.ts
STOPWORDS = frozenset("the a an of and in on for to is what how with by at vs or".split())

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


def coverage_tokens(text):
    """coverageTokens in searchShadow.ts: lowercase, [\\p{L}\\p{N}_]+ runs, a trailing s dropped from tokens longer than 3."""
    toks = re.findall(r"[^\W]+", text.lower())
    return [t[:-1] if len(t) > 3 and t.endswith("s") else t for t in toks]


def coverage_length(query, name):
    """textCoverage on a single text: (fraction of the query's content words in the name, the name's token count)."""
    q = coverage_tokens(query)
    content = [t for t in q if t not in STOPWORDS]
    want = content or q
    toks = coverage_tokens(name)
    have = set(toks)
    cov = sum(1 for t in want if t in have) / len(want) if want else 0
    return cov, len(toks)


def full_pair_scores(rec):
    """(Postgres top1 score, geo-db top1 score) under the full non-exact rerank formula, or None when a score or Name is missing."""
    pg_name = rec.get("postgresTop1Name")
    top = rec["geodbTop5"][0] if rec["geodbTop5"] else {}
    geo_name = top.get("name")
    terms = pair_terms(rec)
    if terms is None or not isinstance(pg_name, str) or not isinstance(geo_name, str):
        return None
    query = str(rec.get("query", ""))

    def extra(name):
        cov, length = coverage_length(query, name)
        return COVERAGE_BONUS * cov - LENGTH_PENALTY * math.log(1 + length)

    return terms[0] + extra(pg_name), terms[1] + extra(geo_name)


def summarize(kept):
    out = {}
    for field in ("search", "searchConnection"):
        rows = [r for r in kept if r["_field"] == field]
        buckets = Counter(rank_bucket(r.get("geodbRankOfPostgresTop1")) for r in rows)
        refit = [r for r in rows if rank_bucket(r.get("geodbRankOfPostgresTop1")) == "rank4-20"]
        paired = [(r, pair_terms(r)) for r in refit]
        paired = [(r, t) for r, t in paired if t]
        full = [full_pair_scores(r) for r in refit]
        replayed = [f for f in full if f]
        flips = sum(1 for _, (p, g, _, _) in paired if p > g)
        out[field] = {
            "pool": len(rows),
            "buckets": dict(buckets),
            "rest_reranked": sum(1 for r in rows if r.get("restReranked") is True),
            "refit_rank4_20": len(refit),
            "refit_with_both_scores": len(paired),
            "refit_pg_top1_ahead_on_bm25_global_terms": flips,
            "refit_replayed_with_names": len(replayed),
            "refit_no_name": sum(1 for r, f in zip(refit, full) if f is None and pair_terms(r) is not None),
            "refit_pg_top1_ahead_full_score": sum(1 for p, g in replayed if p > g),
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
    lines.append("replay scope: bm25 + global terms for every scored line; coverage + length too where both Postgres's top1 and geo-db's top1 carry a Name (lines with a null name count as refit_no_name)")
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
