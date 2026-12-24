#!/usr/bin/env bash
# Fixture tests for scripts/pin-roll.sh: step 0 zero-migrate / wire-only bump classification and the step 5 check wait.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
pin_roll="$here/pin-roll.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# Stub external CLI tools so tests run offline and without cluster access.
mkdir -p "$tmp/bin" "$tmp/state"
cat > "$tmp/bin/kubectl" <<'EOF'
#!/usr/bin/env bash
echo "registry.digitalocean.com/geo/geodb:${MOCK_LIVE_PIN}"
EOF
for tool in jq gh doctl; do
  printf '#!/usr/bin/env bash\nexit 0\n' > "$tmp/bin/$tool"
done
chmod +x "$tmp/bin/kubectl" "$tmp/bin/jq" "$tmp/bin/gh" "$tmp/bin/doctl"

# Dummy roll_day_reads.sh (step 0 only checks that it exists).
printf '#!/usr/bin/env bash\nexit 0\n' > "$tmp/roll_day_reads.sh"
chmod +x "$tmp/roll_day_reads.sh"

# Build a real local bare origin + clone for geo-db.
git init -q --bare "$tmp/origin.git"
git clone -q "$tmp/origin.git" "$tmp/geo-db"
git -C "$tmp/geo-db" config user.email "test@example.com"
git -C "$tmp/geo-db" config user.name "Test"
git -C "$tmp/geo-db" checkout -q -b main

mkdir -p "$tmp/geo-db/src/format" "$tmp/geo-db/tests/server"

write_base_files() {
  cat > "$tmp/geo-db/src/format/fingerprint.zig" <<'EOF'
pub const Scope = enum {
    persistent,
    wire,
    both,
};

pub const Grammar = struct {
    name: []const u8,
    revision: u16,
    id: u16,
    pins: []const u8 = "",
    scope: Scope = .persistent,
    use: Use = .node,
};

pub const edit_body_pins = "grc20-v1";

pub const grammars = [_]Grammar{
    .{ .name = "payload_header", .revision = 4, .id = 1 },
    .{
        .name = "edit_body",
        .revision = 1,
        .id = 75,
        .pins = edit_body_pins,
        .scope = .both,
        .use = .writes,
    },
    .{ .name = "signature_envelope", .revision = 1, .id = 6, .scope = .both, .use = .always },
    .{ .name = "columnar_pax_page", .revision = 15, .id = 12 },
    .{ .name = "wire_payload", .revision = 23, .id = 64, .scope = .wire, .use = .always },
    .{ .name = "wire_mutate", .revision = 9, .id = 65, .scope = .wire, .use = .writes },
    // Revision 4: lexical fields carry a type filter.
    .{ .name = "wire_search", .revision = 4, .id = 76, .scope = .wire, .use = .search },
};

pub const persistent_revision: u16 = 10;
EOF
  cat > "$tmp/geo-db/tests/server/metrics_names.txt" <<'EOF'
geodb_requests_total
geodb_sessions_open
EOF
}

commit_on_main() {
  local msg="$1"
  git -C "$tmp/geo-db" add -A
  git -C "$tmp/geo-db" commit -q -m "$msg"
  git -C "$tmp/geo-db" push -q origin main main:dev
  git -C "$tmp/geo-db" rev-parse HEAD
}

write_base_files
BASE_FULL="$(commit_on_main "base pin")"
BASE_PIN="${BASE_FULL:0:10}"

# Helper to create a commit branched from BASE_FULL and pushed as origin/main (force-pushed per case).
make_case_commit() {
  local msg="$1"
  git -C "$tmp/geo-db" checkout -q -B main "$BASE_FULL"
  write_base_files
  "$2"
  git -C "$tmp/geo-db" add -A
  git -C "$tmp/geo-db" commit -q --allow-empty -m "$msg"
  git -C "$tmp/geo-db" push -q --force origin main
  git -C "$tmp/geo-db" rev-parse HEAD
}

run_step0() {
  local sha="$1"; shift
  PATH="$tmp/bin:$PATH" \
    MOCK_LIVE_PIN="$BASE_PIN" \
    GEODB="$tmp/geo-db" \
    RDR="$tmp/roll_day_reads.sh" \
    STATE_DIR="$tmp/state" \
    ISS837="$BASE_FULL" \
    bash "$pin_roll" "$sha" --only 0 "$@" 2>&1
}

