#!/usr/bin/env bash
# Rehearsal plan for stage 6 gates 3 and 4 (outbox W-ZCFZ section 4; RUNBOOK section 14).
#
#   geodb/rehearse-intent-gates.sh --node 192.168.1.75:7447 --gate all            # prints the plan
#   geodb/rehearse-intent-gates.sh --node mac-mini.local:7447 --gate 3 --dry-run   # same
#
# Gate 3: SIGKILL hermes at four points; each must end with equal cards and no duplicate version.
# Gate 4: stop serve for 30 s and for 4 h while blocks stream; catch-up by rewind must complete.
#
# This script is rehearsal-ready, not runnable. The direct writer (hermes-pipeline writing into geo-db) does
# not exist yet, so there is no dual-write to kill. It only prints the plan. --execute is refused until the
# writer exists. It never calls kubectl and never reads a secret.
#
# It refuses any node address that names the live geodb service (svc/geodb, geodb-0, geodb-feeder, anything
# under .svc or .svc.cluster.local). Rehearsal nodes are the Mac Pro or the Mac mini Colima VM.
set -euo pipefail

die() { echo "rehearse-intent-gates: $*" >&2; exit 2; }

# Refuse the live geodb service. $1 is HOST or HOST:PORT. Matching is case-insensitive and covers the service
# (geodb), its pod and headless names (geodb-0, geodb-0.geodb), the feeder, and anything in the cluster DNS
# zone (.svc, .svc.cluster.local). GEODB_LIVE_HOSTS (space separated) adds more, e.g. a LoadBalancer IP.
refuse_live_host() {
  local h extra
  h="$(printf %s "$1" | tr '[:upper:]' '[:lower:]')"
  h="${h%%:*}"
  h="${h%.}"
  case "$h" in
    geodb|geodb-[0-9]*|geodb.*|geodb-feeder*|*.svc|*.svc.cluster.local|*.cluster.local)
      die "refusing $1: that is the live geodb service. Use a rehearsal node (Mac Pro or Mac mini VM)." ;;
  esac
  for extra in ${GEODB_LIVE_HOSTS:-}; do
    [[ "$h" != "$(printf %s "$extra" | tr '[:upper:]' '[:lower:]')" ]] || die "refusing $1: listed in GEODB_LIVE_HOSTS"
  done
}

usage() {
  cat >&2 <<USAGE
usage: $0 --node HOST[:PORT] [--gate 3|4|all] [--dry-run]
  --node   address of the rehearsal node (never the live geodb service)
  --gate   3 (kill test), 4 (serve outage drill) or all (default)
  --dry-run  print the planned steps (this is the only mode that works today)
USAGE
  exit 2
}

print_gate3() {
  cat <<'PLAN'

GATE 3: kill test. SIGKILL hermes at each of four points, restart it, wait for catch-up, then check.
Same pass check after every point: card count equal on the feeder-built store and the hermes-built store,
a byte-compare of the cards, and no entity with two rows for the same version.
  K1  after the Kafka ack, before the geo-db apply
        pass: after restart the edit is applied once; the apply counter shows duplicate=0 for it.
  K2  mid-chunk (some statements of one chunk applied)
        pass: the chunk is re-sent whole and the applied/duplicate counters add up to its statement count; no
        ConflictingStatementBody.
  K3  after the geo-db apply, before either cursor write
        pass: the replayed chunk is 100 percent duplicate; cards unchanged; both cursors advance after it.
  K4  between the two cursor writes (Kafka cursor written, geo-db cursor not)
        pass: restart resumes from the older cursor, re-applies as duplicates, ends with both cursors equal.
Each point is run three times. Any unequal card, duplicate version, or dead-letter growth fails the gate.
PLAN
}

print_gate4() {
  cat <<'PLAN'

GATE 4: serve outage drill. Stop serve on the rehearsal node while hermes keeps streaming blocks.
  D1  serve down 30 s, then up
  D2  serve down 4 h, then up
Pass check for each drill:
  - Kafka consumer lag and the hermes meta block key keep moving during the outage.
  - The hermes queue stays inside its bound (no growth past the configured limit, no drop).
  - After serve is back, catch-up by rewind (geodb/kafka-rewind.sh, RUNBOOK section 13) completes with
    the geo-db position equal to the Kafka head.
  - Cards equal the feeder-built store afterwards; no duplicate version.
PLAN
}

main() {
  local node="" gate=all execute=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --node) node="${2:-}"; shift 2 || usage ;;
      --gate) gate="${2:-}"; shift 2 || usage ;;
      --dry-run) execute=0; shift ;;
      --execute) execute=1; shift ;;
      *) usage ;;
    esac
  done
  [[ -n "$node" ]] || usage
  refuse_live_host "$node"
  case "$gate" in 3|4|all) ;; *) usage ;; esac
  if [[ $execute -eq 1 ]]; then
    die "--execute refused: the direct writer does not exist yet (dual-write precondition), so there is nothing to kill"
  fi
  echo "DRY RUN: nothing was run. Rehearsal node: $node"
  [[ "$gate" == 4 ]] || print_gate3
  [[ "$gate" == 3 ]] || print_gate4
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main "$@"; fi
