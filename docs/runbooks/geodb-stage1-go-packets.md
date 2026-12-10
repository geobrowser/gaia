# Stage-1 read cutover: go packets, one per field

Status: prepared 2026-12-10, nothing flipped. Every flip needs Patrick's explicit per-field go (no read cutover without it), one field at a time, `entity` first. This file is the apply and revert sheet; the sequence, pre-checks and post-checks stay in `geodb/RUNBOOK.md` sections 13.1, 13.2 (row R4) and 13.4.

Fields: entity, entities, space, spaces, relation, relations, relationsConnection, entitiesConnection, entitiesOrderedByProperty, entitiesOrderedByPropertyConnection, metas, search, searchConnection. All 13 are served by the same switch; only the field name changes.

## 1. Mechanism, flip and revert (identical for every field)

Config key and value: ConfigMap `geodb-read-source` (namespace `gaia`), file `read-source.json`, `.fields.<field>` = `"on"`. Deployment `api` mounts it as a directory volume at `/etc/geodb/read-source/read-source.json` (`api/k8s/v2/api.yaml`, no `subPath`, so kubelet updates reach the pod) and `api/src/gateway/readSourceSwitch.ts` re-reads it with a `stat` at most every 2 s. No deploy and no pod restart. Values are `off`, `shadow` (Postgres answers, geo-db is compared in the background) and `on` (geo-db serves; anything the resolver cannot answer exactly falls back to Postgres and is counted in `gaia_api_gateway_serve_fallback_total`). The ConfigMap is create-once and deliberately outside `api.yaml`, so `deploy-v2` never overwrites a flip or an auto-revert latch. `GRAPHQL_GATEWAY_FIELDS` in `api.yaml` is only the startup default for a field with no ConfigMap key, and it ships every field as `shadow`.

One-line apply and revert. Define the function once in the operator shell, then run the flip or revert line. The function stamps `lastFlipAt` in the same edit (the 24 h geodb roll freeze reads it) and clears any auto-revert latch for the field:

```bash
flip() { FIELD=$1 MODE=$2 NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ); \
  kubectl -n gaia get cm geodb-read-source -o jsonpath='{.data.read-source\.json}' \
  | jq --arg f "$FIELD" --arg m "$MODE" --arg t "$NOW" '.fields[$f]=$m | .lastFlipAt=$t | del(.reverted[$f])' \
  | jq -Rs '{data:{"read-source.json":.}}' \
  | kubectl -n gaia patch cm geodb-read-source --type=merge --patch-file /dev/stdin; }
# flip:    flip entity on
# revert:  flip entity shadow
```

Revert takes effect after the kubelet ConfigMap volume sync (default up to about 60 s plus the cache TTL; the real delay on the DO nodes was never measured, see gaps) plus up to 2 s. An auto-revert latches the tripping pod at once and writes `reverted.<field>` into the ConfigMap, which the other 14 pods honour after the same sync. A revert or an auto-revert starts the same 24 h freeze on geodb rolls (`scripts/check-geodb-freeze.py`, run by `deploy-v2`; named `freeze_override` input for an emergency).

Both the flip and the revert are ConfigMap writes on the live cluster. They are the commands to run on the go, not something this packet ran.

## 2. Key status, including the two suspected-keyless fields

The code needs no per-field key to exist. `configuredMode(field)` is `fileFields.get(field) ?? defaults.get(field) ?? "off"` (`readSourceSwitch.ts`), so a field absent from the file takes its `GRAPHQL_GATEWAY_FIELDS` startup value, which is `shadow` for all 13, and a field in neither source is `off`. Both stay on Postgres.

- Manifest on main (`api/k8s/v2/geodb-read-source-configmap.yaml`): all 14 keys (13 fields plus `entityCards`), all `shadow`, since #1722 and #1724.
- Live ConfigMap (read-only `kubectl get`, 2026-12-10, created 2026-11-20T03:39:08Z): 12 keys, all `shadow`. `relationsConnection` and `entitiesOrderedByPropertyConnection` are absent because the ConfigMap is create-once and was applied before those two fields were added. Live api env `GRAPHQL_GATEWAY_FIELDS` names both as `shadow`.
- Effect: both fields are in `shadow` today, same as the rest. The `flip` function creates the key when it flips (`.fields[$f]=$m`). No gaia change is needed, so this PR adds none: the default-unchanged tests already exist (section 3).
- Optional no-op prerequisite: `flip relationsConnection shadow` and `flip entitiesOrderedByPropertyConnection shadow` would add the two keys without changing behaviour. It stamps `lastFlipAt` and so starts the 24 h geodb roll freeze, which is why it is not recommended ahead of the go.

