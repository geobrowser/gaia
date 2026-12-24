#!/usr/bin/env bash
# Fixture tests for scripts/pin-roll.sh step 0 zero-migrate / wire-only bump classification.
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

echo "pin-roll step 0 tests passed"
