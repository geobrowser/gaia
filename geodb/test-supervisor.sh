#!/usr/bin/env bash
# Offline unit tests for geodb/supervisor.sh flag handling and lifecycle.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
fail=0
check() {
	if [[ "$2" == "$3" ]]; then
		echo "ok   $1"
	else
		echo "FAIL $1"
		echo "  want: $3"
		echo "  got:  $2"
		fail=1
	fi
}

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

run_case() {
	local name="$1"
	local help_mode="$2"
	local metrics_port="${3:-}"
	local case_dir="$tmp/$name"
	local bin_dir="$case_dir/bin"
	local data_dir="$case_dir/data"
	local args_file="$case_dir/args.txt"
	local secret_file="$case_dir/secret.hex"
	local cfg_file="$case_dir/serve.cfg"

	mkdir -p "$bin_dir" "$data_dir"
	printf '%064d\n' 0 >"$secret_file"
	printf 'version = 1\n' >"$cfg_file"

	# Use python3 so the mock installs a real SIGINT handler (overriding POSIX sh's
	# inherited SIG_IGN for background jobs, matching the real geodb-serve binary).
	cat >"$bin_dir/geodb-serve" <<MOCK
#!/usr/bin/env python3
import signal, sys, time

if len(sys.argv) > 1 and sys.argv[1] == "--help":
    mode = "$help_mode"
    if mode == "with-flag":
        print("Options:")
        print("  --allow-plaintext     Permit non-loopback listeners without confidential")
        sys.exit(0)
    elif mode == "without-flag":
        print("Options:")
        print("  --binding <path>      The binding file")
        sys.exit(0)
    else:
        print("unknown flag --help", file=sys.stderr)
        sys.exit(1)

with open("$args_file", "w", encoding="utf-8") as f:
    for arg in sys.argv[1:]:
        f.write(arg + "\n")

def handle_sig(signum, frame):
    sys.exit(0)

signal.signal(signal.SIGINT, handle_sig)
signal.signal(signal.SIGTERM, handle_sig)

print("node: 1111111111111111111111111111111111111111111111111111111111111111", flush=True)
print("sealer: 2222222222222222222222222222222222222222222222222222222222222222", flush=True)
while True:
    time.sleep(0.1)
MOCK
	chmod +x "$bin_dir/geodb-serve"

	local sup_pid=""
	PATH="$bin_dir:$PATH" \
	DATA_DIR="$data_dir" \
	GEODB_WRITER_KEYID="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" \
	GEODB_READER_KEYID="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" \
	GEODB_STORE_SECRET_FILE="$secret_file" \
	GEODB_CONFIG="$cfg_file" \
	GEODB_PROFILE="tiny" \
	GEODB_PORT="17447" \
	GEODB_METRICS_PORT="$metrics_port" \
	KUBERNETES_SERVICE_HOST="" \
		sh "$here/supervisor.sh" >"$case_dir/supervisor.out" 2>"$case_dir/supervisor.err" &
	sup_pid=$!

	local ready=0
	for _ in $(seq 1 50); do
		if [[ -e "$data_dir/ctl/serving" ]]; then
			ready=1
			break
		fi
		if ! kill -0 "$sup_pid" 2>/dev/null; then
			break
		fi
		sleep 0.1
	done

	kill -TERM "$sup_pid" 2>/dev/null || true
	local exited=0
	for _ in $(seq 1 50); do
		if ! kill -0 "$sup_pid" 2>/dev/null; then
			exited=1
			break
		fi
		sleep 0.1
	done
	if [[ "$exited" -eq 0 ]]; then
		kill -KILL "$sup_pid" 2>/dev/null || true
	fi
	local rc=0
	wait "$sup_pid" || rc=$?

	check "$name: reaches ready" "$ready" "1"
	check "$name: clean SIGTERM exit" "$rc" "0"
	check "$name: node-id written" "$(cat "$data_dir/ctl/node-id" 2>/dev/null || true)" \
		"1111111111111111111111111111111111111111111111111111111111111111"
	check "$name: sealer-id written" "$(cat "$data_dir/ctl/sealer-id" 2>/dev/null || true)" \
		"2222222222222222222222222222222222222222222222222222222222222222"
	check "$name: binding tcp listen" "$(grep -c '^listen = tcp:0\.0\.0\.0:17447$' "$data_dir/run/binding.txt" || true)" "1"
	if [[ -n "$metrics_port" ]]; then
		check "$name: binding http metrics listen" \
			"$(grep -c "^listen = http:0\\.0\\.0\\.0:${metrics_port} admits=anonymous routes=metrics,version$" "$data_dir/run/binding.txt" || true)" "1"
	fi
}