## 3. Proof from non-live runs

Run in a fresh worktree of origin/main (67b2fa6e), `bunx vitest run` in `api/`, 110 tests, all pass:

- `src/gateway/__tests__/readSourceSwitch.test.ts` (25): runtime off/shadow/on without restart; auto-revert on error rate and on latency; latch persisted to the ConfigMap and cleared by deleting the key; keyless fields resolve to the safe default and never serve; invalid values rejected; a keyless field flips live by adding its key (uses `relationsConnection` and `entitiesOrderedByPropertyConnection`); search served after a runtime flip with `GEODB_SEARCH_SERVE` off; `lastFlipAt` gauge.
- `src/gateway/__tests__/readSourceFailSafeAllFields.test.ts` (30): all 14 fields resolve to Postgres on a missing, malformed or invalid key, and never route to a serve.
- `src/geodb/__tests__/fridayFieldsRouting.test.ts` (9): every one of the 13 fields has a resolver key (static and runtime), appears in the manifest and in `api.yaml`, fails closed when off or shadow, and routes to geo-db when on.
- `src/gateway/__tests__/shadowFlagsManifest.test.ts` (9) and `src/gateway/__tests__/searchServe.test.ts` (37).

Extra probe (not committed): the live ConfigMap's 12-key JSON was copied to a scratch file, the `flip` jq was applied to the copy for `relationsConnection`, `entitiesOrderedByPropertyConnection` and `entity` (on, then shadow), and the real `createReadSourceSwitch` with `GRAPHQL_GATEWAY_FIELDS` startup defaults read it after each step. Result for all three: `before=shadow on=on revert=shadow`. The copy gained both missing keys and a `lastFlipAt`. This proves the jq output and the switch parse, not the kubelet propagation delay and not geo-db answers.

Not covered by any non-live run in this packet: a local api against a local geodb serving each field end to end. The resolver unit tests live next to each `*Serve.ts` (`api/src/gateway/__tests__`), and the cluster scorecard is the evidence for answer equality.

## 4. Alerts and auto-revert that fire on a regression (existing rules only)

All in `monitoring/k8s/v2/geodb-gateway-serve-alerts.yaml`, applied by `deploy-monitoring-rules.yml`, each labelled per `field`:

- Auto-revert (in process, no human): at least 100 outcomes per pod in 15 min and either more than 10% failure-class fallbacks (`timeout`, `overloaded`, `client_failed`, `bad_request`, `error`, `id_map`) or served p99 over 250 ms. Live env `GEODB_READ_SOURCE_MIN_SAMPLES=100`. Reports `gaia_api_gateway_read_source_auto_revert_total{field,reason}`.
- `GatewayReadSourceAutoReverted`: a field is latched back to Postgres.
- `GatewayServeFallbackHigh`: failure-class fallbacks over 10% of at least 20 served operations in 15 min, 8 min.
- `GatewayServeLatencyHigh`: served p99 over 0.25 s with at least 20 served in 15 min, 8 min.
- `GatewayServeTruncatedHigh`: more than 5% of served operations declined as truncated.
- `GatewayOnWithoutResolver`: a field is `on` with no resolver registered.
- `GatewayReadSourceReloadFailing`: the ConfigMap file fails to reload (last known good kept).
- Search only: `SearchTieKeysTimeoutShareHigh`, `GatewaySearchTop1RatioLow` (info), `GatewaySearchComparedLow` and `GatewayShadowSlowerThanPostgres` (shadow side).

Shadow rules (`GatewayShadowFailing`, `GatewayShadowFailedShareHigh`, `GatewayShadowMismatchRateHigh`) stop applying once a field is `on`, because a served field is not shadowed. Wrong answers after a flip are therefore not caught by any alert (see gaps).

Traffic estimates in each packet are 6 h `gaia_api_gateway_shadow_total` divided by the field's sample rate in `api.yaml`, per 15 min, read from Prometheus on 2026-12-10. They are rough (shadow counts include declines and skips).

