import contextlib
import importlib.util
import io
import os
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("ledger", os.path.join(HERE, "check-applied-edits.py"))
d = importlib.util.module_from_spec(spec)
spec.loader.exec_module(d)

S = "88883e1ec8261b8ac323f564e272b5be"
S2 = "99993e1ec8261b8ac323f564e272b5bf"
E = "6a1398bde58f4380adbe6209fa179a3e"
E2 = "7b2409cef69a5491becf7310ab280b4f"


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

    def test_empty_ledger_reports_all_pg_edits_without_crashing(self):
        pg = d.parse_pg([f"{E}|{S}|125690", f"{E2}|{S}|125691"])
        self.assertEqual(d.parse_ledger([]), {})
        self.assertEqual(d.parse_ledger(["", "   \n"]), {})
        rows = d.missing(pg, d.parse_ledger([]))
        self.assertEqual(
            rows,
            [
                (E, S, 125690, "never applied"),
                (E2, S, 125691, "never applied"),
            ],
        )
        self.assertEqual(d.missing([], d.parse_ledger([])), [])

    def test_truncated_last_line_before_status_is_ignored_and_reported_missing(self):
        pg = d.parse_pg([f"{E}|{S}|125690", f"{E2}|{S}|125691"])
        ledger = d.parse_ledger([
            f"{S}|{E}|125690|1:5|ok\n",
            f"{S}|{E2}|125691|1:",  # crash mid-line before status field
        ])
        self.assertEqual(d.missing(pg, ledger), [(E2, S, 125691, "never applied")])

    def test_truncated_last_line_mid_status_is_not_treated_as_valid_entry(self):
        pg = d.parse_pg([f"{E}|{S}|125690", f"{E2}|{S}|125691"])
        for truncated in (f"{S}|{E2}|125691|1:6|o", f"{S}|{E2}|125691|1:6|", f"{S}|{E2}|125691|1:6|part"):
            ledger = d.parse_ledger([
                f"{S}|{E}|125690|1:5|ok\n",
                truncated,
            ])
            self.assertEqual(d.missing(pg, ledger), [(E2, S, 125691, "never applied")])

    def test_truncated_json_trailing_line_does_not_crash(self):
        pg = d.parse_pg([f"{E}|{S}|125690", f"{E2}|{S}|125691"])
        ledger = d.parse_ledger([
            f"{S}|{E}|125690|1:5|ok\n",
            '{"space":"' + S + '","edit":"' + E2,  # truncated mid-JSON
        ])
        self.assertEqual(d.missing(pg, ledger), [(E2, S, 125691, "never applied")])

    def test_duplicate_edit_ids_in_ledger(self):
        pg = d.parse_pg([f"{E}|{S}|125690"])
        # ok followed by ok
        self.assertEqual(
            d.missing(pg, d.parse_ledger([f"{S}|{E}|125690|1:5|ok", f"{S}|{E}|125690|1:5|ok"])),
            [],
        )
        # ok followed by partial: ok still wins
        self.assertEqual(
            d.missing(pg, d.parse_ledger([f"{S}|{E}|125690|1:5|ok", f"{S}|{E}|125690|1:5|partial"])),
            [],
        )
        # partial followed by partial: reported once as partial
        self.assertEqual(
            d.missing(pg, d.parse_ledger([f"{S}|{E}|125690|1:5|partial", f"{S}|{E}|125690|1:6|partial"])),
            [(E, S, 125690, "partial")],
        )
        # same edit id in two spaces tracked independently
        pg_two_spaces = d.parse_pg([f"{E}|{S}|125690", f"{E}|{S2}|125690"])
        self.assertEqual(
            d.missing(pg_two_spaces, d.parse_ledger([f"{S}|{E}|125690|1:5|ok"])),
            [(E, S2, 125690, "never applied")],
        )

    def test_duplicate_edit_ids_in_pg(self):
        # Identical duplicates (with different casing/hyphens) deduplicate to one row
        dashed_e = f"{E[:8]}-{E[8:12]}-{E[12:16]}-{E[16:20]}-{E[20:]}"
        pg = d.parse_pg([f"{E}|{S}|125690", f"{dashed_e.upper()}|{S.upper()}|125690"])
        self.assertEqual(d.missing(pg, {}), [(E, S, 125690, "never applied")])

        # Duplicate (edit, space) where one PG row has a block and another omits it must not crash
        pg_mixed = d.parse_pg([f"{E}|{S}", f"{E}|{S}|125690"])
        rows = d.missing(pg_mixed, {})
        self.assertEqual(
            rows,
            [
                (E, S, None, "never applied"),
                (E, S, 125690, "never applied"),
            ],
        )

    def test_main_cli_empty_truncated_and_absent_edits(self):
        with tempfile.TemporaryDirectory() as tmp:
            pg_path = os.path.join(tmp, "pg.txt")
            ledger_path = os.path.join(tmp, "applied-edits.log")

            # Empty ledger + PG edit absent from ledger -> exit 1, reports never applied
            with open(pg_path, "w") as f:
                f.write(f"{E}|{S}|125690\n")
            with open(ledger_path, "w") as f:
                pass
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                rc = d.main(["--pg", pg_path, "--ledger", ledger_path])
            self.assertEqual(rc, 1)
            self.assertEqual(out.getvalue(), f"{S}\t{E}\t125690\tnever applied\n")
            self.assertIn("1 edit(s) missing", err.getvalue())

            # Truncated last line in ledger file -> exit 1, reports only missing edit
            with open(pg_path, "w") as f:
                f.write(f"{E}|{S}|125690\n{E2}|{S}|125691\n")
            with open(ledger_path, "w") as f:
                f.write(f"{S}|{E}|125690|1:5|ok\n{S}|{E2}|125691|1:6|o")
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                rc = d.main(["--pg", pg_path, "--ledger", ledger_path])
            self.assertEqual(rc, 1)
            self.assertEqual(out.getvalue(), f"{S}\t{E2}\t125691\tnever applied\n")
            self.assertIn("1 edit(s) missing", err.getvalue())

            # Empty PG + empty ledger -> exit 0
            with open(pg_path, "w") as f:
                pass
            with open(ledger_path, "w") as f:
                pass
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                rc = d.main(["--pg", pg_path, "--ledger", ledger_path])
            self.assertEqual(rc, 0)
            self.assertEqual(out.getvalue(), "")
            self.assertIn("0 edit(s) missing", err.getvalue())


if __name__ == "__main__":
    unittest.main()
