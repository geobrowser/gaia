#!/usr/bin/env bash
# Tests for geodb/rehearse-intent-gates.sh. Offline: no cluster, no network.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
s="$here/rehearse-intent-gates.sh"
fail=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fail=1; }

# 1. every spelling of the live geodb service is refused, with a non-zero exit and no plan printed
for h in geodb geodb:7447 geodb-0 geodb-0.geodb geodb-feeder geodb.gaia geodb.gaia.svc geodb.gaia.svc.cluster.local \
         GEODB.GAIA.SVC.CLUSTER.LOCAL geodb.gaia.svc.cluster.local:7447 anything.svc.cluster.local; do
  if out=$("$s" --node "$h" --gate all 2>&1); then bad "live host accepted: $h"
  elif grep -q 'DRY RUN' <<<"$out"; then bad "plan printed for live host: $h"
  else ok "refuses live host $h"; fi
done

# 2. rehearsal nodes are accepted and the plan names all four kill points and both drills
out=$("$s" --node 192.168.1.75:7447 --gate all --dry-run)
for k in K1 K2 K3 K4 D1 D2 'DRY RUN: nothing was run'; do
  if grep -q "$k" <<<"$out"; then ok "plan has $k"; else bad "plan missing $k"; fi
done
if g3=$("$s" --node mac-mini.local --gate 3); then ok "mac mini accepted"; else bad "mac mini refused"; g3=""; fi
if grep -q D1 <<<"$g3"; then bad "gate 3 printed gate 4"; else ok "gate 3 only"; fi

# 3. --execute is refused (no direct writer yet) and bad gates/missing node are usage errors
if "$s" --node 192.168.1.75 --execute >/dev/null 2>&1; then bad "--execute accepted"; else ok "--execute refused"; fi
if "$s" --node 192.168.1.75 --gate 9 >/dev/null 2>&1; then bad "gate 9 accepted"; else ok "bad gate refused"; fi
if "$s" >/dev/null 2>&1; then bad "no node accepted"; else ok "no node refused"; fi

exit "$fail"