## 5. Where each field's scorecard evidence will be

In the geo-db repo on origin/final:

```
tools/cutover_scorecard.py --short 6h --long 6h --lat-window 6h --window 6h \
  --at <lastRollZ+6h> --roll-exclude ~/.claude/geo-work-queue/bin-workers/roll-exclude-windows.txt --verdict
```

`<lastRollZ>` is the end of the last geodb or api roll window in that file (the geodb pod start time from `kubectl -n gaia get pod geodb-0 -o jsonpath='{.status.startTime}'` or the last api ReplicaSet creation, whichever is later). The `--verdict` table prints one PASS or HOLD row per field against the failed bar (below 1%) and the mismatch bar (below 0.1%); the R, N, C, L, Z cells are explained in `docs/runbooks/geodb-cutover-scorecard-legend.md`. Search fields read the organic judged series. After a flip the field's shadow counters stop, so the evidence that decides the go is the pre-flip run; post-flip evidence is the serve series in section 4 (`gaia_api_gateway_served_total`, `gaia_api_gateway_serve_fallback_total`, `gaia_api_gateway_serve_seconds`).

## 6. Packets

### 1. `entity`

- Resolver: createEntityResolver (api/src/gateway/entityServe.ts). Widenings, all off by default: GEODB_ENTITY_NESTED_SERVE, GEODB_ENTITY_LISTS_SERVE (nested names and membership lists), plus the entity-columns ranked-read path (GEODB_RANKED_READS_SERVE); all off, so without them those shapes decline to Postgres.
- Flip (`FIELD=entity`): `entity` goes `shadow` to `on` in ConfigMap `geodb-read-source`. Run `kubectl -n gaia get cm geodb-read-source -o jsonpath='{.data.read-source\.json}'` first and confirm `.fields.entity` is `"shadow"` (or absent), no `reverted.entity`, and `lastFlipAt` is more than 24 h old or absent.
- Flip command: `flip entity on` (shell function, section 1). Revert command: `flip entity shadow`.
- Revert time: kubelet ConfigMap volume sync (default up to about 60 s plus cache TTL; not measured on these nodes) plus up to 2 s for the api stat check. A pod that trips auto-revert latches in memory at once.
- Proof, non-live: section 3 test files (all 110 tests pass), and the live-shape probe in section 3 which flipped `entity` on and back to shadow against the real `createReadSourceSwitch`. 
- Regression signals (existing rules, section 4): `GatewayServeFallbackHigh`, `GatewayServeLatencyHigh`, `GatewayReadSourceAutoReverted`, `GatewayOnWithoutResolver`, `GatewayServeTruncatedHigh`. Estimated eligible operations per 15 min fleet-wide: ~11,900. In-process auto-revert (100 samples per pod in 15 min, 15 pods): yes.
- Scorecard evidence: section 5 command; read the `entity` row (and, for the Z table, the wire op row it rides).
- Note: Patrick's order rule: this field goes first, before entityCards and every other field.

### 2. `entities`

- Resolver: createEntitiesResolver (entitiesServe.ts). Widenings, all off by default: GEODB_ENTITIES_CARDS_SERVE, GEODB_ENTITIES_FILTER_SERVE (card-selecting and filtered pages); off, those pages decline.
- Flip (`FIELD=entities`): `entities` goes `shadow` to `on` in ConfigMap `geodb-read-source`. Run `kubectl -n gaia get cm geodb-read-source -o jsonpath='{.data.read-source\.json}'` first and confirm `.fields.entities` is `"shadow"` (or absent), no `reverted.entities`, and `lastFlipAt` is more than 24 h old or absent.
- Flip command: `flip entities on` (shell function, section 1). Revert command: `flip entities shadow`.
- Revert time: kubelet ConfigMap volume sync (default up to about 60 s plus cache TTL; not measured on these nodes) plus up to 2 s for the api stat check. A pod that trips auto-revert latches in memory at once.
- Proof, non-live: section 3 test files (all 110 tests pass), and the live-shape probe in section 3 which flipped `entities` on and back to shadow against the real `createReadSourceSwitch`. 
- Regression signals (existing rules, section 4): `GatewayServeFallbackHigh`, `GatewayServeLatencyHigh`, `GatewayReadSourceAutoReverted`, `GatewayOnWithoutResolver`, `GatewayServeTruncatedHigh`. Estimated eligible operations per 15 min fleet-wide: ~3,600. In-process auto-revert (100 samples per pod in 15 min, 15 pods): yes.
- Scorecard evidence: section 5 command; read the `entities` row (and, for the Z table, the wire op row it rides).


