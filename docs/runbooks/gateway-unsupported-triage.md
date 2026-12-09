# Gateway shadow `unsupported` refusals: finding the client behind one

What to do when `gaia_api_gateway_shadow_unsupported_shape_total` (or `gaia_api_gateway_shadow_total{result="unsupported_selection"}`) shows a shape you want to explain, for example a `relationsConnection` page that is refused with `reason="selection"`.

A refusal is not a mismatch. The shadow decided geo-db cannot judge that selection, so it compared nothing. The question this runbook answers is who sends it and whether the caller can change it.

Line references are to `api/src/gateway/` on `main` at the time of writing. If a line has moved, search for the symbol.

## What the metric gives you, and what it does not

`noteUnsupported` (`lightShadow.ts:328`) runs for every refused operation. It does three things:

1. It bumps the shape series (`recordGatewayUnsupportedShape`, `metrics.ts:517`), rendered as
   `gaia_api_gateway_shadow_unsupported_shape_total{field, reason, shape}` (`metrics.ts:741-747`). The companion `gaia_api_gateway_shadow_unsupported_total{field, reason}` (`metrics.ts:702`) is bumped by the caller of `noteUnsupported`.
2. It logs one `warn` line, once per key (see below).
3. It never throws (`lightShadow.ts:379`, the empty `catch`).

The `shape` label is built by `shapeOfRoot` (`lightShadow.ts:246`):

```
args=<argument names, sorted>;filter=<filter keys with operators>;sel=<top-level fields of the root>
```

Example from the test (`unsupportedLog.test.ts`): `args=filter,first;filter=and([relations(some(toEntityId(is),typeId(is)))]),typeIds(anyEqualTo);sel=id`.

Two limits matter for a leaf hunt:

- `sel=` lists only the **direct children of the root field**, for `relationsConnection` that is `nodes,pageInfo` or `edges,pageInfo`. It never names the leaves inside `nodes { ... }`. The label cannot tell you which leaf is missing.
- The label has no values, so it cannot tell you which Space, entity or type was asked about.

`sel=` is dropped from the label when it would push it over 200 characters (`lightShadow.ts:271-272`), and a shape over 300 characters becomes `long`. A document `shapeOfRoot` cannot read gets `unparsed`, or `unparsed;<why>` (`unparsedShape`, `lightShadow.ts:300`). When the per-process shape budget is spent (`MAX_SHAPES = 150`, `lightShadow.ts:192`) or the metric's own cap is (`MAX_UNSUPPORTED_SHAPES = 100`, `metrics.ts:342`), new shapes are labelled `other`. Counts are still kept under `other`.

The full text of the query is only in the log line.

## The log line

Message: `gateway shadow unsupported`, level `warn` (`lightShadow.ts:368`; the comment there says the api runs at warn). Fields (`lightShadow.ts:368-378`):

| field | meaning |
|---|---|
| `field` | the root field, e.g. `relationsConnection` |
| `reason` | the same `reason` label as the metric (`UNSUPPORTED_REASONS`, `metrics.ts:46`) |
| `operationName` | the client's operation name, or `null` |
| `shape` | the same value as the metric's `shape` label (including `other`) |
| `cause` | present only when the caller passed one |
| `clientIp` | rightmost `X-Forwarded-For` entry (the one the Gateway appends), or `null` |
| `userAgent` | the `User-Agent` header cut to 256 characters plus `…`, or `null` |
| `roots` | per root field: `field`, `args` (names only), `selects` (top-level field names only) |
| `query` | the operation text, redacted and capped (below) |

`clientIp` and `userAgent` come from `callerFromHeaders` (`gateway.ts:275`, 256-character cap at `gateway.ts:273`). `X-Real-IP` is ignored, see `api/src/utils/clientIp.ts` and the note in [graphql-probing.md](graphql-probing.md). Variables are never logged (`unsupportedLog.test.ts`, "never logs variables").

### Redaction (`redactedQuery`, `lightShadow.ts:313`)

- every string literal becomes `"_"`;
- every list literal becomes `[]` (so `in: ["a","b"]` shows as `in: []`, and you cannot see how many values it had);
- an integer of 5 or more digits becomes `0`; integers of up to 4 digits are kept (so `first: 50` survives);
- whitespace is collapsed, and the text is cut at 4000 characters (`MAX_QUERY_LOGGED`, `lightShadow.ts:309`).

