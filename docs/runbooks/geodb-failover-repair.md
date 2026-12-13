# geodb failover repair: classes, dry run, expected output, readback

This runbook covers the one-shot `geodb-failover-repair` Job: what each class in its `classes` line means, the dry run
command, the output to expect for Space `41e85161` (Topics, `806d52bc`), and the readback to run after an apply.

The rule is in `geodb-feeder/src/failoverRepair.ts`. The Job manifest and its apply-time placeholders are in
`geodb/k8s/v2/geodb-failover-repair-job.yaml`. The incident that created the work (1,357 relation adds refused
`ConflictingStatementBody` at partition 0, offsets 103060-103085, on 2026-12-04) is in `geodb/RUNBOOK.md`.

## What the Job does and does not do

- It reads Postgres through the api's GraphQL and geo-db's card of each from-entity with the api's reader key. It
  never reads the database directly.
- A dry run (the default) constructs no writer, runs no `geodb-client apply` and writes no file. The Job mounts the
  feeder's state volume read only, so even `--apply` writes nothing there.
- `--apply` sends only `set_active true` for ids classed `closed` (re-activating the same statement id), or, when
  geo-db has purged the id (`StatementNotFound` / `ReactivationBelowFloorRefused`), an `add` of the Postgres body
  under the same id (counted as `absent`).
- After each chunk it reads the re-activated ids back. An id whose old body names another target is closed again
  (`reverted`). That is the only `set_active false` the Job ever sends, and only for an id it re-activated itself.
- It cannot retract a statement geo-db holds open that Postgres has closed. Statements of that shape (the
  refused deactivations behind the `relation_count` differences on entities such as `4ae6ca4e` and `3d91abb9`) and the
  48 closures of edit `742e60d9` are handled by the retract Job instead:
  `geodb/k8s/v2/geodb-retract-statements-job.yaml`, with its closure files
  `geodb-retract-statements-742e60d9-closures.txt` and `-value-sets.txt`, dry run first.

## Classes

The Job prints one line, `failover-repair classes`, with a count per class, and the same counts split by Space and by
property. Every scanned relation lands in exactly one class.

| Class | Meaning | Written by `--apply` |
| --- | --- | --- |
| `closed` | Postgres has the relation, and the entity's geo-db card shows no row for the statement id and none on the same (entity, property, target) cell. geo-db keeps closed statements, so this is a closed statement. | `set_active true` on the same id (listed in `failover-repair planned` lines) |
| `active-same` | The card shows the id on the same cell with the same target. Already correct. In a scan this count is added after the per-statement pass; a rerun after an apply moves ids here. | nothing |
| `active-other-body` | The card shows the id, but with another property or target. Logged as a `warn` with the held rows, for a decision. | nothing |
| `move-copy` | The cell already holds the target under a different id, and that id equals `conformingId('relation-position', statementId + position)`. The relation was moved: the feeder closed the old id and opened the copy at the new position. Re-activating the old id would put two statements on one cell. Added by gaia #2563. | nothing |
| `target-held-other-id` | The cell holds the Postgres target under another id that is not the move copy. After #2563 this is, for example, a Postgres duplicate of the same from, type and to where geo-db holds only one of them. A relation moved twice also lands here. | nothing |
| `pg-missing` | Postgres has no relation under the id in this Space now. | nothing |
| `pg-differs` | Postgres's relation names another entity, type or target than the refused add. Logged as a `warn`. | nothing |
| `unmapped-space` | The gaia Space has no geo-db Space in the feeder's `spaces.json`. Logged as an `error`. | nothing |

There is no separate "true duplicate" class. A Postgres duplicate falls under `target-held-other-id`, or under `closed`
once the per-cell surplus rule below is in the code the Job runs.

### Per-cell surplus rule (gaia #2564)

A Postgres duplicate (two relations with the same from, type and to) is a pair of statements on one cell. When
geo-db holds only one of them, the other is not a move copy and is not a different target: it is a closed statement
that happens to share a cell. #2564 counts the Postgres relations per (from, type, to) and, where the cell holds
other ids but Postgres has more relations on it than geo-db has rows, classes the shortfall as `closed` (re-activate)
instead of `target-held-other-id`. The number re-activated per cell is capped at that shortfall. A moved relation
(one Postgres relation, one copy in geo-db) has no shortfall and stays `move-copy`.

Status check, 2026-12-13: #2563 is on `main` (merge commit `15532a78`). #2564 was merged at 18:35:39Z on 2026-12-11
with `ohohoreilly/failover-classes-move-copy` as its base, 32 seconds after #2563 was squash-merged into `main`, so its
merge commit `19896b52` is reachable from that branch and not from `main`. `origin/main:geodb-feeder/src/failoverRepair.ts`
has no per-cell surplus logic (no `pgCell`). Until the #2564 change is landed on `main` through its own PR, a Job built
from `main` has the `move-copy` class and not the surplus rule, and the expected numbers below for "after both
changes" cannot be produced from `main`.