### 3. `space`

- Resolver: createSpaceResolver, root `space` (spaceServe.ts). Widenings, all off by default: GEODB_SPACES_PAGE_TOPIC_SERVE (page/topic selections); off, those decline.
- Flip (`FIELD=space`): `space` goes `shadow` to `on` in ConfigMap `geodb-read-source`. Run `kubectl -n gaia get cm geodb-read-source -o jsonpath='{.data.read-source\.json}'` first and confirm `.fields.space` is `"shadow"` (or absent), no `reverted.space`, and `lastFlipAt` is more than 24 h old or absent.
- Flip command: `flip space on` (shell function, section 1). Revert command: `flip space shadow`.
- Revert time: kubelet ConfigMap volume sync (default up to about 60 s plus cache TTL; not measured on these nodes) plus up to 2 s for the api stat check. A pod that trips auto-revert latches in memory at once.
- Proof, non-live: section 3 test files (all 110 tests pass), and the live-shape probe in section 3 which flipped `space` on and back to shadow against the real `createReadSourceSwitch`. 
- Regression signals (existing rules, section 4): `GatewayServeFallbackHigh`, `GatewayServeLatencyHigh`, `GatewayReadSourceAutoReverted`, `GatewayOnWithoutResolver`, `GatewayServeTruncatedHigh`. Estimated eligible operations per 15 min fleet-wide: ~1,300. In-process auto-revert (100 samples per pod in 15 min, 15 pods): no (under 100 per pod).
- Scorecard evidence: section 5 command; read the `space` row (and, for the Z table, the wire op row it rides).
- Note: `address` and `topicId` come from the governance system Space keyed records.

### 4. `spaces`

- Resolver: createSpaceResolver, root `spaces` (spaceServe.ts). Widenings, all off by default: GEODB_SPACES_PAGE_TOPIC_SERVE; off, declines.
- Flip (`FIELD=spaces`): `spaces` goes `shadow` to `on` in ConfigMap `geodb-read-source`. Run `kubectl -n gaia get cm geodb-read-source -o jsonpath='{.data.read-source\.json}'` first and confirm `.fields.spaces` is `"shadow"` (or absent), no `reverted.spaces`, and `lastFlipAt` is more than 24 h old or absent.
- Flip command: `flip spaces on` (shell function, section 1). Revert command: `flip spaces shadow`.
- Revert time: kubelet ConfigMap volume sync (default up to about 60 s plus cache TTL; not measured on these nodes) plus up to 2 s for the api stat check. A pod that trips auto-revert latches in memory at once.
- Proof, non-live: section 3 test files (all 110 tests pass), and the live-shape probe in section 3 which flipped `spaces` on and back to shadow against the real `createReadSourceSwitch`. 
- Regression signals (existing rules, section 4): `GatewayServeFallbackHigh`, `GatewayServeLatencyHigh`, `GatewayReadSourceAutoReverted`, `GatewayOnWithoutResolver`, `GatewayServeTruncatedHigh`. Estimated eligible operations per 15 min fleet-wide: ~1,200. In-process auto-revert (100 samples per pod in 15 min, 15 pods): no (under 100 per pod).
- Scorecard evidence: section 5 command; read the `spaces` row (and, for the Z table, the wire op row it rides).
- Note: Same resolver module and deps as `space`; flip them separately.

### 5. `relation`

- Resolver: createRelationResolver (relationServe.ts). Widenings, all off by default: none.
- Flip (`FIELD=relation`): `relation` goes `shadow` to `on` in ConfigMap `geodb-read-source`. Run `kubectl -n gaia get cm geodb-read-source -o jsonpath='{.data.read-source\.json}'` first and confirm `.fields.relation` is `"shadow"` (or absent), no `reverted.relation`, and `lastFlipAt` is more than 24 h old or absent.
- Flip command: `flip relation on` (shell function, section 1). Revert command: `flip relation shadow`.
- Revert time: kubelet ConfigMap volume sync (default up to about 60 s plus cache TTL; not measured on these nodes) plus up to 2 s for the api stat check. A pod that trips auto-revert latches in memory at once.
- Proof, non-live: section 3 test files (all 110 tests pass), and the live-shape probe in section 3 which flipped `relation` on and back to shadow against the real `createReadSourceSwitch`. 
- Regression signals (existing rules, section 4): `GatewayServeFallbackHigh`, `GatewayServeLatencyHigh`, `GatewayReadSourceAutoReverted`, `GatewayOnWithoutResolver`, `GatewayServeTruncatedHigh`. Estimated eligible operations per 15 min fleet-wide: ~16,000. In-process auto-revert (100 samples per pod in 15 min, 15 pods): yes.
- Scorecard evidence: section 5 command; read the `relation` row (and, for the Z table, the wire op row it rides).


