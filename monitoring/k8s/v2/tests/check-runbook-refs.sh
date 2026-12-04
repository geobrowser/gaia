#!/usr/bin/env bash
# Alert text cites geodb/RUNBOOK.md sections ("RUNBOOK section 13", "RUNBOOK 2d", "RUNBOOK.md 2c-bis", "RUNBOOK §9").
# This check fails when a cited section number has no matching heading in the runbook (a "## 13." or "### 2d." line),
# and when "RUNBOOK" is followed by a word instead of a section number ("RUNBOOK capacity section").
# Usage: check-runbook-refs.sh [alerts-dir] [runbook]   (defaults: the repo's v2 dir and geodb/RUNBOOK.md)
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
alerts_dir="${1:-${here}/..}"
runbook="${2:-${here}/../../../../geodb/RUNBOOK.md}"
status=0
for f in "${alerts_dir}"/*-alerts.yaml; do
  [ -e "${f}" ] || continue
  while IFS= read -r ref; do
    [ -n "${ref}" ] || continue
    if ! grep -qE "^#{2,4} ${ref//./\\.}[. ]" "${runbook}"; then
      echo "check-runbook-refs: $(basename "${f}"): cites RUNBOOK section '${ref}' but ${runbook##*/} has no such heading" >&2
      status=1
    fi
  done < <(perl -ne 'while (/\bRUNBOOK(?:\.md)?\s+(?:section\s+)?(?:\xC2\xA7)?\s?([0-9][0-9A-Za-z.-]*)/g) { my $r = $1; $r =~ s/[.-]+$//; print "$r\n" }' "${f}" | sort -u)
  vague="$(perl -ne 'while (/\bRUNBOOK(?:\.md)?\s+(?!section\s+[0-9]|\xC2\xA7|[0-9])([a-z]+\s+section)/g) { print "$1\n" }' "${f}" | sort -u)"
  if [ -n "${vague}" ]; then
    echo "check-runbook-refs: $(basename "${f}"): vague RUNBOOK citation ('${vague//$'\n'/, }'); cite a numbered section" >&2
    status=1
  fi
done
[ "${status}" -eq 0 ] && echo "check-runbook-refs ok"
# Self-test: a scratch alert citing a missing section, and one citing a prose section, must both be rejected.
if [ "${1:-}" = "" ]; then
  scratch="$(mktemp -d)"
  trap 'rm -rf "${scratch}"' EXIT
  printf '# x RUNBOOK section 9999\n' > "${scratch}/missing-alerts.yaml"
  printf '# x RUNBOOK capacity section\n' > "${scratch}/vague-alerts.yaml"
  for s in missing vague; do
    mkdir "${scratch}/${s}"; mv "${scratch}/${s}-alerts.yaml" "${scratch}/${s}/"
    if "${BASH_SOURCE[0]}" "${scratch}/${s}" "${runbook}" >/dev/null 2>&1; then
      echo "check-runbook-refs self-test FAILED: ${s} citation accepted" >&2
      status=1
    else
      echo "check-runbook-refs self-test ok: ${s} citation rejected"
    fi
  done
fi
exit "${status}"