# 1. geodb-serve advertising --allow-plaintext receives the flag
run_case "with-flag" "with-flag"
check "with-flag: passes --allow-plaintext" \
	"$(grep -cx -- '--allow-plaintext' "$tmp/with-flag/args.txt" || true)" "1"

# 2. geodb-serve without --allow-plaintext (e.g. 99fdac58cf) does NOT receive it
run_case "without-flag" "without-flag"
check "without-flag: omits --allow-plaintext" \
	"$(grep -cx -- '--allow-plaintext' "$tmp/without-flag/args.txt" || true)" "0"

# 3. geodb-serve whose --help fails does NOT receive --allow-plaintext
run_case "help-fails" "help-fails"
check "help-fails: omits --allow-plaintext" \
	"$(grep -cx -- '--allow-plaintext' "$tmp/help-fails/args.txt" || true)" "0"

# 4. With GNU sed (Linux container), verify metrics HTTP listen is also emitted
if sed --version >/dev/null 2>&1; then
	run_case "with-metrics" "with-flag" "19091"
	check "with-metrics: passes --allow-plaintext" \
		"$(grep -cx -- '--allow-plaintext' "$tmp/with-metrics/args.txt" || true)" "1"
fi

# 5. A crashing serve keeps its log across restarts and the dying run's tail reaches stdout.
crash_case() {
	local case_dir="$tmp/crash"
	local bin_dir="$case_dir/bin"
	local data_dir="$case_dir/data"
	mkdir -p "$bin_dir" "$data_dir"
	printf '%064d\n' 0 >"$case_dir/secret.hex"
	printf 'version = 1\n' >"$case_dir/serve.cfg"
	cat >"$bin_dir/geodb-serve" <<'MOCK'
#!/bin/sh
if [ "${1:-}" = "--help" ]; then exit 0; fi
n=$(($(cat "$DATA_DIR/count" 2>/dev/null || echo 0) + 1))
echo "$n" >"$DATA_DIR/count"
echo "run-$n: starting"
i=1
while [ "$i" -le 60 ]; do echo "run-$n: line $i"; i=$((i + 1)); done
echo "run-$n: last words"
exit 139
MOCK
	chmod +x "$bin_dir/geodb-serve"
	local i
	for i in 1 2; do
		PATH="$bin_dir:$PATH" DATA_DIR="$data_dir" 			GEODB_WRITER_KEYID="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" 			GEODB_READER_KEYID="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" 			GEODB_STORE_SECRET_FILE="$case_dir/secret.hex" GEODB_CONFIG="$case_dir/serve.cfg" 			KUBERNETES_SERVICE_HOST="" 			sh "$here/supervisor.sh" >>"$case_dir/supervisor.out" 2>>"$case_dir/supervisor.err" || true
	done
	local out="$case_dir/supervisor.out" err="$case_dir/supervisor.err"
	check "crash: run 1 log kept as serve.log.1" 		"$(grep -c '^run-1: last words$' "$data_dir/run/serve.log.1" 2>/dev/null || true)" "1"
	check "crash: run 2 log is serve.log" 		"$(grep -c '^run-2: last words$' "$data_dir/run/serve.log" 2>/dev/null || true)" "1"
	check "crash: tail header printed once per crash" \
		"$(cat "$out" "$err" | grep -c '^geodb-supervisor: last 50 lines of serve.log (rc=139)$' || true)" "2"
	# The tail is the 50 lines after the header, so "line 12" (the first of the last 50 of 62) is in it, "line 11" is not.
	check "crash: tail starts at the 50-line boundary" \
		"$(cat "$out" "$err" | sed -n '/^geodb-supervisor: last 50 lines/,/^geodb-supervisor: geodb-serve exited/p' | head -n 52 | sed -n 2p)" "run-1: line 12"
	check "crash: rc and signal name logged" 		"$(grep -c 'exited (rc=139, signal=SEGV)' "$err" || true)" "2"
}
crash_case

# 6. Rotation is bounded: serve.log.5 is the oldest kept.
rot_dir="$tmp/rot"
mkdir -p "$rot_dir"
sed -n '/^rotate_serve_log()/,/^}/p' "$here/supervisor.sh" >"$tmp/rotate.sh"
for i in 1 2 3 4 5 6 7 8; do
	printf 'run-%s: last words\n' "$i" >"$rot_dir/serve.log"
	RUN="$rot_dir" sh -c '. "$1"; rotate_serve_log' sh "$tmp/rotate.sh"
done
check "rotate: keeps at most 5 old logs" "$(find "$rot_dir" -name 'serve.log.*' | wc -l | tr -d ' ')" "5"
check "rotate: oldest kept is run-3" "$(cat "$rot_dir/serve.log.5" 2>/dev/null || true)" "run-3: last words"
check "rotate: newest old is run-8" "$(cat "$rot_dir/serve.log.1" 2>/dev/null || true)" "run-8: last words"

exit "$fail"