## Is the code running?

The Job does not run the feeder image's copy of `failoverRepair.js`. The manifest mounts two files from ConfigMap
`geodb-failover-repair` over the image's `dist/`, and you build those from a checkout. So "deployed" means: which
checkout you built the ConfigMap from.

Checked read only on 2026-12-13:

- The running `geodb-feeder` Deployment image is `registry.digitalocean.com/geo/geodb-feeder:1be4f742b2d6ac88c7575097e19f0ac5750f939a`.
  That commit is the tip of `main` and contains #2563. It is irrelevant to the Job except for the modules the built
  files import (`geodb.js`, `ids.js`, `translate.js`, `log.js`).
- ConfigMap `geodb-failover-repair` does not exist in namespace `gaia`, and there is no `geodb-failover-repair` Job.

So no dry run with the new classes has been run on the cluster, and the numbers below are not verified against the
current code. To produce them, build the ConfigMap from a checkout that contains #2563 and the #2564 change, as the
manifest header describes.

## Dry run

Build and create the ConfigMap, fill the placeholders, apply, read the logs, delete the Job.

```bash
git fetch origin && git checkout <ref with #2563 and the #2564 change>
(cd geodb-feeder && npm ci && npm run build)
kubectl -n gaia create configmap geodb-failover-repair \
  --from-file=geodb-feeder/dist/failoverRepair.js --from-file=geodb-feeder/dist/failover-repair-main.js

cd geodb/k8s/v2
GEODB_TAG=$(awk '/^ *- name: serve$/{s=1} s && /image: registry.digitalocean.com\/geo\/geodb:/{sub(/.*geodb:/,""); print; exit}' geodb.yaml)
FEEDER_TAG=$(kubectl -n gaia get deploy geodb-feeder -o jsonpath='{.spec.template.spec.containers[0].image}' | sed 's|.*:||')
NODE=$(kubectl -n gaia get pods -l app=geodb-feeder -o jsonpath='{.items[0].spec.nodeName}')
ARGS='"--select=scan","--space","41e851610e13a19441c4d980f2f2ce6b","--type","<Topics type id, 32 hex>","--read-rps","30","--concurrency","6","--expect-max","50","--dry-run"'
sed -e "s|geodb-feeder:latest|geodb-feeder:$FEEDER_TAG|" -e "s|geodb:GEODB_TAG|geodb:$GEODB_TAG|" \
    -e "s|__NODE__|$NODE|" -e "s|\"__ARGS__\"|$ARGS|" geodb-failover-repair-job.yaml | kubectl apply -f -
kubectl -n gaia logs -f job/geodb-failover-repair
kubectl -n gaia delete job geodb-failover-repair   # before any later apply: a Job's pod template is immutable
```

Notes:

- The `GEODB_TAG` line is the one in the manifest header; run it from the directory that holds `geodb.yaml`.
- The Topics type is `806d52bc-27e9-4c91-93c0-57978b093351` (the same id the ranking-indexer tests call `TOPICS`).
  Pass it as 32 hex digits without dashes, as the Job reads ids.
- `--expect-max 50` makes the Job refuse, writing nothing, if the scan selects more than 50 statements. It is a guard
  against a wrong Space or type, and `--apply` requires it.
- The Job needs a ConfigMap and a Job object in the cluster, and runs a pod on the feeder's node. That is a write to
  the cluster even though the dry run writes nothing in geo-db, so it is an operator decision.
- The scan reads each from-entity's card once, so a Topics scan of about 157,000 relations takes tens of minutes at
  `--read-rps 30`. Progress lines (`failover-repair scan progress`) report entities done, candidates and elapsed time.

## Expected output

Measured on 2026-12-11 (about 02:30Z) with the code before #2563, for `--select=scan --space 41e85161 --type 806d52bc`:

| Count | Value |
| --- | --- |
| Postgres Topics relations read | 157,583 |
| `active-same` | 157,533 |
| `closed` | 12 |
| `target-held-other-id` | 38 (37 move copies plus 1 Postgres duplicate) |

The 12 `closed` ids are all to target `9623c4a1e4fd...` with no position. The 37 move copies were verified one by one:
each held id equals `conformingId('relation-position', statementId + 'a0')`. The Postgres duplicate is relation
`66ba632b` (statement `512bb830`), whose twin `5e7b6e33` (statement `25b5851d`) is the one geo-db holds. It was deleted
and re-created on 2026-12-04, between the failover and the closed-statement re-open fix, and the re-create was a plain
`add` of a closed statement, which geo-db ignores without an error.

