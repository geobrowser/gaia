import contextlib
import importlib.util
import io
import json
import os
import subprocess
import tempfile
import unittest
from unittest import mock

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

    def test_parse_card_frames_raises_on_refusal_frame(self):
        sid = s.conforming_id("statement", R)
        err = "refused: busy\n"
        out = b"ready\n" + f"-{len(err)}\n{err}".encode()
        with self.assertRaisesRegex(RuntimeError, "refused"):
            s.parse_card_frames(out, [(A, "g1", s.conforming_id("entity", "f" * 32), {R: sid})])

    def test_unmapped_space_is_reported_not_skipped(self):
        r = s.find_gaps([row(R, A), row(R, B)], {(A, R)}, unmapped={B})
        self.assertEqual(r["gaps"][0]["kind"], "unmapped-space")


class Cli(unittest.TestCase):
    def test_holds_subcommand_runs_holds_path_with_cmd_option(self):
        sid = s.conforming_id("statement", R)
        eid = s.conforming_id("entity", "f" * 32)
        frame_a = f"x\ty\t{sid}\t{eid}\n"
        pipe_out = b"ready\n" + f"+{len(frame_a)}\n{frame_a}".encode() + b"+0\n"

        with tempfile.TemporaryDirectory() as td:
            rel_path = os.path.join(td, "relations.tsv")
            map_path = os.path.join(td, "space-map.json")
            with open(rel_path, "w") as f:
                f.write("relation\tspace\tfrom\tkey\n")
                f.write(f"{R}\t{A}\t{'f' * 32}\t{KEY}\n")
                f.write(f"{R}\t{B}\t{'f' * 32}\t{KEY}\n")
            with open(map_path, "w") as f:
                json.dump({A: "g1", B: "g2"}, f)

            stdout = io.StringIO()
            stderr = io.StringIO()
            with mock.patch.object(
                s.subprocess,
                "run",
                return_value=subprocess.CompletedProcess(["fake-client"], 0, stdout=pipe_out, stderr=b""),
            ) as run_mock, contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                rc = s.main(["holds", "--relations", rel_path, "--space-map", map_path, "--cmd", "fake-client --arg pipe"])

        self.assertEqual(rc, 0)
        run_mock.assert_called_once()
        self.assertEqual(run_mock.call_args.args[0], ["fake-client", "--arg", "pipe"])
        self.assertEqual(stdout.getvalue().splitlines(), [f"{A}|{R}"])


if __name__ == "__main__":
    unittest.main()
