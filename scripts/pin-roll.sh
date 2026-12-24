#!/usr/bin/env bash
# pin-roll.sh <sha> [--execute] [--rollback] [--accept-wire-bump] [--accept-added-metrics] [--from <step>] [--only <step>]
#
# One-command geodb pin roll. DRY-RUN IS THE DEFAULT:
# read-only checks run for real, every mutating command is printed as "WOULD: ..." and a failed gate prints
# "WOULD STOP: ..." and continues so one dry run shows the whole plan. With --execute the first failure stops.
#
# Steps (zero-migrate image swap, same persistent_revision and wire_payload; a persistent change needs the RUNBOOK migrate path instead):
#   0 preflight   ancestry on geo-db dev or main, zero-migrate / wire-only bump gate, live pin, tools
#                 (--accept-wire-bump is required to proceed on a wire-only bump; never auto-passes and never overrides persistent changes)
#                 (--accept-added-metrics is the same for a roll whose only gated change is added metric names)
#   1 image       registry tag geodb:<sha10>; if absent dispatch build-geodb-image.yml and wait (bounded)
#   2 reads       roll_day_reads pre-roll + before
#   3 snapshot    VolumeSnapshots preroll-<sha10>-{geodb-feeder-state,data-geodb-0}, wait readyToUse
#   4 retain      patch the geodb-feeder-state PV reclaimPolicy Delete -> Retain (data-geodb-0 PV already Retain)
#   5 pin PR      branch ohohoreilly/pin-<sha10> off origin/main, pin sed in all files but RUNBOOK (pins row by hand-line sed), lint, PR;
#                 then WAITS (bounded) until the ci-gate check has succeeded and every check listed on the PR has finished OK
#                 (a failed check stops at once), then for the PR to be MERGED. Merge with [manual-roll] in the commit
#                 message: without it deploy-v2-on-merge rolls serve, the touched services and api on its own
#   6 serve       deploy-v2 geodb-serve (tag ignored), rollout, roll_day_reads after-serve
#   7 clients     deploy-v2 for the 12 client services, each at the tag it already runs, api LAST; roll_day_reads after-client N after each
#   8 proof       roll_day_reads after-client 27 (28 rows at <sha10>), refusals, flags untouched
# --rollback      revert PR to the old pin (read from the state file) then the same dispatches in REVERSE (api first ... geodb-feeder, serve last)
#
# NEVER touches *_SERVE, serve-mode, claim-source, read-source, GRAPHQL_GATEWAY_FIELDS or the geodb-read-source ConfigMap:
# the script only reads, snapshots, patches one PV, opens one PR, and dispatches build-geodb-image / deploy-v2. deploy-v2
# itself carries a 24h read-flip freeze preflight that reads that ConfigMap; this script does not.
#
# Env: CTX (do-nyc2-geo-testnet-k8s) NS (gaia) GAIA (~/code/gaia) GEODB (~/code/geo-db) REPO (geobrowser/gaia)
#      OLD_PIN (default: live serve tag, or the state file) WIRE_PIN/WIRE_NEW (23/23) WAIT_IMAGE_S (1800) WAIT_RUN_S (1200)
#      WAIT_PR_S (3600) WAIT_SNAP_S (600) STATE_DIR (${XDG_STATE_HOME:-$HOME/.local/state}/geodb-pin-roll)
set -uo pipefail

CTX=${CTX:-do-nyc2-geo-testnet-k8s}; NS=${NS:-gaia}
GAIA=${GAIA:-$HOME/code/gaia}; GEODB=${GEODB:-$HOME/code/geo-db}; REPO=${REPO:-geobrowser/gaia}
RDR=${RDR:-$GEODB/tools/roll_day_reads.sh}
STATE_DIR=${STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/geodb-pin-roll}
WAIT_IMAGE_S=${WAIT_IMAGE_S:-1800}; WAIT_RUN_S=${WAIT_RUN_S:-1200}; WAIT_PR_S=${WAIT_PR_S:-3600}; WAIT_SNAP_S=${WAIT_SNAP_S:-600}
WIRE_PIN=${WIRE_PIN:-23}; WIRE_NEW=${WIRE_NEW:-23}
ISS837=${ISS837:-734a950889}
# Order: dispatched top to bottom on a roll, bottom to top on rollback. api is last on a roll.
CLIENTS="geodb-feeder hermes-ipfs-cache hermes-pipeline topology-indexer vote-indexer search-indexer notification-indexer delivery-worker ranking-indexer scoring-service proposal-executor api"

usage() { sed -n '2,3p' "$0" >&2; exit 2; }
SHA=""; EXEC=0; ROLLBACK=0; ACCEPT_WIRE_BUMP=0; ACCEPT_ADDED_METRICS=0; FROM=0; ONLY=""
while [ $# -gt 0 ]; do
  case $1 in
    --execute) EXEC=1 ;; --dry-run) EXEC=0 ;; --rollback) ROLLBACK=1 ;;
    --accept-wire-bump) ACCEPT_WIRE_BUMP=1 ;;
    --accept-added-metrics) ACCEPT_ADDED_METRICS=1 ;;
    --from) FROM=${2:-}; shift ;; --only) ONLY=${2:-}; shift ;;
    -h|--help) usage ;;
    -*) echo "unknown flag $1" >&2; usage ;;
    *) SHA=$1 ;;
  esac; shift
done
case $SHA in [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]*) ;; *) echo "need a hex sha" >&2; usage ;; esac
[ -n "${FROM//[0-9]/}" ] && { echo "--from needs a number" >&2; exit 2; }