### 6. `relations`

- Resolver: createRelationsResolver (relationsServe.ts). Widenings, all off by default: GEODB_RELATIONS_ID_KEYSET_SERVE, GEODB_RELATIONS_REAL_ID_SERVE, GEODB_RELATIONS_LIST_SPACE_ORDER_SERVE; off, those shapes decline.
- Flip (`FIELD=relations`): `relations` goes `shadow` to `on` in ConfigMap `geodb-read-source`. Run `kubectl -n gaia get cm geodb-read-source -o jsonpath='{.data.read-source\.json}'` first and confirm `.fields.relations` is `"shadow"` (or absent), no `reverted.relations`, and `lastFlipAt` is more than 24 h old or absent.
- Flip command: `flip relations on` (shell function, section 1). Revert command: `flip relations shadow`.
- Revert time: kubelet ConfigMap volume sync (default up to about 60 s plus cache TTL; not measured on these nodes) plus up to 2 s for the api stat check. A pod that trips auto-revert latches in memory at once.
- Proof, non-live: section 3 test files (all 110 tests pass), and the live-shape probe in section 3 which flipped `relations` on and back to shadow against the real `createReadSourceSwitch`. 
- Regression signals (existing rules, section 4): `GatewayServeFallbackHigh`, `GatewayServeLatencyHigh`, `GatewayReadSourceAutoReverted`, `GatewayOnWithoutResolver`, `GatewayServeTruncatedHigh`. Estimated eligible operations per 15 min fleet-wide: ~2,900. In-process auto-revert (100 samples per pod in 15 min, 15 pods): yes (near the floor).
- Scorecard evidence: section 5 command; read the `relations` row (and, for the Z table, the wire op row it rides).


### 7. `relationsConnection`

- Resolver: createRelationsConnectionResolver (relationsServe.ts). Widenings, all off by default: GEODB_RELATIONS_REAL_ID_SERVE, GEODB_RELATIONS_CONNECTION_EDGES_SERVE; off, those shapes decline.
- Flip (`FIELD=relationsConnection`): `relationsConnection` goes `shadow` to `on` in ConfigMap `geodb-read-source`. The key is absent in the live ConfigMap; the jq in section 1 creates it. Run `kubectl -n gaia get cm geodb-read-source -o jsonpath='{.data.read-source\.json}'` first and confirm `.fields.relationsConnection` is `"shadow"` (or absent), no `reverted.relationsConnection`, and `lastFlipAt` is more than 24 h old or absent.
- Flip command: `flip relationsConnection on` (shell function, section 1). Revert command: `flip relationsConnection shadow`.
- Revert time: kubelet ConfigMap volume sync (default up to about 60 s plus cache TTL; not measured on these nodes) plus up to 2 s for the api stat check. A pod that trips auto-revert latches in memory at once.
- Proof, non-live: section 3 test files (all 110 tests pass), and the live-shape probe in section 3 which flipped `relationsConnection` on and back to shadow against the real `createReadSourceSwitch`. The keyless case has its own tests (`resolves keyless fields ...` and `flips a keyless field live ...`).
- Regression signals (existing rules, section 4): `GatewayServeFallbackHigh`, `GatewayServeLatencyHigh`, `GatewayReadSourceAutoReverted`, `GatewayOnWithoutResolver`, `GatewayServeTruncatedHigh`. Estimated eligible operations per 15 min fleet-wide: ~1,500. In-process auto-revert (100 samples per pod in 15 min, 15 pods): borderline (about 100 per pod).
- Scorecard evidence: section 5 command; read the `relationsConnection` row (and, for the Z table, the wire op row it rides).
- Note: KEYLESS LIVE: the live ConfigMap has no `relationsConnection` key (12 keys; created 2026-11-20). See section 2.