Names, keys, operators, aliases, fragments and variable names are kept. Variable **values** are not in the line at all, so a query written with `$vars` shows the `$name`, not what it held.

### Which lines you get (the dedupe)

A line is written only the first time a key is seen **in that pod's process** (`lightShadow.ts:347-349`):

```
key = field \t reason \t operationName-or-empty \t shape
```

- There is no time window and no sampling inside this function. A key stays "seen" until the pod restarts, then it can log once again.
- A process logs at most 200 keys (`MAX_NOTED = 200`, `lightShadow.ts:194`). After that, refusals are still counted by the metric but produce no line.
- Two clients who send the same shape under the same operation name (or both anonymous) share one line. Only the **first** query text, client IP and user agent are logged. A second client with a different leaf set but the same shape is invisible in the logs. Each pod logs its own first one, so read every pod.
- An operation reaches `noteUnsupported` only if the shadow handled it at all: the field is in `shadow` or `on` mode and it passed the sample rate (`gateway.ts:331-343`). A field sampled out is not counted and not logged.

## Recipe: read the lines from every api pod

Read-only. The pattern is the same as in [graphql-probing.md](graphql-probing.md):

```bash
kubectl -n gaia logs -l app=api --tail=-1 --max-log-requests=20 --prefix \
  | grep '"gateway shadow unsupported"' | sed 's/^[^{]*//' \
  | jq -c 'select(.field=="relationsConnection" and .reason=="selection")
           | {shape, operationName, clientIp, userAgent, query}'
```

- `--tail=-1` is needed: with a selector, `kubectl logs` keeps only 10 lines per pod. `--max-log-requests` is needed above 5 pods (the api runs 6 to 16).
- Do not add `--since`: the line is written once per pod lifetime, so a recent window can miss the one line that matters. A pod that has restarted has lost its older lines, since pod logs do not survive a restart or deploy.
- The `sed` strips the `--prefix` text so `jq` sees JSON. `jq` fails on any non-JSON line; add `2>/dev/null` or `jq -R 'fromjson?'` if one slips in.
- If your cluster access is flaky (the identical call can return `Unauthorized` or time out and then succeed), retry the same command two or three times before concluding the access is broken. The apiserver proxy is steadier than `kubectl port-forward`.
- To rank sources: add `| jq -r '[.clientIp, .userAgent] | @tsv' | sort | uniq -c | sort -rn | head` after the `select`.
- To find one shape: `select(.shape | contains("typeIds(anyEqualTo)"))`.

No command here changes cluster state. Do not paste real addresses or user agents into tickets or PRs. Describe them by class (own origin, cloud range, a scripting-library user agent).

## Mapping a metric series to a line

Take the three labels from the series, for example
`gaia_api_gateway_shadow_unsupported_shape_total{field="relationsConnection",reason="selection",shape="args=filter,first;filter=fromEntity(typeIds(anyEqualTo)),typeId(is);sel=nodes,pageInfo"}`
(the shape is illustrative).

1. `field` and `reason` are the log's `.field` and `.reason` unchanged.
2. `shape` is the log's `.shape` unchanged, so `select(.shape == "<label>")` finds the line. One exception: a series labelled `other` is a bucket of many shapes (past either cap, or a label that is not name-safe). Its lines carry the real shape unless the per-process budget of 150 was spent, in which case they say `other` and only the first is logged.
3. If no line matches, either every pod that saw it has restarted since, the pod hit the 200-key cap, or the shape was first seen on another pod. Check all pods (the recipe does) before concluding it is missing.
4. The counter is cumulative since the pod start; the line is the first sighting, not the latest. Use the counter's rate for volume and the line for content.

## Reading the `query` for a `relationsConnection` `selection` refusal

The decision for a `relationsConnection` page is `finishRelationPlan` (`pointReadShadows.ts:495`):

```
refuse("selection") when !edgeCheckable(plan) && !plan.entity
```

`edgeCheckable` (`pointReadShadows.ts:330`) needs all four of `spaceId`, `fromEntityId`, `typeId` and `toEntityId`. Each must be either selected as a leaf on `nodes` or pinned to exactly one value by the filter (`fixed`, built at `pointReadShadows.ts:609-613`; an `in` of two or more values does not pin).