MODE=DRY-RUN; [ $EXEC = 1 ] && MODE=EXECUTE
say()  { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
step() { say "=== STEP $1: $2 ($MODE)"; }
# stop on first failure when executing; in dry-run report and carry on
fail() { if [ $EXEC = 1 ]; then say "FAILED: $*"; exit 1; else say "WOULD STOP: $*"; DRY_STOPS=$((DRY_STOPS+1)); return 1; fi; }
DRY_STOPS=0
# mutating command: printed in dry-run, run when executing (stop on failure)
mut() { say "DO: $*"; if [ $EXEC = 1 ]; then "$@" || { say "FAILED (exit $?): $*"; exit 1; }; else say "WOULD: (not run)"; fi; }
# read-only command: always run, retried (kubectl is flaky)
K() { local i out rc; for i in 1 2 3 4; do out=$(kubectl --context="$CTX" -n "$NS" "$@" 2>&1); rc=$?; [ $rc = 0 ] && { printf '%s\n' "$out"; return 0; }; sleep 2; done; printf '%s\n' "$out" >&2; return $rc; }
wanted() { [ -n "$ONLY" ] && { [ "$ONLY" = "$1" ]; return; }; [ "$1" -ge "$FROM" ]; }

for t in kubectl jq git gh doctl python3; do command -v $t >/dev/null || { echo "$t is required" >&2; exit 2; }; done
[ -x "$RDR" ] || [ -f "$RDR" ] || { echo "roll_day_reads.sh not found at $RDR" >&2; exit 2; }
S10=${SHA:0:10}
mkdir -p "$STATE_DIR"; STATE=$STATE_DIR/$S10.env
live_serve_tag() { K get sts geodb -o jsonpath='{.spec.template.spec.containers[?(@.name=="serve")].image}' | sed 's/.*://'; }
# tag a gaia service already runs: first container image whose repo name is the service name (full 40-char gaia sha)
tagof() { # <service>
  local svc=$1 kind name
  case $svc in
    geodb-feeder) kind=deploy ;; search-indexer) kind=sts ;; scoring-service|proposal-executor) kind=cronjob ;; *) kind=deploy ;;
  esac
  K get $kind "$svc" -o json | jq -r --arg s "$svc" '[(.spec.template.spec.containers[]?, .spec.jobTemplate.spec.template.spec.containers[]?)|.image|select(test("/geo/"+$s+":"))]|first|sub(".*:";"")'
}
rdr() { say "READ: roll_day_reads.sh $*"; PIN_TAG=$PIN PIN_WIRE=$WIRE_PIN NEW_WIRE=$WIRE_NEW bash "$RDR" "$@"; local rc=$?; [ $rc = 0 ] || fail "roll_day_reads $* exit $rc"; return 0; }
rows_at() { # count of geodb image rows at a tag across workload specs
  K get deploy,sts,cronjob,daemonset -o json | jq -r --arg t "$1" '[.items[]|(.spec.template.spec.containers[]?,.spec.template.spec.initContainers[]?,.spec.jobTemplate.spec.template.spec.containers[]?,.spec.jobTemplate.spec.template.spec.initContainers[]?)|.image|select(test("/geo/geodb:"+$t+"$"))]|length'
}
wait_until() { # <seconds> <description> <cmd...>   bounded poll every 15s
  local lim=$1 d=$2 waited=0; shift 2
  while ! "$@" >/dev/null 2>&1; do
    [ $waited -ge "$lim" ] && { fail "timed out after ${lim}s waiting for $d"; return 1; }
    sleep 15; waited=$((waited+15))
  done; say "ok: $d"; return 0
}
dispatch_and_wait() { # <workflow> <rollout-desc> [-f k=v ...]   dispatch, find the run, bounded wait for success
  local wf=$1; shift
  local ts; ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  mut gh workflow run "$wf" --repo "$REPO" --ref main "$@"
  [ $EXEC = 1 ] || return 0
  local id="" i
  for i in 1 2 3 4 5 6 7 8; do
    sleep 8
    id=$(gh run list --repo "$REPO" --workflow "$wf" --event workflow_dispatch --json databaseId,createdAt --limit 10 2>/dev/null | jq -r --arg t "$ts" '[.[]|select(.createdAt>=$t)]|sort_by(.createdAt)|last|.databaseId // empty')
    [ -n "$id" ] && break
  done
  [ -n "$id" ] || { say "FAILED: no run of $wf found after dispatch"; exit 1; }
  say "run $id: https://github.com/$REPO/actions/runs/$id"
  local waited=0 st
  while :; do
    st=$(gh run view "$id" --repo "$REPO" --json status,conclusion 2>/dev/null | jq -r '.status+"/"+(.conclusion//"")')
    case $st in completed/success) say "run $id success"; return 0 ;; completed/*) say "FAILED: run $id $st"; exit 1 ;; esac
    [ $waited -ge "$WAIT_RUN_S" ] && { say "FAILED: run $id still $st after ${WAIT_RUN_S}s"; exit 1; }
    sleep 15; waited=$((waited+15))
  done
}
deploy() { # <service> <tag>
  dispatch_and_wait deploy-v2.yml -f service="$1" -f tag="$2" -f cluster=geo-testnet-k8s
}
rollout() { # <kind/name>  read-only wait
  [ $EXEC = 1 ] || { say "WOULD: kubectl rollout status $1 (read)"; return 0; }
  kubectl --context="$CTX" -n "$NS" rollout status "$1" --timeout=600s || { say "FAILED: rollout $1"; exit 1; }
}
kick_unready_geodb() { # an image swap does not replace a geodb-0 that is not Ready (crash-loop); delete it so the sts recreates it at the reverted image
  [ $EXEC = 1 ] || { say "WOULD: if geodb-0 is not Ready on the reverted image within 90s, kubectl delete pod geodb-0 (sts recreates it, ~26s in rehearsal)"; return 0; }
  local w=0
  while [ $w -lt 90 ]; do
    r=$(kubectl --context="$CTX" -n "$NS" get pod geodb-0 -o jsonpath='{.status.containerStatuses[0].ready}' 2>/dev/null)
    [ "$r" = true ] && return 0; sleep 10; w=$((w+10))
  done
  say "geodb-0 not Ready after 90s: deleting the pod so the statefulset recreates it"
  kubectl --context="$CTX" -n "$NS" delete pod geodb-0 --wait=false || { say "FAILED: delete pod geodb-0"; exit 1; }
}
rollout_of() { case $1 in geodb-feeder) echo deployment/geodb-feeder ;; search-indexer) echo statefulset/search-indexer ;; scoring-service|proposal-executor) echo "" ;; *) echo deployment/$1 ;; esac; }

# ---------------------------------------------------------------------------------------------------------------- state / pins
LIVE=$(live_serve_tag) || { echo "cannot read live serve tag" >&2; exit 2; }
if [ $ROLLBACK = 1 ]; then
  [ -f "$STATE" ] && . "$STATE"
  OLD_PIN=${OLD_PIN:-${PREV_PIN:-}}
  [ -n "$OLD_PIN" ] || { echo "rollback needs the old pin: no $STATE; set OLD_PIN=<sha10>" >&2; exit 2; }
  PIN=$S10; TARGET=$OLD_PIN          # live pin is the roll's tag; rolling back to OLD_PIN
else
  # Resuming after step 5 (--from N>5 or --only N>5): the pin PR is merged and deploy-v2-on-merge has already moved the
  # live serve tag to the target, so live == target is the expected state. The old pin then comes from the state file.
  RESUME=0
  if [ "$LIVE" = "$S10" ] && ! wanted 5; then
    RESUME=1
    [ -f "$STATE" ] && . "$STATE"
    OLD_PIN=${OLD_PIN:-${PREV_PIN:-}}
    [ -n "$OLD_PIN" ] || { echo "live pin is already $S10 and there is no $STATE: set OLD_PIN=<sha10 of the previous pin> to resume" >&2; exit 1; }
  fi
  OLD_PIN=${OLD_PIN:-$LIVE}
  PIN=$OLD_PIN; TARGET=$S10
  if [ $EXEC = 1 ] && [ $RESUME = 0 ]; then
    [ "$LIVE" = "$OLD_PIN" ] || { echo "live serve tag $LIVE is not OLD_PIN $OLD_PIN; refusing" >&2; exit 1; }
    [ "$LIVE" != "$S10" ] || { echo "live pin is already $S10" >&2; exit 1; }
    printf 'PREV_PIN=%s\nNEW_PIN=%s\nSTARTED=%s\n' "$OLD_PIN" "$S10" "$(date -u +%FT%TZ)" > "$STATE"
  fi
fi
say "pin-roll $MODE sha=$SHA live_serve=$LIVE roll: $PIN -> $TARGET ctx=$CTX ns=$NS"
[ $EXEC = 1 ] || say "(dry-run: reads run for real; mutating commands are printed, not run; a gate that would stop prints WOULD STOP)"

# ---------------------------------------------------------------------------------------------------------------- 0 preflight
GATE0_OUTCOME="zero-migrate"
GATE0_DETAIL=""
classify_gate0() { # <old-rev> <new-rev>  prints "<kind>\t<detail>" where kind is wire_only | migrate | other
  local old_rev=$1 new_rev=$2 metrics_changed=0
  git -C "$GEODB" diff --quiet "$old_rev" "$new_rev" -- tests/server/metrics_names.txt || metrics_changed=1
  python3 - "$GEODB" "$old_rev" "$new_rev" "$metrics_changed" <<'PY'
import re
import subprocess
import sys

geodb, old_rev, new_rev, metrics_changed = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4] == "1"


def git_show(rev, path):
    r = subprocess.run(
        ["git", "-C", geodb, "show", f"{rev}:{path}"],
        capture_output=True,
        text=True,
    )
    if r.returncode != 0:
        return None
    return r.stdout


def strip_comments(src):
    out = []
    i, n = 0, len(src)
    in_str = False
    while i < n:
        c = src[i]
        if in_str:
            out.append(c)
            if c == "\\" and i + 1 < n:
                out.append(src[i + 1])
                i += 2
                continue
            if c == '"':
                in_str = False
            i += 1
            continue
        if c == '"':
            in_str = True
            out.append(c)
            i += 1
            continue
        if c == "/" and i + 1 < n and src[i + 1] == "/":
            while i < n and src[i] != "\n":
                i += 1
            continue
        out.append(c)
        i += 1
    return "".join(out)


def find_matching_brace(src, open_idx):
    depth = 0
    in_str = False
    i, n = open_idx, len(src)
    while i < n:
        c = src[i]
        if in_str:
            if c == "\\" and i + 1 < n:
                i += 2
                continue
            if c == '"':
                in_str = False
            i += 1
            continue
        if c == '"':
            in_str = True
        elif c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def parse_fingerprint(src):
    code = strip_comments(src)
    prev_matches = re.findall(r"\bpub\s+const\s+persistent_revision\s*:\s*u16\s*=\s*(\d+)\s*;", code)
    if len(prev_matches) != 1:
        return None, "missing or ambiguous persistent_revision"
    persistent_rev = int(prev_matches[0])

    m = re.search(r"\bpub\s+const\s+grammars\s*=\s*\[_\]Grammar\s*\{", code)
    if not m:
        return None, "missing grammars table"
    open_idx = m.end() - 1
    close_idx = find_matching_brace(code, open_idx)
    if close_idx < 0:
        return None, "unclosed grammars table"

    prefix = re.sub(r"\s+", " ", code[:open_idx]).strip()
    suffix = re.sub(r"\s+", " ", code[close_idx + 1 :]).strip()
    body = code[open_idx + 1 : close_idx]

    grammars = []
    i, n = 0, len(body)
    while i < n:
        while i < n and body[i] in " \t\r\n,":
            i += 1
        if i >= n:
            break
        if body[i : i + 2] != ".{":
            return None, "unexpected token in grammars table"
        end = find_matching_brace(body, i + 1)
        if end < 0:
            return None, "unclosed grammar entry"
        entry_txt = body[i + 2 : end].strip()
        i = end + 1

        fields = {}
        # Split top-level comma-separated `.field = value` assignments.
        parts = []
        cur = []
        in_str = False
        j = 0
        while j < len(entry_txt):
            ch = entry_txt[j]
            if in_str:
                cur.append(ch)
                if ch == "\\" and j + 1 < len(entry_txt):
                    cur.append(entry_txt[j + 1])
                    j += 2
                    continue
                if ch == '"':
                    in_str = False
                j += 1
                continue
            if ch == '"':
                in_str = True
                cur.append(ch)
            elif ch == ",":
                parts.append("".join(cur).strip())
                cur = []
            else:
                cur.append(ch)
            j += 1
        if "".join(cur).strip():
            parts.append("".join(cur).strip())

        for part in parts:
            if not part:
                continue
            fm = re.match(r"^\.([a-z_]+)\s*=\s*(.+)$", part, re.S)
            if not fm:
                return None, f"unparseable grammar field: {part!r}"
            k, v = fm.group(1), re.sub(r"\s+", " ", fm.group(2)).strip()
            if k not in ("name", "revision", "id", "pins", "scope", "use"):
                return None, f"unknown grammar field: {k}"
            fields[k] = v

        if "name" not in fields or "revision" not in fields or "id" not in fields:
            return None, "grammar entry missing name/revision/id"
        nm = re.match(r'^"([^"]+)"$', fields["name"])
        if not nm or not fields["revision"].isdigit() or not fields["id"].isdigit():
            return None, f"malformed grammar entry: {fields!r}"
        scope = fields.get("scope", ".persistent")
        if scope not in (".persistent", ".wire", ".both"):
            return None, f"unknown grammar scope: {scope}"
        grammars.append(
            {
                "name": nm.group(1),
                "revision": int(fields["revision"]),
                "id": int(fields["id"]),
                "pins": fields.get("pins", '""'),
                "scope": scope,
                "use": fields.get("use", ".node"),
            }
        )

    return {
        "persistent_rev": persistent_rev,
        "prefix": prefix,
        "suffix": suffix,
        "grammars": grammars,
    }, None


old_src = git_show(old_rev, "src/format/fingerprint.zig")
new_src = git_show(new_rev, "src/format/fingerprint.zig")
if old_src is None or new_src is None:
    print("migrate\tcannot read src/format/fingerprint.zig")
    sys.exit(0)

old_fp, err = parse_fingerprint(old_src)
if err:
    print(f"migrate\told fingerprint.zig parse error: {err}")
    sys.exit(0)
new_fp, err = parse_fingerprint(new_src)
if err:
    print(f"migrate\tnew fingerprint.zig parse error: {err}")
    sys.exit(0)

if old_fp["persistent_rev"] != new_fp["persistent_rev"]:
    print(f"migrate\tpersistent_revision {old_fp['persistent_rev']}->{new_fp['persistent_rev']}")
    sys.exit(0)

if old_fp["prefix"] != new_fp["prefix"] or old_fp["suffix"] != new_fp["suffix"]:
    print("migrate\tnon-grammar code in fingerprint.zig changed")
    sys.exit(0)

old_names = [g["name"] for g in old_fp["grammars"]]
new_names = [g["name"] for g in new_fp["grammars"]]
if old_names != new_names:
    print("migrate\tgrammars table rows added, removed, or reordered")
    sys.exit(0)

wire_payload_rev = None
wire_bumps = []
for og, ng in zip(old_fp["grammars"], new_fp["grammars"]):
    if (
        og["id"] != ng["id"]
        or og["scope"] != ng["scope"]
        or og["use"] != ng["use"]
        or og["pins"] != ng["pins"]
    ):
        print(f"migrate\tgrammar {og['name']} metadata changed")
        sys.exit(0)
    if og["name"] == "wire_payload":
        wire_payload_rev = ng["revision"]
    if og["revision"] != ng["revision"]:
        if og["scope"] != ".wire":
            print(f"migrate\t{og['name']} ({og['scope']}) revision {og['revision']}->{ng['revision']}")
            sys.exit(0)
        if og["name"] == "wire_payload":
            print(f"migrate\twire_payload revision {og['revision']}->{ng['revision']}")
            sys.exit(0)
        wire_bumps.append(f"{og['name']} {og['revision']}->{ng['revision']}")

if wire_payload_rev is None:
    print("migrate\tmissing wire_payload grammar")
    sys.exit(0)

if wire_bumps:
    detail = f"{', '.join(wire_bumps)}; persistent_revision={new_fp['persistent_rev']}, wire_payload={wire_payload_rev}"
    if metrics_changed:
        detail += ", metrics_names.txt changed"
    print(f"wire_only\t{detail}")
    sys.exit(0)

if metrics_changed:
    # Every grammar, the persistent revision and the code around them are the same here, so
    # the store bytes are. Added names are visible only to dashboards; a removed one can
    # blind an alert, so that is still refused.
    old_m = git_show(old_rev, "tests/server/metrics_names.txt")
    new_m = git_show(new_rev, "tests/server/metrics_names.txt")
    if old_m is not None and new_m is not None:
        removed = set(old_m.splitlines()) - set(new_m.splitlines())
        added = set(new_m.splitlines()) - set(old_m.splitlines())
        if not removed and added:
            print(f"metrics_added\t{len(added)} metric names added, none removed; persistent_revision={new_fp['persistent_rev']}")
            sys.exit(0)
    print("other\tmetrics_names.txt changed with no wire grammar bump")
else:
    print("other\tfingerprint.zig changed with no wire grammar bump")
PY
}

if wanted 0; then
  step 0 "preflight: ancestry, zero-migrate, tools"
  if git -C "$GEODB" fetch -q origin 2>/dev/null; then say "ok: geo-db fetched, origin/main=$(git -C "$GEODB" rev-parse --short=10 origin/main) origin/dev=$(git -C "$GEODB" rev-parse --short=10 origin/dev)"; else fail "git fetch in $GEODB"; fi
  FULL=$(git -C "$GEODB" rev-parse --verify -q "$SHA^{commit}") || { fail "$SHA is not a commit in $GEODB"; FULL=""; }
  if [ -n "$FULL" ]; then
    if git -C "$GEODB" merge-base --is-ancestor "$FULL" origin/main; then say "ok: $S10 is on origin/main"
    elif git -C "$GEODB" merge-base --is-ancestor "$FULL" origin/dev; then say "ok: $S10 is on origin/dev"
    else fail "$S10 is NOT on origin/main or origin/dev (build-geodb-image refuses it too)"; fi
    if [ $ROLLBACK = 0 ]; then
      git -C "$GEODB" merge-base --is-ancestor "$OLD_PIN" "$FULL" && say "ok: pin $OLD_PIN is an ancestor of $S10" || fail "pin $OLD_PIN not an ancestor of $S10"
      git -C "$GEODB" merge-base --is-ancestor "$ISS837" "$FULL" && say "ok: ISS-837 gate $ISS837 is an ancestor" || fail "ISS-837 gate $ISS837 not an ancestor of $S10"
      if git -C "$GEODB" diff --quiet "$OLD_PIN" "$FULL" -- src/format/fingerprint.zig tests/server/metrics_names.txt; then
        GATE0_OUTCOME="zero-migrate"
        say "ok: zero-migrate (fingerprint.zig and metrics_names.txt identical to pin $OLD_PIN)"
      else
        gate0_raw=$(classify_gate0 "$OLD_PIN" "$FULL" 2>/dev/null || printf 'migrate\tclassifier failed\n')
        gate0_kind=${gate0_raw%%$'\t'*}
        gate0_detail=${gate0_raw#*$'\t'}
        if [ "$gate0_kind" = "wire_only" ]; then
          GATE0_OUTCOME="wire-only"
          GATE0_DETAIL="$gate0_detail"
          if [ $ACCEPT_WIRE_BUMP = 1 ]; then
            say "ok: wire-only bump: no store migrate ($gate0_detail); accepted via --accept-wire-bump"
          else
            fail "wire-only bump: no store migrate ($gate0_detail); re-run with --accept-wire-bump to proceed"
          fi
        elif [ "$gate0_kind" = "metrics_added" ]; then
          GATE0_OUTCOME="metrics-added"
          GATE0_DETAIL="$gate0_detail"
          if [ $ACCEPT_ADDED_METRICS = 1 ]; then
            say "ok: metrics added only: no store migrate ($gate0_detail); accepted via --accept-added-metrics"
          else
            fail "metrics added only: no store migrate ($gate0_detail); re-run with --accept-added-metrics to proceed"
          fi
        else
          GATE0_OUTCOME="migrate"
          fail "fingerprint.zig or metrics_names.txt differs from pin $OLD_PIN ($gate0_detail): NOT a zero-migrate roll; use the RUNBOOK migrate path (section 8e), not this script"
        fi
      fi
    fi
  fi
fi

# ---------------------------------------------------------------------------------------------------------------- 1 image
img_present() { doctl registry repository list-tags geodb 2>/dev/null | awk -v t="$1" '$1==t{f=1} END{exit !f}'; }
if wanted 1; then
  step 1 "image geodb:$TARGET in the registry"
  if ! img_present "$PIN"; then fail "rollback/pin image geodb:$PIN is NOT in the registry"; else say "ok: geodb:$PIN present"; fi
  if img_present "$TARGET"; then
    say "ok: geodb:$TARGET already built (green-main cron or the watcher did it)"
  else
    say "geodb:$TARGET absent. Rule: build-geodb-image tags the first 10 hex of the geo-db commit it checks out and bakes -Dbuild-hash=<full sha>; a gated-tree image cannot be retagged (different sha, not on dev or main)."
    if [ $ROLLBACK = 1 ]; then fail "rollback target geodb:$TARGET missing from registry"; else
      mut gh workflow run build-geodb-image.yml --repo "$REPO" --ref main -f geodb_ref="$SHA"
      if [ $EXEC = 1 ]; then wait_until "$WAIT_IMAGE_S" "geodb:$TARGET in registry" img_present "$TARGET" || exit 1
      else say "WOULD: poll doctl registry list-tags geodb for $TARGET up to ${WAIT_IMAGE_S}s"; fi
    fi
  fi
fi

# ---------------------------------------------------------------------------------------------------------------- 2 reads
if wanted 2 && [ $ROLLBACK = 0 ]; then
  step 2 "baseline reads"
  rdr "$S10" pre-roll
  rdr "$S10" before
fi

# ---------------------------------------------------------------------------------------------------------------- 3 snapshot
snap_yaml() { cat <<YAML
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshot
metadata:
  name: preroll-$S10-$1
  namespace: $NS
  labels: {app: geodb-preroll, preroll-sha: "$S10"}
spec:
  volumeSnapshotClassName: do-block-storage
  source:
    persistentVolumeClaimName: $1
YAML
}
snap_ready() { [ "$(K get volumesnapshot "preroll-$S10-$1" -o jsonpath='{.status.readyToUse}' 2>/dev/null)" = true ]; }
if wanted 3 && [ $ROLLBACK = 0 ]; then
  step 3 "pre-roll snapshot pair (feeder-state first, then data-geodb-0)"
  for pvc in geodb-feeder-state data-geodb-0; do
    n=$(K get volumesnapshot -o json | jq --arg p "$pvc" '[.items[]|select(.spec.source.persistentVolumeClaimName==$p)]|length')
    say "snapshots on $pvc: $n (DO cap 25; need <= 24)"
    [ "${n:-99}" -le 24 ] || fail "$pvc at $n/25 snapshots"
  done
  for pvc in geodb-feeder-state data-geodb-0; do
    if K get volumesnapshot "preroll-$S10-$pvc" >/dev/null 2>&1; then say "ok: preroll-$S10-$pvc already exists"; continue; fi
    say "DO: kubectl create -f - (VolumeSnapshot preroll-$S10-$pvc, class do-block-storage)"
    if [ $EXEC = 1 ]; then snap_yaml "$pvc" | kubectl --context="$CTX" create -f - || { say "FAILED: create snapshot $pvc"; exit 1; }
      wait_until "$WAIT_SNAP_S" "preroll-$S10-$pvc readyToUse" snap_ready "$pvc" || exit 1
    else say "WOULD: (not run) then poll readyToUse up to ${WAIT_SNAP_S}s"; fi
  done
fi

# ---------------------------------------------------------------------------------------------------------------- 4 retain
if wanted 4 && [ $ROLLBACK = 0 ]; then
  step 4 "PV reclaimPolicy Retain for geodb-feeder-state (and confirm data-geodb-0)"
  for pvc in geodb-feeder-state data-geodb-0; do
    pv=$(K get pvc "$pvc" -o jsonpath='{.spec.volumeName}')
    pol=$(K get pv "$pv" -o jsonpath='{.spec.persistentVolumeReclaimPolicy}' 2>/dev/null || kubectl --context="$CTX" get pv "$pv" -o jsonpath='{.spec.persistentVolumeReclaimPolicy}')
    say "$pvc -> $pv reclaim=$pol"
    if [ "$pol" != Retain ]; then
      mut kubectl --context="$CTX" patch pv "$pv" -p '{"spec":{"persistentVolumeReclaimPolicy":"Retain"}}'
    fi
  done
fi

# ---------------------------------------------------------------------------------------------------------------- 5 pin PR
pr_pin() { # <from-tag> <to-tag> <branch> <title> ; edits a tree and opens a PR
  local FROMT=$1 TOT=$2 BR=$3 TITLE=$4 W files n
  PR_TITLE=$TITLE
  git -C "$GAIA" fetch -q origin '+refs/heads/main:refs/remotes/origin/main' || { fail "git fetch gaia"; return 1; }
  files=$(git -C "$GAIA" grep -l -F "$FROMT" origin/main | sed 's#^origin/main:##' | grep -v '^geodb/RUNBOOK.md$')
  n=$(printf '%s\n' "$files" | grep -c .)
  say "pin $FROMT -> $TOT in $n files (all but geodb/RUNBOOK.md, whose pins row is edited on its own line; expected about 40)"
  [ "$n" -ge 30 ] && [ "$n" -le 60 ] || fail "file count $n outside 30..60: stop and read git grep"
  W=$(mktemp -d "${TMPDIR:-/tmp}/pinroll-tree.XXXXXX")
  if [ $EXEC = 1 ]; then
    git -C "$GAIA" worktree add -q -b "$BR" "$W/t" origin/main || { say "FAILED: worktree add"; exit 1; }
  else
    mkdir "$W/t" && git -C "$GAIA" archive origin/main | tar -x -C "$W/t"   # dry-run: no repo mutation, scratch copy only
  fi
  ( cd "$W/t" && printf '%s\n' "$files" | while IFS= read -r f; do sed -i.pinbak "s/$FROMT/$TOT/g" "$f" && rm -f "$f.pinbak"; done
    sed -i.pinbak "/^| \`main\` pins/s/$FROMT/$TOT/" geodb/RUNBOOK.md && rm -f geodb/RUNBOOK.md.pinbak )
  if ( cd "$W/t" && bash .github/scripts/lint-geodb-image-tags.sh ) >"$W/lint.out" 2>&1; then say "ok: lint-geodb-image-tags passes on the edited tree: $(tail -1 "$W/lint.out")"; else fail "lint-geodb-image-tags: $(tail -3 "$W/lint.out" | tr '\n' ' ')"; fi
  # api's GEODB_BUILD (shadow counter label) must equal the geodb-setup image tag in the same file; the sed above moves both.
  if ( cd "$W/t" && grep -q 'name: GEODB_BUILD' api/k8s/v2/api.yaml \
       && [ "$(grep -A1 'name: GEODB_BUILD' api/k8s/v2/api.yaml | sed -n 's/.*value: *"\{0,1\}\([0-9a-f]*\)"\{0,1\}.*/\1/p')" = "$TOT" ] \
       && grep -q "geo/geodb:$TOT" api/k8s/v2/api.yaml ); then say "ok: api GEODB_BUILD = $TOT, same as its geodb-setup image tag"; else fail "api/k8s/v2/api.yaml GEODB_BUILD is missing or is not $TOT (must equal the geodb-setup image tag)"; fi
  left=$(cd "$W/t" && grep -rl -F "$FROMT" . 2>/dev/null | grep -v '^./.git/' | tr '\n' ' ')
  say "files still naming $FROMT (history rows in RUNBOOK are expected): ${left:-none}"
  local zm_line
  if [ "$GATE0_OUTCOME" = "metrics-added" ]; then
    zm_line="no store migrate (\`$GATE0_DETAIL\`, accepted via \`--accept-added-metrics\`). No migrate Job; rollback is swapping the images back to \`$FROMT\`."
  elif [ "$GATE0_OUTCOME" = "wire-only" ]; then
    zm_line="wire-only bump: no store migrate (\`$GATE0_DETAIL\`, accepted via \`--accept-wire-bump\`). No migrate Job; rollback is swapping the images back to \`$FROMT\`."
  else
    zm_line="fingerprint.zig and metrics_names.txt are identical between \`$FROMT\` and \`$TOT\` (persistent_revision unchanged, wire_payload $WIRE_PIN to $WIRE_NEW). No migrate Job; rollback is swapping the images back to \`$FROMT\`."
  fi
  cat > "$W/body.md" <<BODY