### 8. `entitiesConnection`

- Resolver: createEntitiesConnectionResolver (entitiesConnectionServe.ts). Widenings, all off by default: GEODB_NODE_VALUES_SERVE, GEODB_NODE_CARDS_SERVE, and the count/created-at serve widenings; off, those shapes decline.
- Flip (`FIELD=entitiesConnection`): `entitiesConnection` goes `shadow` to `on` in ConfigMap `geodb-read-source`. Run `kubectl -n gaia get cm geodb-read-source -o jsonpath='{.data.read-source\.json}'` first and confirm `.fields.entitiesConnection` is `"shadow"` (or absent), no `reverted.entitiesConnection`, and `lastFlipAt` is more than 24 h old or absent.
- Flip command: `flip entitiesConnection on` (shell function, section 1). Revert command: `flip entitiesConnection shadow`.
- Revert time: kubelet ConfigMap volume sync (default up to about 60 s plus cache TTL; not measured on these nodes) plus up to 2 s for the api stat check. A pod that trips auto-revert latches in memory at once.
- Proof, non-live: section 3 test files (all 110 tests pass), and the live-shape probe in section 3 which flipped `entitiesConnection` on and back to shadow against the real `createReadSourceSwitch`. 
- Regression signals (existing rules, section 4): `GatewayServeFallbackHigh`, `GatewayServeLatencyHigh`, `GatewayReadSourceAutoReverted`, `GatewayOnWithoutResolver`, `GatewayServeTruncatedHigh`. Estimated eligible operations per 15 min fleet-wide: ~1,200. In-process auto-revert (100 samples per pod in 15 min, 15 pods): no (under 100 per pod).
- Scorecard evidence: section 5 command; read the `entitiesConnection` row (and, for the Z table, the wire op row it rides).


### 9. `entitiesOrderedByProperty`

- Resolver: createEntitiesOrderedByPropertyResolver (entitiesOrderedByPropertyServe.ts). Widenings, all off by default: none read from env beyond the card config orderPick flag (shadow-side).
- Flip (`FIELD=entitiesOrderedByProperty`): `entitiesOrderedByProperty` goes `shadow` to `on` in ConfigMap `geodb-read-source`. Run `kubectl -n gaia get cm geodb-read-source -o jsonpath='{.data.read-source\.json}'` first and confirm `.fields.entitiesOrderedByProperty` is `"shadow"` (or absent), no `reverted.entitiesOrderedByProperty`, and `lastFlipAt` is more than 24 h old or absent.
- Flip command: `flip entitiesOrderedByProperty on` (shell function, section 1). Revert command: `flip entitiesOrderedByProperty shadow`.
- Revert time: kubelet ConfigMap volume sync (default up to about 60 s plus cache TTL; not measured on these nodes) plus up to 2 s for the api stat check. A pod that trips auto-revert latches in memory at once.
- Proof, non-live: section 3 test files (all 110 tests pass), and the live-shape probe in section 3 which flipped `entitiesOrderedByProperty` on and back to shadow against the real `createReadSourceSwitch`. 
- Regression signals (existing rules, section 4): `GatewayServeFallbackHigh`, `GatewayServeLatencyHigh`, `GatewayReadSourceAutoReverted`, `GatewayOnWithoutResolver`, `GatewayServeTruncatedHigh`. Estimated eligible operations per 15 min fleet-wide: ~1,600. In-process auto-revert (100 samples per pod in 15 min, 15 pods): borderline (about 100 per pod).
- Scorecard evidence: section 5 command; read the `entitiesOrderedByProperty` row (and, for the Z table, the wire op row it rides).


### 10. `entitiesOrderedByPropertyConnection`

