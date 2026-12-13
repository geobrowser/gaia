#!/bin/sh
# Read-only check of edit 742e60d9 closures in geo-db: for each closure in the file, the relation statement must be
# absent from the from-entity's relation card and the value property absent from its value card.
# Usage: readback-742e60d9.sh [closures file]   (needs kubectl on the gaia cluster; uses the api pod's geodb-client
# and reader key, reads only). Prints OPEN for any closure still held and exits 1; exits 0 when all are closed.
# A non-v4 relation id is stored under a hashed statement id; this script cannot match it, so it prints NOTE for it:
# check those with the retract Job's --dry-run (it must report open 0).
set -u
FILE=${1:-$(dirname "$0")/geodb-retract-statements-742e60d9-closures.txt}
NS=gaia
GEO=79a6a210860241088993bcbc1e4733fa # space-map id for Space c9f267dc
POD=$(kubectl -n "$NS" get pods -l app=api -o jsonpath='{.items[0].metadata.name}') || exit 2
card() { # $1 entity, $2 extra args
  kubectl -n "$NS" exec "$POD" -c api -- sh -c "/geodb/geodb-client --binding /geodb/binding.txt --key /etc/geodb/key/reader.key query --space $GEO '.{ .version = 1, .select = .{ .c = .{ .field = \"entity\", .args = .{ .id = \"$1\"$2 } } } }'"
}
open=0
# Fail loudly if the card read itself is broken (an empty read would otherwise look like "all closed"). The probe must be
# an entity that stays populated after the repair: the from-entity of the first closure (25ed229b) is emptied by it, so
# it made this guard exit 2 on a successful run. d8066e2c keeps relations (it holds 4bb3662a once repaired).
GUARD=d8066e2c5b20451fb2fd11d3ba19b4fb
card "$GUARD" ", .relations = true" | grep -q . || { echo "card read returned nothing" >&2; exit 2; }
while read -r verb a b _; do
	case "$verb" in
	relation)
		case "$a" in ????????????4???[89ab]*) ;; *) echo "NOTE relation $a is not v4: use the --dry-run"; continue ;; esac
		if card "$b" ", .relations = true" | cut -f3 | grep -qx "$a"; then echo "OPEN relation $a on $b"; open=$((open + 1)); fi ;;
	set) echo "NOTE set $a $b is a value to add: check it with the retract Job's --dry-run (it must report open 0)" ;;
	unset)
		if card "$a" "" | cut -f1 | grep -qx "$b"; then echo "OPEN value $b on $a"; open=$((open + 1)); fi ;;
	esac
done <"$FILE"
echo "still open: $open"
[ "$open" -eq 0 ]
