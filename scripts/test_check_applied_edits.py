import importlib.util
import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("ledger", os.path.join(HERE, "check-applied-edits.py"))
d = importlib.util.module_from_spec(spec)
spec.loader.exec_module(d)

S = "88883e1ec8261b8ac323f564e272b5be"
E = "6a1398bde58f4380adbe6209fa179a3e"


class Missing(unittest.TestCase):
    def test_pg_edit_absent_from_ledger_is_reported(self):
        pg = d.parse_pg([f"{E}|{S}|125690"])
        rows = d.missing(pg, d.parse_ledger(["other|e2|1|0:1|ok"]))
        self.assertEqual(rows, [(E, S, 125690, "never applied")])

    def test_present_passes(self):
        pg = d.parse_pg([f"{E.upper()}|{S}"])
        self.assertEqual(d.missing(pg, d.parse_ledger([f"{S}|{E}|125690|1:5|ok"])), [])

    def test_same_edit_in_another_space_is_not_a_match(self):
        pg = d.parse_pg([f"{E}|{S}"])
        self.assertEqual(len(d.missing(pg, d.parse_ledger([f"zz|{E}|1|0:1|ok"]))), 1)

    def test_partial_reported_unless_a_later_ok(self):
        pg = d.parse_pg([f"{E}|{S}"])
        self.assertEqual(d.missing(pg, d.parse_ledger([f"{S}|{E}|1|0:1|partial"]))[0][3], "partial")
        self.assertEqual(d.missing(pg, d.parse_ledger([f"{S}|{E}|1|0:1|partial", f"{S}|{E}|1|0:1|ok"])), [])

    def test_block_window(self):
        pg = d.parse_pg([f"{E}|{S}|100"])
        self.assertEqual(d.missing(pg, {}, from_block=101), [])


if __name__ == "__main__":
    unittest.main()