- Resolver: createEntitiesOrderedByPropertyConnectionResolver (entitiesOrderedByPropertyConnectionServe.ts). Widenings, all off by default: GEODB_NODE_VALUES_SERVE, GEODB_NODE_CARDS_SERVE; off, those shapes decline.
- Flip (`FIELD=entitiesOrderedByPropertyConnection`): `entitiesOrderedByPropertyConnection` goes `shadow` to `on` in ConfigMap `geodb-read-source`. The key is absent in the live ConfigMap; the jq in section 1 creates it. Run `kubectl -n gaia get cm geodb-read-source -o jsonpath='{.data.read-source\.json}'` first and confirm `.fields.entitiesOrderedByPropertyConnection` is `"shadow"` (or absent), no `reverted.entitiesOrderedByPropertyConnection`, and `lastFlipAt` is more than 24 h old or absent.
- Flip command: `flip entitiesOrderedByPropertyConnection on` (shell function, section 1). Revert command: `flip entitiesOrderedByPropertyConnection shadow`.
- Revert time: kubelet ConfigMap volume sync (default up to about 60 s plus cache TTL; not measured on these nodes) plus up to 2 s for the api stat check. A pod that trips auto-revert latches in memory at once.
- Proof, non-live: section 3 test files (all 110 tests pass), and the live-shape probe in section 3 which flipped `entitiesOrderedByPropertyConnection` on and back to shadow against the real `createReadSourceSwitch`. The keyless case has its own tests (`resolves keyless fields ...` and `flips a keyless field live ...`).
- Regression signals (existing rules, section 4): `GatewayServeFallbackHigh`, `GatewayServeLatencyHigh`, `GatewayReadSourceAutoReverted`, `GatewayOnWithoutResolver`, `GatewayServeTruncatedHigh`. Estimated eligible operations per 15 min fleet-wide: ~50. In-process auto-revert (100 samples per pod in 15 min, 15 pods): no (about 50 per 15 min fleet-wide).
- Scorecard evidence: section 5 command; read the `entitiesOrderedByPropertyConnection` row (and, for the Z table, the wire op row it rides).
- Note: KEYLESS LIVE: no `entitiesOrderedByPropertyConnection` key in the live ConfigMap. See section 2. Very thin traffic: the 15-minute serve alerts need 20 served operations.

### 11. `metas`

- Resolver: createMetasResolver (metasServe.ts), one derived-collection scan. Widenings, all off by default: none.
- Flip (`FIELD=metas`): `metas` goes `shadow` to `on` in ConfigMap `geodb-read-source`. Run `kubectl -n gaia get cm geodb-read-source -o jsonpath='{.data.read-source\.json}'` first and confirm `.fields.metas` is `"shadow"` (or absent), no `reverted.metas`, and `lastFlipAt` is more than 24 h old or absent.
- Flip command: `flip metas on` (shell function, section 1). Revert command: `flip metas shadow`.
- Revert time: kubelet ConfigMap volume sync (default up to about 60 s plus cache TTL; not measured on these nodes) plus up to 2 s for the api stat check. A pod that trips auto-revert latches in memory at once.
- Proof, non-live: section 3 test files (all 110 tests pass), and the live-shape probe in section 3 which flipped `metas` on and back to shadow against the real `createReadSourceSwitch`. 
- Regression signals (existing rules, section 4): `GatewayServeFallbackHigh`, `GatewayServeLatencyHigh`, `GatewayReadSourceAutoReverted`, `GatewayOnWithoutResolver`, `GatewayServeTruncatedHigh`. Estimated eligible operations per 15 min fleet-wide: ~1,400. In-process auto-revert (100 samples per pod in 15 min, 15 pods): no (under 100 per pod).
- Scorecard evidence: section 5 command; read the `metas` row (and, for the Z table, the wire op row it rides).


### 12. `search`

- Resolver: createSearchResolver (searchServe.ts). Widenings, all off by default: GEODB_SEARCH_SERVE (env, stays `off`) and GEODB_SEARCH_SERVE_EVERY_SPACE (unset). With the env off, the ConfigMap key alone enables serve; with every-Space serve unset a Space-scoped search is served and an unscoped one declines.
- Flip (`FIELD=search`): `search` goes `shadow` to `on` in ConfigMap `geodb-read-source`. Run `kubectl -n gaia get cm geodb-read-source -o jsonpath='{.data.read-source\.json}'` first and confirm `.fields.search` is `"shadow"` (or absent), no `reverted.search`, and `lastFlipAt` is more than 24 h old or absent.
- Flip command: `flip search on` (shell function, section 1). Revert command: `flip search shadow`.
- Revert time: kubelet ConfigMap volume sync (default up to about 60 s plus cache TTL; not measured on these nodes) plus up to 2 s for the api stat check. A pod that trips auto-revert latches in memory at once.
- Proof, non-live: section 3 test files (all 110 tests pass), and the live-shape probe in section 3 which flipped `search` on and back to shadow against the real `createReadSourceSwitch`. 
- Regression signals (existing rules, section 4): `GatewayServeFallbackHigh`, `GatewayServeLatencyHigh`, `GatewayReadSourceAutoReverted`, `GatewayOnWithoutResolver`, `GatewayServeTruncatedHigh`. Estimated eligible operations per 15 min fleet-wide: ~7 (organic is lower: most search shadows are the in-pod synthetic probe). In-process auto-revert (100 samples per pod in 15 min, 15 pods): no. Extra: GatewaySearchTop1RatioLow (info only), SearchTieKeysTimeoutShareHigh, GatewaySearchComparedLow (shadow side).
- Scorecard evidence: section 5 command; read the `search` row (and, for the Z table, the wire op row it rides).
- Note: Thin organic traffic. The two search fields never reach the 20-operation floor of the 15-minute serve alerts. See the gap list.

