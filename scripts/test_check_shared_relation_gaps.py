import importlib.util
import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("sweep", os.path.join(HERE, "check-shared-relation-gaps.py"))
s = importlib.util.module_from_spec(spec)
spec.loader.exec_module(s)

A = "a" * 32
B = "b" * 32
C = "c" * 32
R = "1" * 32
KEY = (125690 << 32) | 0


def row(rel, space, key=KEY):
    return {"relation": rel, "space": space, "from": "f" * 32, "key": key}


class Gaps(unittest.TestCase):
    def test_held_only_in_a_reports_one_gap_for_b(self):
        r = s.find_gaps([row(R, A), row(R, B)], {(A, R)})
        self.assertEqual([(g["space"], g["relation"], g["kind"]) for g in r["gaps"]], [(B, R, "gap")])
        self.assertEqual(r["per_space"], {B: 1})
        self.assertEqual((r["gaps"][0]["block"], r["gaps"][0]["sequence"]), (125690, 0))

    def test_held_in_both_reports_nothing(self):
        r = s.find_gaps([row(R, A), row(R, B)], {(A, R), (B, R)})
        self.assertEqual((r["gaps"], r["per_space"]), ([], {}))

    def test_held_in_none_is_a_different_error_class(self):
        r = s.find_gaps([row(R, A), row(R, B)], set())
        self.assertEqual(sorted((g["space"], g["kind"]) for g in r["gaps"]), [(A, "held-nowhere"), (B, "held-nowhere")])
        self.assertEqual(r["per_space"], {})
        self.assertEqual(r["held_nowhere"], 1)

    def test_id_in_one_space_is_not_shared(self):
        self.assertEqual(s.find_gaps([row(R, A)], set())["gaps"], [])

    def test_three_spaces_two_missing(self):
        r = s.find_gaps([row(R, A), row(R, B), row(R, C)], {(C, R)})
        self.assertEqual(r["per_space"], {A: 1, B: 1})

    def test_duplicate_rows_from_page_overlap_do_not_double_count(self):
        r = s.find_gaps([row(R, A), row(R, B), row(R, B)], {(A, R)})
        self.assertEqual(r["per_space"], {B: 1})


class Sources(unittest.TestCase):
    def test_pages_are_walked_by_keyset_until_a_short_page(self):
        calls = []

        def page(after):
            calls.append(after)
            return [row(R, A), row(R, B)] if after is None else []

        rows = list(s.sweep_relations(page, page_size=2))
        self.assertEqual(len(rows), 2)
        self.assertEqual(calls, [None, R])

    def test_holds_from_card_frames(self):
        sid = s.conforming_id("statement", R)
        frame = f"x\ty\t{sid}\t{s.conforming_id('entity', 'f' * 32)}\n"
        out = b"ready\n" + f"+{len(frame)}\n{frame}".encode() + b"\n"
        got = s.parse_card_frames(out, [(A, "g1", s.conforming_id("entity", "f" * 32), {R: sid})])
        self.assertEqual(got, {(A, R)})

    def test_unmapped_space_is_reported_not_skipped(self):
        r = s.find_gaps([row(R, A), row(R, B)], {(A, R)}, unmapped={B})
        self.assertEqual(r["gaps"][0]["kind"], "unmapped-space")


if __name__ == "__main__":
    unittest.main()