Moves the geodb image pin from \`$FROMT\` to \`$TOT\` in the serve (\`geodb.yaml\`), the feeder and every client's \`geodb-setup\` init container, the backfill/repair Jobs, and the RUNBOOK pins row. The roll is by hand: deploy-v2 \`geodb-serve\`, then the clients one dispatch each, api last.

## Zero-migrate
$zm_line

## Merge Danger
- Door: merge with \`[manual-roll]\` in the commit message, and nothing changes live until the manual dispatches. Without it deploy-v2-on-merge rolls the pin itself on merge (serve, touched services, api last), unless \`AUTO_GEODB_PIN_ROLL\` or \`AUTO_DEPLOY_V2\` is off.
- Blast radius: once dispatched, the geodb serve restarts (read replica; reads fail over to Postgres while it opens the store) and 27 client init containers change tag.
BODY
  if [ $EXEC = 1 ]; then
    ( cd "$W/t" && git add -A && git commit -q -m "$TITLE" && git push -q -u origin "$BR" ) || { say "FAILED: commit/push $BR"; exit 1; }
    python3 -c "import json,sys;print(json.dumps({'title':sys.argv[1],'head':sys.argv[2],'base':'main','body':open(sys.argv[3]).read()}))" "$TITLE" "$BR" "$W/body.md" > "$W/pr.json"
    PRN=$(gh api -X POST "repos/$REPO/pulls" --input "$W/pr.json" --jq .number) || { say "FAILED: open PR"; exit 1; }
    say "opened PR #$PRN https://github.com/$REPO/pull/$PRN"
    echo "LASTPR=$PRN" >> "$STATE"
    pr_wait "$PRN"
  else
    say "WOULD: branch $BR, commit '$TITLE', push, open PR via gh api (body file prepared: $W/body.md), then wait <=${WAIT_PR_S}s for green checks and a MERGED state"
  fi
}
# ci-gate (.github/workflows/ci-gate.yml) has no path filter, so it reports on every PR. It works out from the workflow
# files which workflows apply to the change and succeeds only once each of them has a successful run.
PR_GATE=ci-gate
# prints one line: "green <n>", "pending <what>" or "failed <what>". GitHub adds check runs gradually, so "everything listed
# so far passed" proves nothing: green also needs the gate. SKIPPED and NEUTRAL are fine, except on the gate itself.
pr_checks() { # <pr>
  local out
  out=$(gh pr view "$1" --repo "$REPO" --json statusCheckRollup 2>/dev/null | jq -r --arg gate "$PR_GATE" '
    [.statusCheckRollup[] | {
       gate: (.name == $gate and .workflowName == $gate),
       name: (if .context then .context else "\(.workflowName) / \(.name)" end),
       got: (if .state then .state elif .status == "COMPLETED" then .conclusion else .status end)
     } | .res = (if .got == "SUCCESS" then "ok"
                 elif (.got == "SKIPPED" or .got == "NEUTRAL") then (if .gate then "bad" else "ok" end)
                 elif (.got | IN("QUEUED", "IN_PROGRESS", "PENDING", "WAITING", "REQUESTED", "EXPECTED")) then "wait"
                 else "bad" end)] as $c
    | [$c[] | select(.res == "bad") | "\(.name)=\(.got)"] as $bad
    | [$c[] | select(.res == "wait") | .name] as $wait
    | if ($bad | length) > 0 then "failed " + ($bad | join(", "))
      elif any($c[]; .gate) | not then "pending the \($gate) check has not appeared (\($c | length) checks listed)"
      elif ($wait | length) > 0 then "pending \($wait | length) unfinished: " + ($wait | join(", "))
      else "green \($c | length)" end' 2>/dev/null)
  printf '%s\n' "${out:-pending cannot read the checks of PR $1}"
}
pr_checks_wait() { # <pr>   bounded poll every 15s; a failed check stops at once
  local n=$1 waited=0 st
  while :; do
    st=$(pr_checks "$n")
    case $st in
      "green "*) say "ok: PR #$n checks green ($PR_GATE succeeded, all ${st#green } checks finished)"; return 0 ;;
      "failed "*) fail "PR #$n has a failed check: ${st#failed }"; return 1 ;;
    esac
    [ $waited -ge "$WAIT_PR_S" ] && { fail "timed out after ${WAIT_PR_S}s waiting for PR #$n checks: ${st#pending }"; return 1; }
    sleep 15; waited=$((waited+15))
  done
}
pr_merged() { [ "$(gh pr view "$1" --repo "$REPO" --json state --jq .state)" = MERGED ]; }
pr_wait() {
  local n=$1   # one arg only; the post-merge pin check lives in main_pins, used by step 5 below
  pr_checks_wait "$n" || exit 1
  say ">>> PR #$n is green. Merge it with [manual-roll], so deploy-v2-on-merge does not roll the pin while steps 6 on do it by hand:"
  say ">>>   gh pr merge $n --repo $REPO --squash --admin --subject \"${PR_TITLE:-geodb pin} (#$n) [manual-roll]\""
  wait_until "$WAIT_PR_S" "PR #$n MERGED" pr_merged "$n" || exit 1
}
# true once a freshly fetched origin/main pins geodb:<tag> in geodb.yaml. Fetches with an explicit refspec so the
# remote-tracking ref really moves, and reads the file into a variable first (grep -q under pipefail can fail on SIGPIPE).
main_pins() { # <tag>
  local y
  git -C "$GAIA" fetch -q origin '+refs/heads/main:refs/remotes/origin/main' || return 1
  y=$(git -C "$GAIA" show origin/main:geodb/k8s/v2/geodb.yaml) || return 1
  case $y in *"geodb:$1"*) return 0 ;; *) return 1 ;; esac
}
if wanted 5; then
  if [ $ROLLBACK = 0 ]; then
    step 5 "pin PR ohohoreilly/pin-$S10"
    pr_pin "$OLD_PIN" "$S10" "ohohoreilly/pin-$S10" "geodb: pin $S10 (zero-migrate roll from $OLD_PIN)"
  else
    step 5 "revert PR to $TARGET (must be MERGED before any dispatch)"
    pr_pin "$S10" "$TARGET" "ohohoreilly/pin-revert-$S10" "geodb: revert pin to $TARGET (rollback of $S10)"
  fi
  if [ $EXEC = 1 ]; then
    wait_until 120 "origin/main to show the pin" main_pins "$TARGET" >/dev/null 2>&1
    main_pins "$TARGET" || { say "FAILED: origin/main geodb.yaml does not pin $TARGET after the merge"; exit 1; }
    say "ok: origin/main pins geodb:$TARGET"
  fi
fi

# ---------------------------------------------------------------------------------------------------------------- 6/7 dispatches
if [ $ROLLBACK = 0 ]; then
  if wanted 6; then
    step 6 "deploy-v2 geodb-serve (rolls the StatefulSet to what geodb.yaml pins on main)"
    deploy geodb-serve pinned
    rollout statefulset/geodb
    [ $EXEC = 1 ] && { say "serve logs (last 5):"; K logs sts/geodb -c serve --tail=5 || true; }
    rdr "$S10" after-serve
  fi
  if wanted 7; then
    step 7 "clients, one dispatch each at the tag it already runs, api last"
    i=0
    for svc in $CLIENTS; do
      i=$((i+1)); tg=$(tagof "$svc"); say "[$i/12] $svc runs tag ${tg:-?}"
      [ -n "$tg" ] && [ "$tg" != null ] || { fail "cannot read the running tag of $svc"; continue; }
      deploy "$svc" "$tg"
      ro=$(rollout_of "$svc"); [ -n "$ro" ] && rollout "$ro"
      if [ $EXEC = 1 ]; then
        rows=$(rows_at "$S10"); cn=$((rows-1)); [ $cn -ge 1 ] || cn=1; [ $cn -le 27 ] || cn=27
        rdr "$S10" after-client "$cn"
      else say "WOULD: roll_day_reads $S10 after-client <rows at $S10 minus the serve> (computed live after each dispatch)"; fi
    done
  fi
  if wanted 8; then
    step 8 "end proof"
    if [ $EXEC = 1 ]; then rdr "$S10" after-client 27; else say "WOULD: roll_day_reads $S10 after-client 27 (28 rows at $S10, refusals 0, sessions all wire $WIRE_NEW)"; fi
    say "flags: this script touches none; confirm with: kubectl --context=$CTX -n $NS get cm geodb-read-source -o yaml (read-only) is unchanged from the pre-roll capture"
  fi
else
  if wanted 6; then
    step 6 "rollback dispatches: api first ... geodb-feeder, geodb-serve last (revert PR is merged)"
    rev=""; for svc in $CLIENTS; do rev="$svc $rev"; done
    i=0
    for svc in $rev; do
      i=$((i+1)); tg=$(tagof "$svc"); say "[$i/12] $svc runs tag ${tg:-?}"
      [ -n "$tg" ] && [ "$tg" != null ] || { fail "cannot read the running tag of $svc"; continue; }
      deploy "$svc" "$tg"
      ro=$(rollout_of "$svc"); [ -n "$ro" ] && rollout "$ro"
    done
    deploy geodb-serve pinned
    kick_unready_geodb
    rollout statefulset/geodb
    if [ $EXEC = 1 ]; then rdr "$TARGET" after-client 27; else say "WOULD: PIN_TAG=$S10 roll_day_reads $TARGET after-client 27"; fi
    say "restore from the preroll-$S10-* snapshot pair ONLY on store damage (RUNBOOK 8e), never as the default rollback"
  fi
fi

say "=== DONE ($MODE) sha=$S10 roll $PIN -> $TARGET; gates that would have stopped: $DRY_STOPS"
[ $EXEC = 1 ] || [ $DRY_STOPS = 0 ]
