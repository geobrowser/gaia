# Golden Vectors

Checked-in cross-language golden fixtures used to verify byte-exact parity between `geodb-feeder` (TypeScript) and Rust consumers (`hermes-pipeline`, `geo-db`).

## `intent-shadow-golden.json`

Stage-6 intent shadow (gate 1) golden corpus generated from the `geodb-feeder` TypeScript translator (`translateOps`, `spaceTopicIntents`, `failoverRepair`) and `applyIntents` (`chunkKey` + statement-safe chunk boundary splitting).

- **Schema:** `geodb-intent-shadow-golden/v1`
- **Chunk key domain:** `geodb-feeder:chunk:v1` (`sha256` over domain, space, edit id or `partition:offset`, `[lo, hi)`, and `\0`-joined intents, stamped as RFC 4122 UUIDv4 hex)
- **Coverage (35 edit shapes):**
  - `create`: minimal entity, legacy ID map, plain/escaped/language-tagged text, primitives, temporal/point, `entityTimes`, known-entity update, duplicate property supersede
  - `value_claim`: float+unit, decimal trailing-zero `.original`, datetime/date `.original`, point precision `.original`, `time` and `schedule` kinds
  - `close`: property `unset`, `deleteEntity` (known & predates-window), `deleteRelation` (plain & moved replacement)
  - `relation`: basic `createRelation`, positioned + legacy relation map, full facets + relation entity, `updateRelation` position move with carried facets, facet set/unset, same-edit position rewrite
  - `set_active`: same-edit delete+recreate, cross-edit reopen of journaled closed relation
  - `topic_reage`: Space topic declare + re-declare (re-age via `putIntent`), Space topic removal
  - `failover_repair`: `reactivate` (`set_active true`) and `deactivate` (`set_active false`) repair intents
  - `edge`: id-less edit (`partition:offset` `chunkKey` fallback) and statement-straddling chunk boundary movement

### Regenerating

From `geodb-feeder/`:

```bash
bun src/__tests__/generateIntentShadowVectors.ts
```

Or with Node 22+:

```bash
node --experimental-strip-types src/__tests__/generateIntentShadowVectors.ts
```

After regenerating, verify both sides:

```bash
# TypeScript feeder verification
cd geodb-feeder && npm test && npm run check && npm run lint

# Rust hermes-pipeline verification
cargo test -p hermes-pipeline --test intent_shadow_golden
```