### 13. `searchConnection`

- Resolver: createSearchResolver (searchServe.ts), searchConnection root. Widenings, all off by default: same as `search`.
- Flip (`FIELD=searchConnection`): `searchConnection` goes `shadow` to `on` in ConfigMap `geodb-read-source`. Run `kubectl -n gaia get cm geodb-read-source -o jsonpath='{.data.read-source\.json}'` first and confirm `.fields.searchConnection` is `"shadow"` (or absent), no `reverted.searchConnection`, and `lastFlipAt` is more than 24 h old or absent.
- Flip command: `flip searchConnection on` (shell function, section 1). Revert command: `flip searchConnection shadow`.
- Revert time: kubelet ConfigMap volume sync (default up to about 60 s plus cache TTL; not measured on these nodes) plus up to 2 s for the api stat check. A pod that trips auto-revert latches in memory at once.
- Proof, non-live: section 3 test files (all 110 tests pass), and the live-shape probe in section 3 which flipped `searchConnection` on and back to shadow against the real `createReadSourceSwitch`. 
- Regression signals (existing rules, section 4): `GatewayServeFallbackHigh`, `GatewayServeLatencyHigh`, `GatewayReadSourceAutoReverted`, `GatewayOnWithoutResolver`, `GatewayServeTruncatedHigh`. Estimated eligible operations per 15 min fleet-wide: ~3. In-process auto-revert (100 samples per pod in 15 min, 15 pods): no. Extra: GatewaySearchTop1RatioLow (info only), SearchTieKeysTimeoutShareHigh, GatewaySearchComparedLow (shadow side).
- Scorecard evidence: section 5 command; read the `searchConnection` row (and, for the Z table, the wire op row it rides).
- Note: Same as `search`; thinner still.

## 7. Gaps

1. No end-to-end local run per field. The proof is the switch, routing and resolver unit tests plus the jq probe; no local api was run against a local geodb answering each field.
2. Revert latency is not measured. It is the kubelet ConfigMap sync (assumed about 60 s plus cache TTL) plus 2 s; nobody timed a patch to pod pickup on these nodes. The first real flip's revert should be timed.
3. No alert catches wrong answers after a flip. The shadow mismatch alerts stop once a field is `on`, and the serve alerts only see failures and latency. The only mismatch evidence is the pre-flip scorecard; a post-flip comparison would need a continuing sample, which does not exist.
4. Thin fields have no effective guard. In-process auto-revert needs 100 outcomes per pod in 15 min (15 pods), so only entity, entities, relation and relations (and borderline relationsConnection and entitiesOrderedByProperty) can trip it. The fleet-wide serve alerts need 20 served operations in 15 min, which `search` (about 7 per 15 min, mostly the probe), `searchConnection` (about 3) and `entitiesOrderedByPropertyConnection` (about 50 shadow, fewer served) may not reach. For those a human revert is the only guard.
5. The live ConfigMap lacks the `relationsConnection` and `entitiesOrderedByPropertyConnection` keys. Harmless (section 2); the flip creates them.
6. Serve widenings (nested entity, entity lists, cards, filters, node values and cards, relation id keysets and real ids, space page/topic, search every-Space) are all off, so those query shapes decline to Postgres even with the field `on`. A field `on` serves only the narrow default shapes; turning on a widening is a separate env change and a separate go.