expect_ok() {
  local desc="$1" sha="$2" pattern="$3"; shift 3
  local out rc=0
  out="$(run_step0 "$sha" "$@")" || rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "FAIL ($desc): expected exit 0, got $rc"
    echo "$out"
    exit 1
  fi
  if ! printf '%s\n' "$out" | grep -Fq -- "$pattern"; then
    echo "FAIL ($desc): output missing '$pattern'"
    echo "$out"
    exit 1
  fi
}

expect_fail() {
  local desc="$1" sha="$2" pattern="$3" forbid="${4:-}"; shift 3
  [ $# -gt 0 ] && shift
  local out rc=0
  out="$(run_step0 "$sha" "$@")" || rc=$?
  if [ "$rc" -eq 0 ]; then
    echo "FAIL ($desc): expected non-zero exit, got 0"
    echo "$out"
    exit 1
  fi
  if ! printf '%s\n' "$out" | grep -Fq -- "$pattern"; then
    echo "FAIL ($desc): output missing '$pattern'"
    echo "$out"
    exit 1
  fi
  if [ -n "$forbid" ] && printf '%s\n' "$out" | grep -Fq -- "$forbid"; then
    echo "FAIL ($desc): output unexpectedly matched '$forbid'"
    echo "$out"
    exit 1
  fi
}

# 1. Zero-migrate: unrelated file change only
mutate_unrelated() {
  echo "note" > "$tmp/geo-db/README.md"
}
SHA_ZERO="$(make_case_commit "zero-migrate" mutate_unrelated)"
expect_ok "zero-migrate dry-run" "$SHA_ZERO" "ok: zero-migrate"
expect_ok "zero-migrate execute" "$SHA_ZERO" "ok: zero-migrate" --execute

# 2. Wire-search-only bump (4 -> 5): never auto-pass, requires --accept-wire-bump
mutate_wire_search() {
  python3 - "$tmp/geo-db/src/format/fingerprint.zig" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read()
s = s.replace(
    '    // Revision 4: lexical fields carry a type filter.\n'
    '    .{ .name = "wire_search", .revision = 4, .id = 76, .scope = .wire, .use = .search },',
    '    // Revision 4: lexical fields carry a type filter.\n'
    '    // Revision 5: exact-name mode.\n'
    '    .{ .name = "wire_search", .revision = 5, .id = 76, .scope = .wire, .use = .search },',
)
open(p, "w").write(s)
PY
}
SHA_WIRE="$(make_case_commit "wire_search 4->5" mutate_wire_search)"
expect_fail "wire-only dry-run without flag refuses" "$SHA_WIRE" "wire-only bump: no store migrate" ""
expect_fail "wire-only execute without flag refuses" "$SHA_WIRE" "wire-only bump: no store migrate" "" --execute
expect_fail "wire-only dry-run names --accept-wire-bump" "$SHA_WIRE" "--accept-wire-bump" ""
expect_ok "wire-only dry-run with --accept-wire-bump" "$SHA_WIRE" "wire-only bump: no store migrate" --accept-wire-bump
expect_ok "wire-only execute with --accept-wire-bump" "$SHA_WIRE" "wire-only bump: no store migrate" --execute --accept-wire-bump

# 3. Wire-search bump + metrics_names.txt additions (live roll shape)
mutate_wire_and_metrics() {
  mutate_wire_search
  cat >> "$tmp/geo-db/tests/server/metrics_names.txt" <<'EOF'
geodb_node_lock_holds_total
geodb_search_stage_duration_us_count{stage}
EOF
}
SHA_WIRE_METRICS="$(make_case_commit "wire_search 4->5 + metrics" mutate_wire_and_metrics)"
expect_fail "wire-only + metrics without flag refuses" "$SHA_WIRE_METRICS" "wire-only bump: no store migrate" ""
expect_ok "wire-only + metrics with --accept-wire-bump" "$SHA_WIRE_METRICS" "wire-only bump: no store migrate" --accept-wire-bump
expect_ok "wire-only + metrics execute with --accept-wire-bump" "$SHA_WIRE_METRICS" "wire-only bump: no store migrate" --execute --accept-wire-bump

# 4. Persistent grammar bump (default scope = .persistent): refused even with --accept-wire-bump
mutate_persistent_grammar() {
  python3 - "$tmp/geo-db/src/format/fingerprint.zig" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read().replace(
    '.{ .name = "columnar_pax_page", .revision = 15, .id = 12 },',
    '.{ .name = "columnar_pax_page", .revision = 16, .id = 12 },',
)
open(p, "w").write(s)
PY
}
SHA_PERSIST="$(make_case_commit "persistent grammar bump" mutate_persistent_grammar)"
expect_fail "persistent grammar refused with --accept-wire-bump" "$SHA_PERSIST" "NOT a zero-migrate roll" "wire-only bump: no store migrate" --accept-wire-bump
expect_fail "persistent grammar execute refused with --accept-wire-bump" "$SHA_PERSIST" "NOT a zero-migrate roll" "wire-only bump: no store migrate" --execute --accept-wire-bump

# 5. persistent_revision bump: refused even with --accept-wire-bump
mutate_persistent_rev() {
  python3 - "$tmp/geo-db/src/format/fingerprint.zig" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read().replace("persistent_revision: u16 = 10;", "persistent_revision: u16 = 11;")
open(p, "w").write(s)
PY
}
SHA_PREV="$(make_case_commit "persistent_revision 10->11" mutate_persistent_rev)"
expect_fail "persistent_revision refused with --accept-wire-bump" "$SHA_PREV" "NOT a zero-migrate roll" "wire-only bump: no store migrate" --accept-wire-bump

# 6. scope = .both grammar bump: refused even with --accept-wire-bump
mutate_both_scope() {
  python3 - "$tmp/geo-db/src/format/fingerprint.zig" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read().replace(
    '.{ .name = "signature_envelope", .revision = 1, .id = 6, .scope = .both, .use = .always },',
    '.{ .name = "signature_envelope", .revision = 2, .id = 6, .scope = .both, .use = .always },',
)
open(p, "w").write(s)
PY
}
SHA_BOTH="$(make_case_commit "both-scope bump" mutate_both_scope)"
expect_fail "both-scope grammar refused with --accept-wire-bump" "$SHA_BOTH" "NOT a zero-migrate roll" "wire-only bump: no store migrate" --accept-wire-bump

# 7. wire_payload bump (23 -> 24): refused even with --accept-wire-bump
mutate_wire_payload() {
  python3 - "$tmp/geo-db/src/format/fingerprint.zig" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read().replace(
    '.{ .name = "wire_payload", .revision = 23, .id = 64, .scope = .wire, .use = .always },',
    '.{ .name = "wire_payload", .revision = 24, .id = 64, .scope = .wire, .use = .always },',
)
open(p, "w").write(s)
PY
}
SHA_WPAYLOAD="$(make_case_commit "wire_payload 23->24" mutate_wire_payload)"
expect_fail "wire_payload bump refused with --accept-wire-bump" "$SHA_WPAYLOAD" "NOT a zero-migrate roll" "wire-only bump: no store migrate" --accept-wire-bump

# 8. Non-grammar code change alongside wire_search bump: fails closed even with --accept-wire-bump
mutate_non_grammar_code() {
  mutate_wire_search
  python3 - "$tmp/geo-db/src/format/fingerprint.zig" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read().replace('edit_body_pins = "grc20-v1";', 'edit_body_pins = "grc20-v2";')
open(p, "w").write(s)
PY
}
SHA_CODE="$(make_case_commit "wire_search + edit_body_pins change" mutate_non_grammar_code)"
expect_fail "non-grammar code change refused with --accept-wire-bump" "$SHA_CODE" "NOT a zero-migrate roll" "wire-only bump: no store migrate" --accept-wire-bump

# 9. metrics_names.txt-only diff (no wire bump): never auto-pass; added names pass only with --accept-added-metrics
mutate_metrics_only() {
  echo "geodb_extra_metric_total" >> "$tmp/geo-db/tests/server/metrics_names.txt"
}
SHA_METRICS="$(make_case_commit "metrics only" mutate_metrics_only)"
expect_fail "metrics-only without flag refuses" "$SHA_METRICS" "metrics added only: no store migrate" "wire-only bump: no store migrate"
expect_fail "metrics-only with --accept-wire-bump still refuses" "$SHA_METRICS" "metrics added only: no store migrate" "wire-only bump: no store migrate" --accept-wire-bump
expect_ok "metrics added with --accept-added-metrics" "$SHA_METRICS" "accepted via --accept-added-metrics" --accept-added-metrics

mutate_metrics_removed() {
  printf 'geodb_requests_total\ngeodb_new_total\n' > "$tmp/geo-db/tests/server/metrics_names.txt"
}
SHA_METRICS_GONE="$(make_case_commit "metric removed" mutate_metrics_removed)"
expect_fail "removed metric refused with --accept-added-metrics" "$SHA_METRICS_GONE" "NOT a zero-migrate roll" "metrics added only" --accept-added-metrics
expect_fail "persistent grammar refused with --accept-added-metrics" "$SHA_PERSIST" "NOT a zero-migrate roll" "metrics added only" --accept-added-metrics

# 9b. A commit on neither main nor dev is refused; one on dev only is accepted.
git -C "$tmp/geo-db" checkout -q -B side "$BASE_FULL"
git -C "$tmp/geo-db" commit -q --allow-empty -m "side"
SHA_SIDE="$(git -C "$tmp/geo-db" rev-parse HEAD)"
expect_fail "commit on neither branch refused" "$SHA_SIDE" "is NOT on origin/main or origin/dev" ""
git -C "$tmp/geo-db" push -q --force origin side:dev
expect_ok "commit on dev only accepted" "$SHA_SIDE" "is on origin/dev"

# 10. --from N>5 with the live pin already equal to the target (state after the pin PR merges and deploy-v2-on-merge runs)
run_resume() { # <sha> <args...>; kubectl stub reports the live pin as the target
  local sha="$1"; shift
  PATH="$tmp/bin:$PATH" MOCK_LIVE_PIN="${sha:0:10}" GEODB="$tmp/geo-db" RDR="$tmp/roll_day_reads.sh" \
    STATE_DIR="$tmp/state" bash "$pin_roll" "$sha" "$@" 2>&1
}
RS=0123456789abcdef0123456789abcdef01234567
out="$(run_resume "$RS" --execute 2>&1)" && { echo "FAIL (live==target from step 0 must refuse)"; echo "$out"; exit 1; }
printf '%s' "$out" | grep -Fq "live pin is already" || { echo "FAIL (live==target message)"; echo "$out"; exit 1; }
out="$(run_resume "$RS" --execute --from 99 2>&1)" && { echo "FAIL (resume without state or OLD_PIN must refuse)"; echo "$out"; exit 1; }
printf '%s' "$out" | grep -Fq "no $tmp/state/${RS:0:10}.env" || { echo "FAIL (resume without state message)"; echo "$out"; exit 1; }
printf 'PREV_PIN=aaaaaaaaaa\nNEW_PIN=%s\n' "${RS:0:10}" > "$tmp/state/${RS:0:10}.env"
out="$(run_resume "$RS" --execute --from 99 2>&1)" || { echo "FAIL (--from 6 style resume with state must proceed)"; echo "$out"; exit 1; }
printf '%s' "$out" | grep -Fq "roll: aaaaaaaaaa -> ${RS:0:10}" || { echo "FAIL (resume roll line)"; echo "$out"; exit 1; }
grep -Fq PREV_PIN=aaaaaaaaaa "$tmp/state/${RS:0:10}.env" || { echo "FAIL (state file overwritten)"; exit 1; }

# 11. Step 5 check wait. The functions are sourced on their own, with gh and sleep stubbed: GitHub adds check runs to a
# PR gradually, so a list in which everything has passed can still be missing most of the checks.
mkdir -p "$tmp/wait/bin"
cat > "$tmp/wait/bin/gh" <<'EOF'
#!/usr/bin/env bash
case "$*" in *"--json state"*) echo MERGED; exit 0 ;; esac
# the Nth call answers with the Nth response file; the last one repeats
n=$(( $(cat "$WAIT_DIR/calls" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$WAIT_DIR/calls"
while [ ! -f "$WAIT_DIR/$n.json" ] && [ "$n" -gt 1 ]; do n=$((n-1)); done
cat "$WAIT_DIR/$n.json"
EOF
printf '#!/usr/bin/env bash\nexit 0\n' > "$tmp/wait/bin/sleep"
chmod +x "$tmp/wait/bin/gh" "$tmp/wait/bin/sleep"
{
  grep -E '^(say|fail)\(\)' "$pin_roll"
  sed -n '/^wait_until()/,/^}/p' "$pin_roll"
  sed -n '/^pr_pin()/,/^# true once a freshly fetched/p' "$pin_roll" | sed '1,/^}/d'
} > "$tmp/wait/funcs.sh"

run() { echo "{\"name\":\"$1\",\"workflowName\":\"${4:-$1}\",\"status\":\"$2\",\"conclusion\":\"${3:-}\"}"; }
rollup() { local IFS=,; echo "{\"statusCheckRollup\":[$*]}"; }
ok_a="$(run lint COMPLETED SUCCESS)"
ok_b="$(run test COMPLETED SUCCESS)"
busy_b="$(run test IN_PROGRESS)"
gate_ok="$(run ci-gate COMPLETED SUCCESS)"
gate_busy="$(run ci-gate IN_PROGRESS)"

wait_failures=0
wait_case() { # <desc> <want-rc> <want-gh-calls> <pattern> <response>...
  local desc="$1" want_rc="$2" want_calls="$3" pattern="$4" dir i=0 r out rc=0 calls; shift 4
  dir="$(mktemp -d "$tmp/wait/case.XXXXXX")"
  for r in "$@"; do i=$((i+1)); printf '%s\n' "$r" > "$dir/$i.json"; done
  out="$(PATH="$tmp/wait/bin:$PATH" WAIT_DIR="$dir" bash -c '
    set -uo pipefail; EXEC=1; REPO=o/r; WAIT_PR_S=60; DRY_STOPS=0
    . "$1"; pr_wait 7' _ "$tmp/wait/funcs.sh" 2>&1)" || rc=$?
  calls="$(cat "$dir/calls" 2>/dev/null || echo 0)"
  if [ "$rc" -ne "$want_rc" ] || [ "$calls" -ne "$want_calls" ] || ! printf '%s\n' "$out" | grep -Fq -- "$pattern"; then
    echo "FAIL (check wait: $desc): want exit $want_rc after $want_calls polls with '$pattern'; got exit $rc after $calls"
    printf '%s\n' "$out" | sed 's/^/    /'
    wait_failures=$((wait_failures+1))
  fi
}

# with WAIT_PR_S=60 a wait that never ends polls 5 times
wait_case "waits for checks that are not registered yet" 0 3 "PR #7 checks green" \
  "$(rollup "$ok_a")" "$(rollup "$ok_a" "$busy_b" "$gate_busy")" "$(rollup "$ok_a" "$ok_b" "$gate_ok")"
wait_case "an unfinished check is not green" 0 2 "PR #7 checks green" \
  "$(rollup "$busy_b" "$gate_ok")" "$(rollup "$ok_b" "$gate_ok")"
wait_case "empty list and unreadable answer are retried" 0 3 "PR #7 checks green" \
  "$(rollup)" "" "$(rollup "$gate_ok")"
wait_case "skipped and neutral pass" 0 1 "all 3 checks finished" \
  "$(rollup "$(run find COMPLETED SKIPPED)" "$(run scan COMPLETED NEUTRAL)" "$gate_ok")"
wait_case "no ci-gate is never green" 1 5 "the ci-gate check has not appeared" "$(rollup "$ok_a" "$ok_b")"
wait_case "a job called ci-gate in another workflow is not the gate" 1 5 "the ci-gate check has not appeared" \
  "$(rollup "$(run ci-gate COMPLETED SUCCESS other)")"
wait_case "timeout names what is unfinished" 1 5 "timed out after 60s waiting for PR #7 checks: 1 unfinished: test / test" \
  "$(rollup "$busy_b" "$gate_ok")"
for c in FAILURE CANCELLED TIMED_OUT ACTION_REQUIRED STARTUP_FAILURE STALE; do
  wait_case "$c stops at once" 1 1 "failed check: test / test=$c" \
    "$(rollup "$(run test COMPLETED "$c")" "$gate_busy")"
done
wait_case "a skipped ci-gate is not green" 1 1 "ci-gate / ci-gate=SKIPPED" "$(rollup "$ok_a" "$(run ci-gate COMPLETED SKIPPED)")"
wait_case "pending commit status waits" 0 2 "PR #7 checks green" \
  "$(rollup '{"context":"ext","state":"PENDING"}' "$gate_ok")" "$(rollup '{"context":"ext","state":"SUCCESS"}' "$gate_ok")"
wait_case "failed commit status stops at once" 1 1 "failed check: ext=ERROR" "$(rollup '{"context":"ext","state":"ERROR"}' "$gate_ok")"
# deploy-v2-on-merge rolls a pin by itself unless the merge commit says [manual-roll]
wait_case "merge instruction holds the auto roll" 0 1 '(#7) [manual-roll]"' "$(rollup "$gate_ok")"
if grep -Eiq 'merging deploys nothing|is excluded from deploy-v2-on-merge' "$pin_roll"; then
  echo "FAIL (stale merge text in pin-roll.sh)"; wait_failures=$((wait_failures+1))
fi
# the gate the script waits for must still be the workflow and job of that name
gate_yml="$here/../.github/workflows/ci-gate.yml"
if ! grep -q '^name: ci-gate$' "$gate_yml" || ! grep -q '^  ci-gate:$' "$gate_yml"; then
  echo "FAIL (ci-gate workflow or job renamed; update PR_GATE in pin-roll.sh)"; wait_failures=$((wait_failures+1))
fi
[ "$wait_failures" -eq 0 ] || { echo "$wait_failures check-wait test(s) failed"; exit 1; }

echo "pin-roll tests passed"