Predicted, not run, from the code after the changes:

| Code the Job is built from | `closed` | `move-copy` | `target-held-other-id` | `active-same` |
| --- | --- | --- | --- | --- |
| `main` today (#2563 only) | 12 | 37 | 1 | 157,533 |
| #2563 and the #2564 change | 13 (the 12 plus `512bb830`) | 37 | 0 | 157,533 |

The counts of the 12 `closed` and the 157,583 total will have moved if Topics relations were added or repaired since
2026-12-11. Compare the sum: the classes except `active-same` should equal the candidate count in the
`failover-repair selection` line, and `active-same` plus that should equal the relations read.

Lines to expect, in order:

1. `failover-repair starting` with the parsed arguments.
2. `failover-repair scan Postgres read` with `relations`, `fromEntities`, `space`, `type`.
3. Several `failover-repair scan progress` lines.
4. `failover-repair selection` with `selected` equal to the sum of every class except `active-same`.
5. `failover-repair classes` with the table above, then one `failover-repair planned` line per `closed` id (12 or 13),
   each with `intent` of the form `.{ .set_active = .{ .statement = "<id>", .active = true } }`.
6. `failover-repair dry-run` with `outcome: "dry-run"`, `sent: 0`. The process exits 0.

Exit 2 with `failover-repair refused` means the selection was above `--expect-max` (or, for `--select=errors`, not the
expected count): nothing was read for write. Exit 1 with `failover-repair failed` carries a `reason`.

Read the `planned` lines before any apply. If a planned id is not one of the ids listed in the previous measurement
and you cannot explain it, stop.

## Apply

Only after the dry run is read and the owner of the data agrees. Delete the dry-run Job, then apply with the same
arguments, replacing `--dry-run` with `--apply` and adding `--chunk 25 --chunk-pause-ms 1000` if you want smaller
chunks. `--expect-max` stays. The final line is `failover-repair applied` with `sent` (re-activated, minus any
`reverted`), `absent`, `reverted` and `raced` (ids Postgres changed between the scan and the write; they are skipped).

A rerun reads the ids as `active-same` and plans nothing, so an interrupted apply is resumed by running it again.

## Readback after an apply

Do all of these, and treat any difference as a stop.

1. Rerun the dry run with the same arguments. `closed` must be 0 and there must be no `failover-repair planned` line. `move-copy` must still be 37 and `target-held-other-id` must not have grown.
2. Pick three from-entities among the re-activated statements. For each, read the geo-db card with relations and
   confirm the statement id appears in the statement column (third column) on the expected property and target:

   ```bash
   POD=$(kubectl -n gaia get pods -l app=api -o jsonpath='{.items[0].metadata.name}')
   kubectl -n gaia exec "$POD" -c api -- sh -c "/geodb/geodb-client --binding /geodb/binding.txt --key /etc/geodb/key/reader.key query --space <geo-db space id> '.{ .version = 1, .select = .{ .c = .{ .field = \"entity\", .args = .{ .id = \"<entity id, 32 hex>\", .relations = true } } } }'"
   ```

   The geo-db space id is the `geo` value for the gaia Space in the feeder's `spaces.json` (the Job logs it on each
   `planned` line as `geo`). Rows are tab separated: property, value, statement, entity.
3. For the same three entities compare counts. The number of relation rows on the geo-db card must equal the number of
   Postgres relations of that entity in the Space. Read the Postgres side through the api's GraphQL
   (`relations(filter: {fromEntityId: {is: <entity>}, spaceId: {is: <gaia space>}})`). A differing `relation_count`
   in the api's shadow log (`part relation_count` on `EntitiesBatch`) for those entities should stop appearing after
   the apply. A `relation_count` difference where geo-db holds more than Postgres is a statement geo-db holds open
   that Postgres closed; this Job cannot fix that, use the retract Job.
4. If a statement id is checked by a script, give it the statement id, not the Postgres relation id. For a relation
   whose id is not a v4 UUID the statement id is `cid('statement', relationId)`, and a query by the raw relation id
   returns nothing even though the statement is active.
5. Look for `failover-repair re-activated ids hold another body; closed again`. Any such line means an old body named
   another target; the id was closed again and needs a decision.

## What is not covered

- Twice-moved relations: the move-copy test only recomputes one position hop, so a relation moved twice is still
  `target-held-other-id`.
- Statements geo-db holds open that Postgres has closed: the retract Job.
- Postgres's position for a re-activated statement is not restored. The statement keeps the position it had; the
  shadow compares targets, not order.
