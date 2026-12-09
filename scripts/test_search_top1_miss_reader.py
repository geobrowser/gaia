import importlib.util
import json
import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("reader", os.path.join(HERE, "search-top1-miss-reader.py"))
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)


def line(tie="ok", rank=5, field="search", scores=True, pg=None, msg=None, query="q"):
    rec = {
        "message": msg or f"gateway {field} shadow top1 miss (sampled about 1 a minute)",
        "query": query,
        "tieKeys": tie,
        "restReranked": True,
        "geodbRankOfPostgresTop1": rank,
    }
    if scores:
        rec["postgresTop1Name"] = "Name"
        rec["postgresTop1Scores"] = pg or {"id": "a", "bm25": 10.0, "global": 0.5}
        rec["geodbTop5"] = [{"id": "b", "bm25": 20.0, "global": 0.1}]
    return "2026-12-09T01:00:00Z " + json.dumps(rec)


class Reader(unittest.TestCase):
    def test_drops_timeout_and_failed_and_counts_none_apart(self):
        kept, drops, none = r.load([line("ok"), line("timeout", query="2"), line("failed", query="3"), line("none", query="4")])
        self.assertEqual(len(kept), 1)
        self.assertEqual(drops["tie_keys_timeout"], 1)
        self.assertEqual(drops["tie_keys_failed"], 1)
        self.assertEqual(len(none), 1)

    def test_other_drops(self):
        kept, drops, _ = r.load(["plain text", "{bad top1 miss", line(scores=False), line(), line()])
        self.assertEqual(len(kept), 1)
        self.assertEqual((drops["not_miss_line"], drops["bad_json"], drops["no_scores"], drops["duplicate"]), (1, 1, 1, 1))

    def test_old_build_by_timestamp(self):
        old = line(query="o").replace("2026-12-09T01:00:00Z", "2026-12-02T20:00:00Z")
        new = line(query="n").replace("2026-12-09T01:00:00Z", "2026-12-03T01:00:01Z")
        kept, drops, _ = r.load([old, new, line(query="u").split(" ", 1)[1]])
        self.assertEqual(len(kept), 2)
        self.assertEqual((drops["old_build"], drops["untimed"]), (1, 1))

    def test_rank_buckets(self):
        self.assertEqual([r.rank_bucket(x) for x in (-1, 1, 2, 3, 19, 20)], ["absent", "rank2-3", "rank2-3", "rank4-20", "rank4-20", "rank>20"])

    def test_summary_pairs_and_field(self):
        kept, _, _ = r.load([line(rank=5, query="a"), line(rank=5, field="searchConnection", query="b"), line(rank=1, query="c", pg={"id": "a", "bm25": None, "global": None})])
        s = r.summarize(kept)
        self.assertEqual(s["search"]["refit_rank4_20"], 1)
        self.assertEqual(s["search"]["refit_with_both_scores"], 1)
        self.assertEqual(s["search"]["buckets"], {"rank4-20": 1, "rank2-3": 1})
        self.assertEqual(s["searchConnection"]["pool"], 1)

    def test_pg_ahead_when_terms_larger(self):
        rec = json.loads(line(pg={"id": "a", "bm25": 30.0, "global": 0.9})[line().find("{"):])
        p, g, _, _ = r.pair_terms(rec)
        self.assertGreater(p, g)


if __name__ == "__main__":
    unittest.main()