Leaves that supply a column (`planRelation`, `pointReadShadows.ts:263-310`):

- `spaceId`, `fromEntityId`, `toEntityId`, `typeId`, and
- `fromEntity { id }`, `toEntity { id }`, `type { id }`.

Leaves that supply none of them: `id`, `position` and `__typename` (ignored, `pointReadShadows.ts:258`), `toSpaceId`, `verified` and `entityId` (facet fields, `:260`; `entityId` also names a card), `fromEntity`/`toEntity`/`type` with only `name` or other leaves (they only mark `nested_names` or `nested_entity` as uncompared), and `entity { id }` or `entity { id name }` (not a rescue; see below).

Since this change the warn names the missing columns itself: a `relationsConnection` `selection` refusal from this check carries `cause: "edge_missing=spaceId,fromEntityId,toEntityId"` (the columns neither selected nor pinned; fixed vocabulary, column names only, a log field and not a metric label). If the line has that `cause`, the leaf hunt is done: the caller needs to add those columns. A refusal with no `cause` is one of the other selection refusals below. For lines logged before the deploy, which have no `cause`, use the recipe:

Reading a logged `query` (old recipe):

1. Find the `nodes { ... }` (or `edges { node { ... } }`) block.
2. Tick off which of the four columns are covered by a leaf above.
3. For each column still missing, check the `filter:` in the same text. A `{is: "_"}` or `{in: []}` is shown redacted, so `is` is a pin (one value) and `in` is not. A nested `fromEntity: {typeIds: {anyEqualTo: "_"}}` clause is not a pin on the edge, and the shadow ignores it and marks the answer partial.
4. A column that is neither selected nor pinned is the leaf the caller is missing. That is why it is refused.

A card on the node rescues the page (`!plan.entity`), but `entity { id }` does not: `planRelation` swallows a card that cannot be planned and leaves `entity` null, so it still refuses (observed in the table test of #2490, `api/src/gateway/__tests__/relationEdgeCheckable.test.ts`, which may not be on `main` yet). Only a plannable card, such as a filtered `valuesList` or `relationsList` on one Space, counts.

Other refusals with the same `reason="selection"`: a duplicated response key (`:277`), an unknown leaf (the final `else` of the loop), arguments on a leaf or object (`:281-289`), an `edges` and a second `nodes` alias in one connection. Look for these in the query before blaming a missing column.

## Decide: first-party leaf, or external

Use the log fields only. Do not use a client IP to identify a person.

| evidence | call it | action |
|---|---|---|
| `operationName` and the selection match a query in `geogenesis` (search the repo for the operation name or the leaf list) and the `userAgent` is a browser | first-party | the missing column is a one-line addition to that query in the caller, not a gaia change. Open the issue or PR against the caller; gaia keeps refusing until it ships |
| `operationName` is `null` or generic, `userAgent` is a library or tool (`python-requests`, `Go-http-client`, `curl`, `node-fetch`), `clientIp` is a cloud range | external or bot | document as expected. It is a refusal, not a mismatch; count it in the coverage target as not comparable |
| a first-party-looking `userAgent` but no matching operation in the repo | unknown | likely an old build still deployed, or a branch not on `main`. Keep it open, re-read after the next deploy of the front end |
| the same `shape` has several different first lines across pods | mixed | each pod logged a different first caller. Classify per line; the shape alone does not decide |

Do not change `edgeCheckable` or add a reduced comparison to make a refusal go away. The refusal is sound because geo-db has no read that lists relations by type without a from or to entity, and a set, count or order comparison would raise false mismatches (the `filter` nested clause is ignored, legacy non-v4 ids sort differently, derived properties are never in geo-db). Revisit when geo-db has such a scan.

## Checks before you quote a number

- The counter says how many; the log says one example per pod. Never extrapolate a rate from the lines.
- A shape labelled `other` is a bucket, not a shape.
- `gaia_api_gateway_shadow_total{result="unsupported_selection"}` and `gaia_api_gateway_shadow_unsupported_total` count the same refusals under different labels; the shape series is only bumped from `noteUnsupported`, so a path that refuses without calling it appears in the first two and not in the third. Search `noteUnsupported(` for the callers.
