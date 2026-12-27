# geo-db entity cards, stage 1: runbook (testnet)

What this stands up: a geo-db replica (StatefulSet `geodb-0` running `serve`, plus a separate `geodb-feeder` Deployment) fed from
`testnet.knowledge.edits`, and the api reading entity cards from it behind `GEODB_ENTITY_CARDS`.
Postgres stays the system of record and the fallback. The flag ships `off`; nothing changes for
users until you flip it. Context is `geo-testnet-k8s`, namespace `gaia`.

```bash
K="kubectl --context do-nyc2-geo-testnet-k8s -n gaia"   # adjust the context name to yours
```

## 0. Before you start (once)

Four things only a human with the right access can make. None is in git.

1. A GitHub token for the image build (geo-db and its siblings are private): a fine-grained PAT with
   read-only Contents on `geobrowser/geo-db`, `atom-swap`, `zblake3`, `envelope`, `auth`, `tidy`,
   `zrapidhash`, `grc-20-new`. Add it as the gaia Actions secret `GEO_DB_READ_TOKEN`.
2. A dedicated Kafka user for the feeder (not `kafka-credentials`, not the kg-indexer's): in the DO
   Kafka cluster, create user `geodb-feeder` and give it consume (read) on `testnet.knowledge.edits`
   and nothing else. Its consumer group is `geodb-feeder-v1-testnet`; if the cluster lists group ACLs
   separately, grant read on that group too.
3. The four Secrets, created from files so nothing lands in shell history. `geodb-client keygen`
   comes from the image (step 1) or any build of geo-db `final`:

```bash
# feeder's Kafka login; broker and CA are public values, copied from the kg-indexer's secret
BROKER=$($K get secret kg-indexer-secrets -o jsonpath='{.data.KAFKA_BROKER}' | base64 -d)
CA=$($K get secret kg-indexer-secrets -o jsonpath='{.data.KAFKA_SSL_CA_PEM}' | base64 -d)
$K create secret generic geodb-feeder-kafka \
  --from-literal=KAFKA_BROKER="$BROKER" --from-literal=KAFKA_SSL_CA_PEM="$CA" \
  --from-literal=KAFKA_USERNAME=geodb-feeder --from-file=KAFKA_PASSWORD=./geodb-feeder-kafka-password.txt

# store secret: fixes every Space id. Create once, never rotate (a new one founds different ids).
od -An -N32 -tx1 /dev/urandom | tr -d ' \n' > secret.hex
$K create secret generic geodb-store-secret --from-file=secret.hex=./secret.hex

# the feeder's write key and the api's read-only key
for who in writer reader; do
  docker run --rm -v "$PWD:/k" -w /k registry.digitalocean.com/geo/geodb:7d32584825 \
    geodb-client --key $who.key keygen > $who.keyid
  $K create secret generic geodb-$who-key --from-file=key=./$who.key --from-file=keyid=./$who.keyid
done
shred -u secret.hex writer.key reader.key 2>/dev/null || rm -P secret.hex writer.key reader.key
```

   `keyid` must be the bare 64-hex id with no trailing text. Check it with `cat writer.keyid` before the
   `create secret` lines, and re-run `keygen` if it prints anything else.
4. Nothing to create for `geodb-space-map`: serve's supervisor creates it and publishes `node-id` and
   `sealer-id`; the feeder adds `space-map.json`.

## 1. Deploy order

Each step is a manual dispatch from `main` after the PR is merged. Wait for green before the next.

```bash
# a. geodb image (serve + client), pinned at geo-db final 4d3b31dff4. ~1 h of compile.
gh workflow run build-geodb-image.yml --ref main -f geodb_ref=4d3b31dff4
# b. feeder image
gh workflow run build-v2-images.yml --ref main -f service=geodb-feeder
# c. the replica, two dispatches. Serve first (StatefulSet geodb, its Service, RBAC, serve config, NetworkPolicy: geodb.yaml, pinned
#    geodb image, the tag input is ignored). Then the feeder (Deployment geodb-feeder, its Service and PVC, card-replay, snapshot:
#    geodb-feeder.yaml). TAG = the 8-char sha of the run in (b). A feeder dispatch never touches serve; a serve dispatch rolls serve to
#    whatever geodb.yaml pins on main and nothing else.
gh workflow run deploy-v2.yml --ref main -f service=geodb-serve -f tag=pinned -f cluster=geo-testnet-k8s
gh workflow run deploy-v2.yml --ref main -f service=geodb-feeder -f tag=<TAG> -f cluster=geo-testnet-k8s
$K rollout status statefulset/geodb && $K rollout status deployment/geodb-feeder
# d. alerts
kubectl --context do-nyc2-geo-testnet-k8s apply -f monitoring/k8s/v2/geodb-feeder-alerts.yaml \
  -f monitoring/k8s/v2/hermes-metrics-servicemonitor.yaml
# e. api, last: it carries the init container that reads the node id, and it needs the pinned geodb image to
#    exist in the registry (step a) or its pods stay in ImagePullBackOff and the rollout stalls.
gh workflow run build-v2-images.yml --ref main -f service=api
gh workflow run deploy-v2.yml --ref main -f service=api -f tag=<API TAG> -f cluster=geo-testnet-k8s
```

Why (e) comes after (c): the api's init container writes its binding from `node-id` in ConfigMap
`geodb-space-map`, which serve's supervisor publishes on its first start. If the api rolled out first it
would start without a binding and answer every card from Postgres. Harmless, but fix it by
`$K rollout restart deployment/api` once the ConfigMap has `node-id`.

Check the replica is up and filling:

```bash
$K get pod geodb-0                        # 1/1 Running (serve)
$K get pod -l app=geodb-feeder            # 1/1 Running (feeder)
$K get cm geodb-space-map -o jsonpath='{.data.node-id}{"\n"}{.data.sealer-id}{"\n"}'   # 64 hex each
$K logs deploy/geodb-feeder --tail=20     # JSON lines: "founded space", "applied"
$K logs geodb-0 --tail=20                 # serve and supervisor
$K port-forward svc/geodb-feeder 9090 &  curl -s localhost:9090/metrics | grep -E 'consumer_lag|spaces|dead_letters'
```

The first start founds one geo-db Space per gaia Space, online over the wire (`geodb-client found`);
serve is never restarted for it, but a long topic with many Spaces still takes a while before the lag
falls. That is normal; `geodb_feeder_spaces` rises, then `geodb_feeder_consumer_lag` falls.

### 1b. Deploy window of 11-13: the feeder (#1566 and the fixes behind it), the geodb pin, the alerts

Ordered steps for the next window. Read-only checks use `K="kubectl -n gaia"` (bash; in zsh write it out or use `${=K}`); kubectl against
these clusters is flaky, so retry a failed read two or three times before treating it as real. Nothing here reads a Secret.

**State read 2026-11-13 05:10Z (live objects with `kubectl get`; PR state with `gh pr view`):**

| thing | state |
| -- | -- |
| live `sts/geodb` serve | `geodb:8050918d2f`. Serve has never run the 2103bd8335 pin or 8cba4da996. |
| live `deploy/geodb-feeder`, container `feeder` | `geodb-feeder:bdada8fb`, built 11-12 22:20Z from a `main` that has none of the fixes below |
| live `deploy/geodb-feeder`, init container `geodb-setup` | `geodb:67b6974a5e` (the `geodb-client` binary the feeder runs comes from this image, not from the feeder image) |
| live `geodb-card-replay` | `geodb-feeder:edc7e8a4` |
| live `deploy/api` | `api:7b2500a9afec...` (full sha), init container `geodb:8cba4da996` |
| `main` pins (`geodb.yaml` serve, `geodb-feeder.yaml` `geodb-setup`, every client's `geodb-setup`) | `geodb:31494e0070` (12-02, #1941: the ISS-862-519 zero-slot scope crash fix; previous pins `24a777ece5` (#1872) and `9fb1312796`). **No migrate**: zero-migrate image swap (`src/format/fingerprint.zig` unchanged, `persistent_revision` 10, `wire_payload` 23); serve rolls first, then the clients, `api` last, and rollback is a plain image swap back to `24a777ece5` (or `9fb1312796`). Previous pin `9fb1312796` notes (11-25, build run 45711624926; previous pin `727c925f8e`; the migrate ran from the `c80fe32c0e` image, same revision 10, and `9fb1312796` adds only the S3 deadline fix (cold tiering, default off) and tests): **One-way migrate**: `persistent_revision` 9 to 10; serve rolls first after `geodb-migrate` (RUNBOOK 8d steps, store-rev10 swapped in, store-rev9 kept), then the clients, `api` last. The only wire change is `flag_bulk_admission` (0x0080) added to `flags_assigned`: the new serve accepts every header old clients send, the old serve refuses the bulk flag, so roll back clients first, then swap `store-rev9` back and redeploy serve on `727c925f8e`. Previous pin `727c925f8e` notes: **No migrate**: `persistent_revision` 9 and `payload_min_supported` 21 are unchanged, and the `src/format` changes are additive (new `sys.prov.*` names, hashed from their text so no id moves; new Aura and wire helpers; sketch shift widenings with no byte change). The one grammar row that moves is `function_table` revision 2 to 3 (wire scope, plans use: `concat`, `replace`, `dateAdd`, `dateSub`, `dateDiff`); clients speak `.plans = false` by default and nothing in gaia opts in, so no handshake is refused. It carries `e163cb72a9` (every-Space typeahead bounded to half the worker pool, the excess refused `ResourceExhausted`; gaia has `GEODB_SEARCH_SERVE` off, so a refusal is a search-shadow `failed`, never a user error), `41ffd61959` (the streaming TopK heap bails to the gather on a second row wholly equal to its resume point: `43bb1c9f2a` in `9f00466957` returned wrong rows on such a resumed page, shadow-only while reads are not cut over), `d69965d241` (grouped relations form), `5b08704886` (`read_blob` counted by scope and pieces), `8b34fea4d8` (BlobHoldMemo counters), `eb73376371` (S3 cold tiering, default off: every new field null) the `d945c0ccca`..`b7edeabba0` feature batch, and `727c925f8e` (CI only: swap for the e2e compile peak) (its background `VectorClusterJob` has nothing to act on: the live store has no vector rows). It is an image swap of the serve StatefulSet and every client, `api` included; roll back by swapping every line back to `9f00466957` (same rev-9 store). `serve.cfg` names `listen_before_open = true` (#1587, merged 11-13). |
| newest `geodb-feeder` tag in the registry | `bdada8fb`. **No feeder image containing #1566, #1567, #1570, #1576, #1577, #1578, #1580 or #1581 has been built**, so none of them is live. |

Merged since #1574 was written: #1565, #1566, #1567, #1570, #1571, #1572, #1573, #1575, #1576, #1577, #1578, #1579, #1580, #1581 (all
11-13 04:00 to 04:10Z, read with `gh pr view`; #1569 is superseded by #1571), then #1586, #1587, #1588, #1589 and #1590 (11-13 ~19:15Z). Merging deployed nothing: `geodb-feeder` is built and
deployed by hand, and the alert rules are applied by hand.

**What each merged fix does** (one line each; every feeder fix needs a new feeder build to take effect):

| PR | effect once its image is live | where it shows |
| -- | -- | -- |
| #1566 | `connect: Refused` (serve down or rolling) is retried with backoff and never dead-lettered. | log `apply failed, retrying` |
| #1575 | a table test pinning which `geodb-client` error names are retried; no behaviour change by itself. | none |
| #1576 | an edit with a dead-lettered intent holds the `geodb-feeder-applied` row one block below it; holds persist in `/data/feeder/applied-holds.json` and are never released automatically (§7, "Applied-block holds"). | log `applied block held below a dead-lettered edit` |
| #1580 | the overlay (known entities, statements, relations) of an edit with any dead-lettered intent is not committed, so a later translation of it sees the true store. It does not repair 742e60d9, whose overlay was already committed. | log `overlay not committed: edit has dead-lettered intents` |
| #1581 | a node still opening its store (client text `refused: ResourceExhausted ResourceExhausted` while founding) is retried, not read as the Space cap and refused for good. | see "the opening classification" below |
| #1567 | the relation-seed not-open pass (step 3). | Job log `relation-seed done` |
| #1570, #1577, #1578 | the replay tooling (section 2b-quater-replay): keyed replay, the ISS-679-318 hazard check, and verbatim dead-letter replay. They add Jobs and code to the feeder image; none runs by itself. | Job logs |
| #1579 | the feeder and the serve have separate `deploy-v2` dispatches (below). | the workflow |
| #1571 | the manifests pin `geodb:8cba4da996` (serve, and the feeder's `geodb-setup`). | `geodb.yaml`, `geodb-feeder.yaml` |
| #1572, #1573 | claim alerts in `geodb-serve-alerts.yaml`; dead-letter alert by kind in `geodb-feeder-alerts.yaml`. | `PrometheusRule`, applied by hand |
| #1586, #1587 | the manifests pin `geodb:57e34f06df` (the opening work), and `serve.cfg` turns `listen_before_open` on. The image exists in the registry. | `geodb.yaml`, `geodb-feeder.yaml` |
| #1588 | `replay-deadletters` resumes after a kill and treats a resent committed chunk as done. | Job logs |
| #1589 | serve's preStop removes `ctl/serving` and waits 5 s before SIGTERM, so the way down is honest. Takes effect with the serve roll. | `geodb.yaml` |
| #1590 | RUNBOOK section 13 refreshed (docs only). | this file |

**What the 8cba4da996 image carried over 8050918d2f** (`git log 8050918d2f..8cba4da996` in geo-db, read only): claim-region counters on
serve's `/metrics` (`geodb_claims_in_use`, `geodb_claims_in_use_max`, `geodb_claims_refused_total`, each by `claim_class`); a card's
positions looked up by statement id, so a cell over 512 statements pages (positionsOf over 512); the reactor parked-list fix
(ISS-678-305: a record that ends while parked leaves the list, so reuse cannot cut the chain); an `inline_reads` key in `serve.cfg`
(ISS-551-682, **off when the file does not name it**; the live `geodb-serve-config` does not); a token-dictionary builder that no read
path uses. A `listen_before_open` switch was **not** in that range; it is in 57e34f06df (next paragraph).

**What the 57e34f06df image carries over 8cba4da996** (`git log 8cba4da996..57e34f06df`, 52 commits, read only): the opening phase
(`listen_before_open`, 4b34261b7b: serve binds its listeners before the store opens and answers a typed retryable refusal until it has;
the key is off unless `serve.cfg` names it, and this pin does not name it); the client's refusals now name where they were met,
`refused: <category> <code> [opening|claim <class>]` (bf2e8c177e, 1cda80199a), so a node still opening prints
`refused: ResourceExhausted ResourceExhausted opening` and a `derived put` past its class cap prints `... claim derived`; the client's
error list is unchanged (the golden list in geodb-feeder's geodbClientErrors.ts is re-derived and its commit moved); a `check-replay`
verb (read-only, needs no key) over the ISS-679-318 replay-hazard pairs; acceptor fixes (a connection accepted after the opening's stop
gets the refusal, the hand-over retries a failed wake, the refusing thread survives a transient accept error); server-init fixes (a failed
listener start closes every listener once; a start sweep under refused allocations, binds and threads); reactor SEGV fixes.

**The opening classification (#1581) becomes reachable with the 57e34f06df pin**: bf2e8c177e, which makes a node still opening print
`refused: ResourceExhausted ResourceExhausted opening` instead of `connect: Refused`, is an ancestor of 57e34f06df. On 8cba4da996 and
67b6974a5e it was not, so #1581's `NodeOpeningError` path never ran. The live feeder bdada8fb predates #1581 and reads that line as the
Space cap: build and roll the feeder before the serve roll (gaia #1587 issuecomment-6846180291).

**How to tell from a feeder log that #1566 is live** (after the feeder image is built from a `main` containing it, `git merge-base
--is-ancestor fa948427 <build sha>`): the deployed tag is a build of that sha, and a serve restart produces warn lines
`apply failed, retrying` with `"kind":"transient"` and an error ending `connect: Refused`, a rising
`geodb_feeder_chunks_total{result="retry"}`, and no new line in `errors.jsonl` and no rise in `geodb_feeder_dead_letters_total`. The
absence of dead letters alone proves nothing (nothing may have restarted); the build sha and the `retry` lines do.

**No read cutover.** Nothing in this window flips any `*_SERVE` flag, `GEODB_SCORES_SERVE`, `DELIVERY_WORKER_CLAIM_SOURCE=geodb`, any
serve-mode, `GRAPHQL_GATEWAY_FIELDS=on`, `PROPOSAL_EXECUTED_AT_FROM_GEODB`, `NOTIFICATION_INDEXER_GEODB_VOTE_UPDATES` or `inline_reads`
(do not add it to `serve.cfg`). Every step below changes an image tag or applies an alert rule, nothing else. If a check shows one of
those values different from what it showed before the step, stop.

**Deploy order: feeder first, serve second.** The 11-12 failure was a serve restart while the feeder had no retry. Serve must not restart
until a feeder with #1566 is Ready. Which images carry what:

- The feeder image (`geodb-feeder:<TAG>`, one build from `main`) carries #1566, #1567, #1570, #1575 to #1578, #1580 and #1581.
- The serve image (`geodb:8cba4da996`) carries no gaia fix. It carries the claim counters, the parked-list fix and positions paging above.
- The feeder pod runs both: its `geodb-client` comes from the `geodb-setup` init image (`geodb:67b6974a5e` live, `geodb:8cba4da996` on
  `main`). Both print `connect: Refused`, so #1566 covers either.

**Two ways to roll the feeder; they differ in what else moves** (checked 05:10Z with `kubectl diff` of the manifests at the live tag, which
printed only the lines below):

| route | moves | does not move |
| -- | -- | -- |
| `deploy-v2.yml` `service=geodb-feeder` (#1579: applies `geodb-feeder.yaml`, `geodb-card-replay.yaml`, `geodb-snapshot.yaml`; never serve) | feeder container to the new tag; init container `geodb-setup` 67b6974a5e to 8cba4da996; `geodb-card-replay` edc7e8a4 to the new tag | serve, its ConfigMap, the api. `geodb.yaml` renders identically whatever the feeder tag. No env or ConfigMap line differed from the live objects. |
| `kubectl set image` on the feeder container (below) | the feeder container only | the init container stays 67b6974a5e; card-replay stays edc7e8a4 |

Either is safe for serve. Prefer `deploy-v2`: it leaves the Deployment matching git (the init pin and card-replay included), and the
8cba4da996 client is the same code as the live one (no `src/client` change in the range). The `set image` route leaves the pod's init
image behind the manifest until the next `deploy-v2` feeder dispatch, which then moves it. Re-run the `kubectl diff` of the three feeder
manifests before dispatching: any line beyond those three images means the live objects drifted, and that is read before the dispatch.
`service=geodb-serve` applies `geodb.yaml` (the tag input is ignored, pass `pinned`); at 05:10Z its diff was the serve image alone, but the
step 2 route is still `set image`, because it moves one container and nothing else.

**The feeder is scaled or paused only as §2b-quater-replay says.** Steps 1 and 2 never scale it: a roll restarts its one pod and nothing
more. Step 3's dry runs keep it running.

**Replay tooling, as of 05:10Z (`gh pr view`, live Jobs):** #1570, #1577 and #1578 are all **merged** (11-13 04:00 to 04:09Z), so
`geodb-replay-keyed`, the hazard check and `geodb-replay-deadletters` exist on `main` and in section 2b-quater-replay. **None is deployed:**
no feeder image that contains them is built, and no replay Job exists in the cluster. **The replay of the 192 dead letters is held for
Patrick: it does not start in this window, and no one runs a dry run or an apply of it until he says so.** The window ends with the
feeder image on the new tag; the replay is a separate decision after that.

Baseline, before step 1 (note the values):

```bash
$K get deploy geodb-feeder -o jsonpath='{.spec.template.spec.containers[0].image}{" "}{.spec.template.spec.initContainers[0].image}{"\n"}'  # geodb-feeder:bdada8fb geodb:67b6974a5e
$K get sts geodb -o jsonpath='{.spec.template.spec.containers[0].image}{"\n"}'               # geodb:8050918d2f
$K get pod -l app=geodb -o wide; $K get pod -l app=geodb-feeder -o wide                       # both Ready
# the dead-letter counter, through the apiserver proxy to the feeder's metrics port
$K get --raw "/api/v1/namespaces/gaia/services/geodb-feeder:9090/proxy/metrics" | grep -E '^geodb_feeder_dead_letters_total'
$K exec deploy/geodb-feeder -- cat /data/feeder/errors.jsonl | wc -l                          # cat only; the 192 of 11-12 are already in it
# the flags that must not move: print the plain-value env of the feeder and serve's config, compare after each step
$K get deploy geodb-feeder -o jsonpath='{range .spec.template.spec.containers[0].env[*]}{.name}={.value}{"\n"}{end}' | sort > /tmp/feeder-env.before
$K get cm geodb-serve-config -o jsonpath='{.data.serve\.cfg}'                                  # no inline_reads line
```

#### Step 1. The feeder: one build from `main`

1. Seed the applied-block hold for edit 742e60d9 before the new image starts (#1576; §7, "Applied-block holds"): its dead letters predate
   holds, so without `{"0": 120864}` in `/data/feeder/applied-holds.json` the `geodb-feeder-applied` row stays past block 120865. This is
   the one write in the window; it touches a file on the feeder's volume and nothing else. Skip it only if Patrick says to.
2. Build and roll. Manual dispatches, in order, from `main`:

```bash
gh workflow run build-v2-images.yml --ref main -f service=geodb-feeder        # prints the 8-char TAG
gh run list --workflow=build-v2-images.yml --limit 1                          # wait for success
TAG=<the 8-char sha of that run>
git merge-base --is-ancestor fa948427 "$TAG" && echo "contains #1566"         # fa948427 = #1566 on main; same for 06f41bc6 (#1580), f587dc32 (#1576), 37a51f02 (#1578)
doctl registry repository list-tags geodb-feeder | awk -v t="$TAG" '$1==t'   # the tag exists
# route A (preferred), see the table above:
gh workflow run deploy-v2.yml --ref main -f service=geodb-feeder -f tag=$TAG -f cluster=geo-testnet-k8s
# route B, the feeder container only:
$K set image deploy/geodb-feeder feeder=registry.digitalocean.com/geo/geodb-feeder:$TAG
$K rollout status deploy/geodb-feeder --timeout=300s
```

3. Proof it is live (read only):

```bash
$K get deploy geodb-feeder -o jsonpath='{.spec.template.spec.containers[0].image}{" "}{.spec.template.spec.initContainers[0].image}{"\n"}'  # geodb-feeder:$TAG; init 8cba4da996 (route A) or 67b6974a5e (route B)
$K get pod -l app=geodb-feeder -o jsonpath='{.items[*].status.containerStatuses[0].imageID}{"\n"}'  # sha256 digest of that tag; note it
$K get pod -l app=geodb-feeder                                                                  # 1/1 Running, restarts 0
$K logs deploy/geodb-feeder --tail=30                                                           # "applied" lines, no "dead letter"
# dead-letter delta 0 after 10 minutes: the counter equals the baseline, errors.jsonl has the baseline line count
$K get --raw "/api/v1/namespaces/gaia/services/geodb-feeder:9090/proxy/metrics" | grep -E '^geodb_feeder_dead_letters_total|consumer_lag'
# env unchanged: rebuild /tmp/feeder-env.after the same way and diff it against .before (empty diff)
$K get deploy geodb-feeder -o jsonpath='{range .spec.template.spec.containers[0].env[*]}{.name}={.value}{"\n"}{end}' | sort > /tmp/feeder-env.after
diff /tmp/feeder-env.before /tmp/feeder-env.after
```

   The counter is per process: a restart zeroes it, so the baseline is the value in the new pod 10 minutes after its first
   `applied`, and the delta is measured from there. `errors.jsonl` is on the volume and survives, so its line count is the
   cross-restart check. The retry (#1566) shows only when serve restarts: see "How to tell from a feeder log" above, and check it
   again after step 2.

4. Rollback: `$K set image deploy/geodb-feeder feeder=registry.digitalocean.com/geo/geodb-feeder:bdada8fb` and `rollout status`
   (after route A, the init container stays on 8cba4da996, which is fine for either feeder image, and `geodb-card-replay` stays on
   the new tag until its next apply). Rolling back means a serve restart dead-letters again (the 11-12 failure), so do not roll back and
   then do step 2 without a replacement. The hold file is ignored by the older image and stays on the volume.

5. Do not go to step 2 until the feeder is Ready on the new tag with lag 0 on every consumer.

#### Step 2. The geodb pin: serve to `geodb:57e34f06df` (the opening pin)

#1586 (the opening pin, 57e34f06df) and #1587 (`listen_before_open = true`) are merged. #1569's 2103bd8335 and #1571's 8cba4da996 are
merged but are not what this window rolls to.

1. The image for 57e34f06df exists (built 11-13 05:39Z); check, do not rebuild:

```bash
doctl registry repository list-tags geodb | awk '$1=="57e34f06df"'                 # present
# if absent (held for Patrick): gh workflow run build-geodb-image.yml --ref main -f geodb_ref=57e34f06df   (~1 h of compile)
```

2. The roll, serve alone, once the feeder from step 1 is Ready. Serve restarts once; its pod is the only thing the command touches:

```bash
# Historical (11-13). Do NOT reuse for 862d06166d or any tag whose persistent_revision differs from the live store:
# serve does not migrate on open and refuses the old store. That roll is §8d.
$K set image sts/geodb serve=registry.digitalocean.com/geo/geodb:99fdac58cf
$K rollout status sts/geodb --timeout=900s
```

   While serve is down the feeder retries (step 1) instead of dead-lettering; expect `GeoDbFeederStalled` or lag to rise during the
   restart and fall after. Do not scale the feeder for this. This is the moment #1566 is proved: `$K logs deploy/geodb-feeder --since=15m |
   grep 'apply failed, retrying'` shows `"kind":"transient"` with `connect: Refused` and the dead-letter counter and `errors.jsonl`
   do not grow. No `refused: ... opening` text is expected: the 8cba4da996 client does not print it (see above).
   `deploy-v2` with `service=geodb-serve` is the same roll through the workflow (its diff against live was the serve image alone at 05:10Z);
   `set image` is kept here because it can only move one container.

3. Proof it is live (read only):

```bash
$K get sts geodb -o jsonpath='{.spec.template.spec.containers[0].image}{"\n"}'               # geodb:57e34f06df
$K get pod geodb-0 -o jsonpath='{.status.containerStatuses[0].imageID}{" "}{.status.containerStatuses[0].restartCount}{"\n"}'  # digest; note it
$K get pod geodb-0                                                                           # 1/1 Running
$K get cm geodb-serve-config -o jsonpath='{.data.serve\.cfg}'                                 # byte-identical to the baseline: still no inline_reads
# claim counters now on serve's /metrics (they did not exist on 8050918d2f):
$K get --raw "/api/v1/namespaces/gaia/services/geodb:9091/proxy/metrics" | grep -E '^geodb_claims_(in_use|in_use_max|refused_total)'
#   expect the three names, geodb_claims_in_use 0 at idle, geodb_claims_refused_total 0
# the dead-letter delta across the roll is 0, and the feeder lag returns to 0 on every consumer:
$K get --raw "/api/v1/namespaces/gaia/services/geodb-feeder:9090/proxy/metrics" | grep -E '^geodb_feeder_dead_letters_total|consumer_lag'
$K exec deploy/geodb-feeder -- cat /data/feeder/errors.jsonl | wc -l                          # unchanged
# a card read through the api still answers (as in section 1): the api binding is untouched
```

   Do not `rollout restart` the api for this: the api's init container reads `node-id` from `geodb-space-map`, which a serve restart
   does not change.

4. Rollback: `$K set image sts/geodb serve=registry.digitalocean.com/geo/geodb:8050918d2f`, then `rollout status`. The store format
   did not change in the range, so the older binary reopens it. Also revert the pin PR in git so the manifests match what runs.

5. Jobs and CronJobs that the pin PR repoints (backfill, held-repair, relation-seed, replay-edit, times-backfill, the ranking and scoring
   CronJobs, and the Deployments that carry the pinned tag) take the new tag the next time each is applied from its own workflow.
   That is not part of this window and flips nothing.

#### Step 3. #1567: the not-open pass, and its first run

1. #1567 is merged and is in the step 1 build; no second build. The Job uses the feeder image, so use the `TAG` rolled in step 1.
   The dead-letter replay of §2b-quater-replay runs on the same image, but it is **held for Patrick** and is not part of this step.
2. The first run is a full relation-seed pass with the finished cursor moved aside, because the 11-12 run left no not-open list.
   Follow §2b-quater ("Record of the testnet run" and the move-aside steps): the pass writes
   `/data/feeder/relation-seed/not-open-<space>.txt`; dry run first with the feeder running, and stop the feeder only if `toSeed > 0`,
   as that section says. Then the cheap repeat is `RELATION_SEED_NOT_OPEN_ONLY` -> `"1"` in the Job manifest.
3. Proof it ran (read only): the Job log's `relation-seed done` line with `alreadyRecorded` about 796,288, `notOpen` at most 322, and
   the `not-open-<space>.txt` files present (`$K exec` into a pod on the feeder's node, `ls` only); the dead-letter counter delta is 0
   and `errors.jsonl` line count is unchanged; the flags in `/tmp/feeder-env` are unchanged.
4. Rollback: the pass writes only records for relations that already exist (a rerun is a no-op). Delete the Job, put the cursor back
   (`mv relation-seed.done-... relation-seed`) if it was moved, and set the feeder image back as in step 1.

#### Alerts, in the same window

Apply after step 2, because the claim series only exist once serve runs 57e34f06df. Dry-run each on the server first; the rules are
PrometheusRules and change no workload.

```bash
$K apply --dry-run=server -f monitoring/k8s/v2/geodb-feeder-alerts.yaml -f monitoring/k8s/v2/geodb-serve-alerts.yaml
$K apply -f monitoring/k8s/v2/geodb-feeder-alerts.yaml     # #1565 and #1573 (both merged)
$K apply -f monitoring/k8s/v2/geodb-serve-alerts.yaml      # the claim alerts of #1572 (merged)
$K get prometheusrule -o name | grep -i geodb              # the rules are present
```

The claim alerts are `GeoDbClaimsNearPeak`, `GeoDbClaimsRefused` and `GeoDbClaimParkedSustained`. Check they are quiet 30 minutes after
step 2 (`ALERTS{alertname=~"GeoDbClaim.*"}` through the Prometheus proxy, as in section 12). `apply -f` of these two files is the only
hand `apply` in the window (a `deploy-v2` feeder dispatch applies its own three manifests, see above). Rollback: `$K delete -f` the file, or apply the previous version of it from git.

## 2. Turn on shadow mode

Shadow answers every card from Postgres and compares with geo-db in the background; users see no change.

```bash
$K set env deployment/api GEODB_ENTITY_CARDS=shadow
$K rollout status deployment/api
```

`kubectl set env` is undone by the next `deploy-v2` of api (the manifest says `off`). To make it stick,
change `GEODB_ENTITY_CARDS` in `api/k8s/v2/api.yaml` in a follow-up PR once you are happy.

Watch (in Grafana or `/health/metrics` on an api pod):

```
sum by (result) (rate(gaia_api_geodb_card_shadow_total[10m]))
histogram_quantile(0.99, sum by (le) (rate(gaia_api_geodb_read_seconds_bucket[10m])))
```

Results: `match`, `only_postgres`, `only_geodb`, `both`, `failed`. `failed` means geo-db could not be asked
(binding, key, space map, or serve down).

### 2a. Replay traffic

Testnet has too few people opening cards for a week of shadow to mean much. Deployment `geodb-card-replay`
(`geodb/k8s/v2/geodb-card-replay.yaml`, same image as the feeder) calls the card route in cluster, through
Service `api` (`http://api:3000/geodb/entities/<id>/card?spaceId=<space>`), at `REPLAY_RATE` requests per
second: 0.5 by default, and the driver refuses more than 1 or any host other than Service `api`. It never
uses the public endpoint.

Pairs are drawn from gaia Postgres (read only) and refreshed every 15 minutes, only for Spaces in the
published space map: 50% from each Space's top `local_scores` entities (Zipf by rank, the proxy for what
people open), 30% recently edited entities, 20% a uniform sample. A Space mapped out since the last refresh
is skipped and counted (`result="skipped_unmapped"`), never requested.

It ships with the feeder (`deploy-v2 -f service=geodb-feeder` applies it with `geodb-feeder.yaml` and `geodb-snapshot.yaml`). If the feeder was deployed
before this file existed, deploy it again with the same tag, or apply only the replay:

```bash
sed "s|geodb-feeder:latest|geodb-feeder:<TAG>|" geodb/k8s/v2/geodb-card-replay.yaml | $K apply -f -
$K rollout status deployment/geodb-card-replay
$K logs deploy/geodb-card-replay --tail=5     # "replay pools refreshed" with top/recent/random counts
```

Its own series (scraped through the shared ServiceMonitor, app `geodb-card-replay`):

```
sum by (result) (rate(geodb_card_replay_requests_total[10m]))   # ok, http_error, error, skipped_unmapped
geodb_card_replay_pairs                                           # pool sizes, by pool
time() - geodb_card_replay_last_refresh_seconds                   # pool age; > 1800 means refreshes are failing
```

Stop it with `$K scale deployment/geodb-card-replay --replicas=0`; change the rate with
`$K set env deployment/geodb-card-replay REPLAY_RATE=0.2`.

### 2b. Backfill (once, before the week starts)

The feeder only knows what passed through the topic since its group started, so most cards begin
`only_postgres` (2026-11-03: 55 of 61 sampled pairs, 90%). Job `geodb-backfill`
(`geodb/k8s/v2/geodb-backfill-job.yaml`, same image, `node dist/backfill-main.js`) loads the current state of
every entity geo-db does not know yet, from gaia Postgres (read only), through the feeder's own translator
and apply path, onto the feeder's own volume and journals.

Why it is safe to run against a live replica (full argument in `geodb-feeder/src/backfill.ts`):

- **Ordering.** It runs only while the feeder is scaled to 0, and checks before it starts that the
  feeder's consumer group has no members, that no feeder message is half applied, and that the kg-indexer
  (which writes Postgres) has committed past every offset the feeder has applied, on every partition. So
  Postgres already holds everything geo-db does, and nothing newer arrives in geo-db while it runs. It
  never overwrites a cell geo-db holds: an entity the journal does not know gets all its values and
  relations; one it knows is read back from geo-db first, and only properties with no row and relations
  whose statement id is absent are written. Everything written is recorded in the same journal. When the
  feeder resumes, it replays every edit since its stored offset in topic order on top, so the newest value
  wins (a `set` replaces the backfilled cell; an `unset` or delete applies, because the journal now knows the
  entity or statement). It re-checks the group every minute and stops if the feeder comes back.
- **Idempotence.** A cursor on the volume (`/data/feeder/backfill/`) records the finished batches. A rerun
  after a crash resumes from the last finished batch; the batch that was in flight is marked, and its
  entities are all read back from geo-db first, so nothing they already got is written twice.
- **A loaded Space can be stale.** `loaded` (absent `loaded: false` in `geodb-space-map`) means the cursor passed the end of
  the entity list the backfill froze when it first reached the Space (`entities-<space>.txt`); it says nothing about
  what Postgres holds now. Rows that reach Postgres outside the edit topic (an operator replay or repair) are never
  seen by the feeder and never by a rerun. `BACKFILL_RELIST=1` (with `BACKFILL_SPACES=<ids>`) reads the list again,
  appends the entities Postgres gained, and the Space shows `loaded: false` until they are written. Audit: compare
  `entitiesConnection(spaceId:){totalCount}` on the public GraphQL with the Space's lines in
  `/data/feeder/known-entities.log`; Postgres entities whose only rows are `DERIVED_PROPERTIES` are expected misses.
- **Spaces.** A gaia Space with no geo-db Space is founded exactly as the feeder founds it
  (`geodb-client found`, same sealer), up to `BACKFILL_SPACE_CAP` (192, under serve's `spaces = 256`), and
  the space map (`geodb-space-map`) is republished before the Job exits.
- **Load.** 100 entities per batch, chunks of 200 intents, 100 ms pause after each apply; one connection
  to Postgres, one batch query at a time, each in a `READ ONLY` transaction with a statement timeout.

Size (testnet, 2026-11-03): mapped Spaces hold ~1.18M entities, ~2.9M values and ~4.8M relations, about 7.6M
intents; at the paced rate that is roughly 1.5 to 2 hours. `all` (1,574 Spaces, ~11.5M rows) is larger and
founds Spaces up to the cap.

**Serve memory is the risk.** geodb-0 already sits at its 4Gi limit (`kubectl top`, 2026-11-03) with a
fraction of this data. Stage the run and watch it; if serve logs `exhausted` or restarts, stop and raise
serve's memory or profile before going on.

```bash
TAG=<the feeder tag deployed now>
# 0. silence GeoDbFeederDown and GeoDbFeederLagHigh for ~3h: the feeder is down on purpose, and catches up after.
# 1. stop the feeder and wait for its group to be empty (it leaves on SIGTERM).
$K scale deployment/geodb-feeder --replicas=0
$K wait --for=delete pod -l app=geodb-feeder --timeout=120s
# 2. stage 1: just the Space the exit check samples, to see it work end to end.
sed -e "s|geodb-feeder:latest|geodb-feeder:$TAG|" -e "s|__SPACES__|41e851610e13a19441c4d980f2f2ce6b|" \
  geodb/k8s/v2/geodb-backfill-job.yaml | $K apply -f -
$K logs -f job/geodb-backfill          # "ordering precondition" ok:true, then "backfill batch", "backfill done"
$K top pod geodb-0 --containers        # serve memory, while it runs
$K delete job geodb-backfill
# 3. stage 2: the mapped Spaces, capped first (BACKFILL_MAX_ENTITIES), then without the cap. Same command with
#    __SPACES__ -> mapped, and (first) -e 's|value: "0"|value: "50000"|' for the cap. Delete the Job between runs.
# 4. optional: __SPACES__ -> all, which also founds Spaces geo-db does not have yet (largest first).
# 5. start the feeder again; it replays every edit since its stored offset, then the lag falls to ~0.
$K scale deployment/geodb-feeder --replicas=1
$K rollout status deployment/geodb-feeder
```

If the Job fails, read why (`$K logs job/geodb-backfill`), delete it, and apply it again: it resumes. If you
must give up, just scale the feeder back to 1; whatever was written is in the journal and correct.

Check it worked:

```bash
# the exit check's sample card: shadow result for it should be match (no "geodb card diff" line for it)
$K get --raw "/api/v1/namespaces/gaia/services/api:3000/proxy/geodb/entities/073ff16be7fe4591a984c325d629d92d/card?spaceId=41e851610e13a19441c4d980f2f2ce6b"
$K logs deploy/api --since=2m | grep 073ff16be7fe4591a984c325d629d92d
# the only_postgres share over the replay's sample, before vs after (compare a window before step 0 with one after step 5)
sum(increase(gaia_api_geodb_card_shadow_total{result="only_postgres"}[1h])) / sum(increase(gaia_api_geodb_card_shadow_total[1h]))
```

`only_postgres` does not go to 0: properties gaia derives itself and no edit carries
(`BACKFILL_EXCLUDE_PROPERTIES`, default the list in `geodb-feeder/src/pgAdapter.ts`) are left out on
purpose, so the replica holds only what the stream would give it.

### 2b-ter. Held-repair (values the old backfill skipped)

Before gaia#1244, the backfill's `held.props` marked a property held when geo-db had any card row on it, and a
relation's type is a card row's property too. A value sharing its property with a relation type of the same entity in
the same Space (a text `""` plus relations typed by that property) was skipped for good: about 1,562 Postgres value
rows (257 empty texts, 96 properties) never reached geo-db. A Space backfill rerun is the wrong repair (its cursor skips
finished batches, and it needs the feeder at 0 for hours). Job `geodb-held-repair`
(`geodb/k8s/v2/geodb-held-repair-job.yaml`, same image, `node dist/backfill-main.js` with `BACKFILL_MODE=held-repair`)
visits only the (Space, entity) pairs with that shape, reads geo-db for each, and writes only the values geo-db lacks,
through the feeder's translate + apply path and journals (`geodb-feeder/src/heldRepair.ts`). It never overwrites a row,
writes no relation, creates no entity (one geo-db lacks is left to the Space backfill) and founds no Space. Its cursor is
`/data/feeder/held-repair/`, apart from the Space backfill's. Logs carry counts only, never ids or text.

- `DRY_RUN=1`: reads Postgres and geo-db, logs counts, writes nothing (no geo-db, journal, cursor or space-map write) and
  skips the Kafka check, so it needs no stopped feeder, but it still mounts the feeder's ReadWriteOnce state volume
  (`geodb-feeder-state`), so see "Where the Job runs" below. Final line `held-repair done`: `candidatePairs`, `entitiesToRepair`,
  `valuesToWrite` (the number a real run writes), `valuesAlreadyHeld`, `entitiesAbsent`, `spacesUnmapped`.
- `DRY_RUN=0`: the same, and writes. Needs the feeder at 0 and the ordering precondition (as §2b). Knobs:
  `BACKFILL_BATCH` (100), `BACKFILL_PAUSE_MS` (100), `BACKFILL_MAX_ENTITIES` (0: all; the batch cap, for a staged run).
- Idempotent: a value written is a geo-db row, so a rerun (or one with the cursor deleted) finds the property held and
  writes nothing: `valuesToWrite` 0.

```bash
TAG=<the feeder tag deployed now, built from a main that contains this mode>
# dry run: the feeder may keep running, but the Job must land on the feeder's node (RWO volume; see "Where the Job runs").
# Expect valuesToWrite close to 1,562 less what geo-db already got.
sed -e "s|geodb-feeder:latest|geodb-feeder:$TAG|" -e "s|__DRY_RUN__|1|" \
  geodb/k8s/v2/geodb-held-repair-job.yaml | $K apply -f -
$K logs -f job/geodb-held-repair        # "held-repair plan", then "held-repair done"
$K delete job geodb-held-repair
# real run: silence GeoDbFeederDown/LagHigh, stop the feeder, wait for its group to empty (as §2b steps 0-1).
$K scale deployment/geodb-feeder --replicas=0
$K wait --for=delete pod -l app=geodb-feeder --timeout=120s
# optional staged first run: add -e '/BACKFILL_MAX_ENTITIES/{n;s|"0"|"200"|;}' to the sed.
sed -e "s|geodb-feeder:latest|geodb-feeder:$TAG|" -e "s|__DRY_RUN__|0|" \
  geodb/k8s/v2/geodb-held-repair-job.yaml | $K apply -f -
$K logs -f job/geodb-held-repair        # "ordering precondition" ok:true ... "held-repair done" valuesWritten, deadLettered 0
$K delete job geodb-held-repair
$K scale deployment/geodb-feeder --replicas=1
$K rollout status deployment/geodb-feeder
# verify: rerun with __DRY_RUN__ -> 1 (feeder may run): valuesToWrite 0.
```

**Where the Job runs (both `geodb-held-repair` and `geodb-relation-seed`).** Both Jobs mount the claim
`geodb-feeder-state`, a ReadWriteOnce volume, even with `DRY_RUN=1`. An RWO volume attaches to one node, so the Job pod can
only run on the node the feeder pod is on (seen 11-12: both on the same node). Consequences:

- The dry run needs no stopped feeder, but it does need room on the feeder's node. If that node has no free CPU or memory
  for the Job's requests (the main container asks 3Gi and 200m, limit 7Gi, heap 6144 MB like the feeder; the init container 16Mi and 10m), the pod stays
  `Pending`. Check with `$K get pod -l app=geodb-feeder -o wide` and `$K get pod -l app=<job name> -o wide` (same NODE
  column), and `$K describe pod -l app=<job name>` (Events: `didn't match`/`Insufficient`; a `Multi-Attach` or
  `volume node affinity conflict` event means it landed elsewhere). Compare the requests with the node's free capacity
  (`$K describe node <node>`, "Allocated resources").
- To place the Job yourself, add `nodeName: <the feeder's node>` to its `spec.template.spec` (it skips the scheduler, so a
  full node then fails the pod instead of leaving it pending). Any feeder restart while the Job runs must also stay on that
  node: pin the Deployment with a temporary `nodeSelector` on `kubernetes.io/hostname` and remove it when the Job is done.
- A real run needs more: the feeder at 0 (it appends to the journal the feeder holds in memory, and refuses to start while
  the consumer group has members), and then the volume is free, so the Job can land on any node that has room.
- Do not restart `geodb` (serve) while either Job runs. Its client pipe dies with
  `geodb-client pipe did not start (... connect: IoError)` and the Job fails. A failed Job resumes from its cursor when
  deleted and applied again.

### 2b-quinquies. Value-claims (unit, float kind and original text for values geo-db already holds)

The Space backfill never overwrites a cell geo-db holds, and `GEODB_VALUE_CLAIMS` covers only the edits the stream carries,
so the entities of every Space loaded before the flag have no `.unit`, `.kind` or `.original` claim and the card's value
cells read `none` for them (and the time and schedule values the claim-less backfill skipped are not in geo-db at all).
`BACKFILL_MODE=value-claims` (job `geodb-value-claims`, `geodb/k8s/v2/geodb-value-claims-job.yaml`,
`geodb-feeder/src/valueClaims.ts`) fills them. Default off: nothing runs it but this Job, applied by hand.

Why standalone `add` claims and not a re-`set` through the client's `.unit`/`.kind`/`.original` keys: a `set` rewrites the held
value from Postgres (an overwrite of what geo-db holds) and the client stages its claims with random statement ids, so a rerun
would mint duplicates. The claim content is still translate.ts's own (`valueZon(v, true)`), the same builder the live feeder
uses, and the three property ids are geo-db's `sys_ids.of(.unit | .value_kind | .value_original)`, the properties
tools/client.zig's `bodyClaimProperty` writes (pinned in `valueClaims.test.ts`, which also asserts the mode and a live `set`
carry the same claims). Values geo-db lacks (time, schedule) are written whole through translate.ts's `set` itself.

- For each entity of each Space in `BACKFILL_SPACES` (`mapped`, or a comma list; never `all`: it founds nothing) it reads
  Postgres and geo-db's card with its claims, and writes only (1) an `add` of each claim a held value implies and its
  statement lacks (a claim about the statement, under `sys.Unit` / `sys.ValueKind` / `sys.ValueOriginal`, with an id derived
  from the statement and the property), and (2) a value geo-db has no row for (time, schedule), with its claims. It never
  `set`s or `unset`s a held value, creates no entity, writes no relation, founds no Space. A property with more than one
  statement on the entity is skipped and counted (`cellsAmbiguous`).
- Idempotent and resumable: a claim written is held, so a rerun writes nothing (`claimsToWrite` 0); the cursor is per Space
  and per batch in `/data/feeder/value-claims/` (own entity lists, else the backfill's frozen ones), apart from the backfill's.
- `DRY_RUN=1` (required, no default): reads and counts, writes nothing of any kind, skips the Kafka check, needs no stopped
  feeder (it still mounts the RWO state volume, so it lands on the feeder's node). `DRY_RUN=0` needs the feeder at 0, the
  ordering precondition as §2b, and a geodb-client with geo-db's card value cells (24a777ece5 or later): bump the init image's
  `geodb:` pin to the rolled one first, or serve refuses the claim keys and the whole edit.
- **Order: after the pin roll and after the 69-Space backfill, and before `GEODB_VALUE_CLAIMS` goes on for the live feeder.**
  A replayed live `set` over a cell without its claims would otherwise be written without them.
- **Image tag (`:latest` + `imagePullPolicy: Always`):** `geodb/k8s/v2/geodb-value-claims-job.yaml` commits
  `geodb-feeder:latest` with `imagePullPolicy: Always` so the `sed` below always matches. Never apply the file without the
  `sed -e "s|geodb-feeder:latest|geodb-feeder:$TAG|"` substitution and a recorded `$TAG`: skipping it silently pulls whatever
  `main` last built rather than the intended image.
- Final line `value-claims done`: `entities`, `valuesHeld`, `claimsToWrite` (what a real run writes), `claimsAlreadyHeld`,
  `valuesMissing`, `cellsAmbiguous`, `entitiesAbsent`, `spacesUnmapped`, `claimsWritten`, `valuesWritten`, `deadLettered` (must be 0).
- Runtime: the 2026-12-03 testnet run over all mapped Spaces (2,112,606 entities) took **5,642 s (1 h 34 m)** for the dry run
  and **12,199 s (3 h 23 m)** for the real run — longer than the pre-run estimate (30–45 min dry, 1–1.5 h real, which assumed
  ~1.18M entities). `BACKFILL_MAX_ENTITIES` stages a first run.
- **Hold merges touching `geodb-feeder/` while the Job holds `geodb-feeder-state`.** The real run holds the ReadWriteOnce
  `geodb-feeder-state` PVC with `deployment/geodb-feeder` scaled to `0`. Any merge to `main` touching `geodb-feeder/`
  triggers `deploy-v2-on-merge.yml`, which re-applies `geodb/k8s/v2/geodb-feeder.yaml` (`replicas: 1`). Because the Job still
  holds the RWO claim, the new feeder pod stays stuck in `Init:0/1` until the Job finishes (seen on 2026-12-03 when #2137
  merged mid-run) and the rollout check stalls. Hold feeder-path merges until the Job finishes and is deleted, or add
  `geodb-feeder` to `AUTO_DEPLOY_V2_SKIP` for the duration of the run.

```bash
sed -e "s|geodb-feeder:latest|geodb-feeder:$TAG|" -e "s|geodb:73e7093303|geodb:$NEWPIN|" \
    -e "s|__DRY_RUN__|1|" -e "s|__SPACES__|mapped|" geodb/k8s/v2/geodb-value-claims-job.yaml | $K apply -f -
$K logs -f job/geodb-value-claims   # "value-claims plan", per-Space lines, "value-claims done"
$K delete job geodb-value-claims
# real run: hold geodb-feeder/ merges, feeder to 0 (as §2b steps 0-1), same sed with __DRY_RUN__ -> 0, optionally BACKFILL_MAX_ENTITIES for a staged first run.
```

#### Record of the testnet run (12-03)

- Dry run (`DRY_RUN=1`): `5,642 s` (1 h 34 m).
- Real run (`DRY_RUN=0`): `12,199 s` (3 h 23 m); final counters: `entities=2,112,606`, `claimsWritten=363,620`,
  `valuesWritten=403`, `deadLettered=0`.
- Mid-run RWO PVC roll trap: #2137 merged while the Job was running and touched `geodb-feeder/`, causing
  `deploy-v2-on-merge.yml` to re-apply `replicas: 1`; the replacement `geodb-feeder` pod remained `Init:0/1` waiting on the
  RWO `geodb-feeder-state` claim until the Job completed.

### 2b-quater. Relation-seed (records for relations that predate GEODB_RELATION_POSITIONS)

With `GEODB_RELATION_POSITIONS` on, the feeder moves a relation's position with `set_position`, which names the relation's
cell and its open statement id. It knows those only for relations it created itself (`known-relations.log`); a move of any
older relation is dropped and counted as `relation-move-cell-unknown`. Job `geodb-relation-seed`
(`geodb/k8s/v2/geodb-relation-seed-job.yaml`, `BACKFILL_MODE=relation-seed`, `geodb-feeder/src/relationSeed.ts`) writes
those records. For each mapped Space it lists the entities with an outgoing relation in Postgres, reads each entity's card
with claims from geo-db, and records a relation only when geo-db holds its statement open under the id the feeder derives
from the gaia relation id (the facet claims on it are read too, because a move writes them again on the copy). It never
replaces a record the feeder holds, and it writes nothing to geo-db: its only writes are `known-relations.log` (and
`known-statements.log` for a statement geo-db holds that the journal lacked). Cursor: `/data/feeder/relation-seed/`.

- `DRY_RUN=1` (required to be set, no default): reads, logs counts, writes no journal line and no cursor, needs no stopped
  feeder, but it mounts the same RWO volume, so see "Where the Job runs" above. Final line `relation-seed done`: `relations`, `toSeed` (what a real run records), `alreadyRecorded`, `notOpen`
  (geo-db does not hold the statement open: not applied yet, or absent), `withFacets`, `statementsMarked`, `facetsUnreadable`.
- `DRY_RUN=0`: writes. Needs the feeder at 0 (it appends to the journal the feeder keeps in memory; start the feeder after).
  Knobs: `BACKFILL_BATCH` (100 entities), `BACKFILL_PAUSE_MS` (100), `BACKFILL_MAX_ENTITIES` (0: all).
- Progress: the Job logs `relation-seed plan` once (`spaces` is the plan size), then `relation-seed progress` when each Space
  finishes and at most every 30 s inside a long one. Fields: `spacesDone`/`spacesTotal` (an unmapped or finished Space counts
  as done), `entities`, `relations`, `toSeed`, `seeded`, `notOpen`, `elapsedSeconds`, `entitiesPerSecond`. Estimate the
  finish from `entitiesPerSecond` and the entities left (about 2.2M entities across about 1,601 Spaces on testnet); Spaces
  differ greatly in size, so `spacesDone` alone is a poor clock. Jobs from an image before this logging stay silent until
  `relation-seed done`.
- Memory: every record is a line the feeder holds in a map for good. Count `toSeed` first and check the
  feeder's memory limit against it before the real run (not measured here).
- Idempotent: a rerun reports the seeded relations as `alreadyRecorded`.
- It does not repair a position move the feeder already dropped: geo-db keeps the old position, and the card read does not
  return positions, so this pass cannot tell which relations differ.

```bash
TAG=<the feeder tag deployed now, built from a main that contains this mode>
sed -e "s|geodb-feeder:latest|geodb-feeder:$TAG|" -e "s|__DRY_RUN__|1|" \
  geodb/k8s/v2/geodb-relation-seed-job.yaml | $K apply -f -
$K logs -f job/geodb-relation-seed      # "relation-seed plan", then "relation-seed done"
$K delete job geodb-relation-seed
$K logs job/geodb-relation-seed | grep '"relation-seed progress"' | tail -1   # spacesDone/spacesTotal, entitiesPerSecond
# dry run: the Job shares the feeder's RWO volume, so it runs on the feeder's node ($K get pod -o wide; see "Where the Job runs").
# real run: stop the feeder first (as 2b-ter), apply with __DRY_RUN__ -> 0, delete the Job, scale the feeder back to 1.
```

If the Job fails, read why, delete it and apply it again: it resumes. Giving up is just scaling the feeder back to 1.

#### Record of the testnet run (11-12): the not-open relations

Job `geodb-relation-seed`, real run (`dryRun:false`), image of the feeder at the time, finished 2026-11-12 22:05:12Z in 269 s
(Job age and logs read 11-13 00:15Z; counts only):

```
relation-seed done  spaces=387 spacesUnmapped=0 entities=184648 relations=796610
  alreadyRecorded=0  notOpen=322  toSeed=796288  seeded=796288  withFacets=0  statementsMarked=0  facetsUnreadable=0
  stoppedAtLimit=false  seconds=269
```

`796,288 + 322 = 796,610`: every relation read was either seeded or not open, none was already recorded (the first run).
The last progress line says `spacesDone` 1602 of `spacesTotal` 1602; `spaces` in the done line counts only the Spaces that
had entities to visit.

- **What a not-open relation is** (`relationSeed.ts`, the `notOpen++` branch). Postgres lists the relation for an entity, but
  the entity's card read from geo-db has no open statement under the id the feeder derives from the gaia relation id
  (`cid("statement", relation id)`). The record is skipped. Two causes fit that read and the seed cannot tell them apart:
  geo-db has not applied that relation's `createRelation` yet, or the statement is absent or closed in geo-db (a relation
  deleted or replaced there, or one the feeder never wrote). A relation whose record the feeder already holds is counted as
  `alreadyRecorded` first, so it is never counted as not open.
- **Does the feeder's normal path give it a position later? No, not by itself.** The feeder records a relation's cell only in
  `createRelation` (`translate.ts`, `markRelation` under `GEODB_RELATION_POSITIONS`) and, for an older one, from this seed.
  A later position move (`updateRelation` with a `position`) of a relation with no record is dropped and counted as
  `relation-position-update-dropped` plus `relation-move-cell-unknown`; geo-db keeps the old position. The two exceptions are a relation the
  feeder creates after this point (recorded at creation) and a relation the seed records on a later run, once geo-db holds its
  statement open. A relation that geo-db never holds open stays without a record. The 322 are 0.04% of the relations read.
- **Is a re-run safe and idempotent? Safe, yes; it does nothing as things stand.** It never replaces a record the feeder holds
  and writes nothing to geo-db (only `known-relations.log` and, for an unjournaled statement, `known-statements.log`), so a
  rerun cannot move or duplicate a record. But the cursor `/data/feeder/relation-seed/cursor.json` now marks every Space done and
  `entities-<space>.txt` holds each Space's entity list, so a plain re-apply (real or dry) starts at the end of every Space
  and reports zeros: it does not re-read the 322. Reading them again needs the cursor directory moved aside first.
  `SeedState` reads an existing cursor even in a dry run, so the dry run needs it moved too. Move it, do not delete it.
- **Cost of a re-run that does re-read.** A full pass over about 184,648 entities and 796,610 relations: 269 s at about
  687 entities per second on 11-12, read-only against Postgres and geo-db (one card read per entity with relations), plus
  `BACKFILL_PAUSE_MS` of 100 per batch. A dry run needs no stopped feeder. A real run needs the feeder at 0 for the
  duration, so the feeder's consumer lag grows by that time and falls again after the start. With 796,288 records already held, a rerun
  adds only `toSeed` new lines (at most 322 here), so the feeder's in-memory map and journal barely grow.
- **Safe re-run, in this order.** First, a dry run with the feeder running: it answers whether any of the 322 is now open
  (`toSeed` above 0) and, if `toSeed` is 0, nothing more is needed.

```bash
K="kubectl -n gaia"
# 1. Move the finished cursor aside (a one-off pod on the feeder's node mounting geodb-feeder-state, see "Where the Job runs"):
#    mv /data/feeder/relation-seed /data/feeder/relation-seed.done-20261112     # never rm: it is the proof of the first run
# 2. dry run, feeder running; read "relation-seed done": alreadyRecorded should be about 796,288, notOpen at most 322, toSeed = newly open
TAG=<the feeder tag deployed now>
sed -e "s|geodb-feeder:latest|geodb-feeder:${TAG}|" -e "s|__DRY_RUN__|1|" \
  geodb/k8s/v2/geodb-relation-seed-job.yaml | $K apply -f -
$K logs -f job/geodb-relation-seed | grep '"relation-seed done"'
$K delete job geodb-relation-seed
# 3. only if toSeed > 0: scale the feeder to 0, wait for the group to empty (as 2b-ter), apply with __DRY_RUN__ -> 0, delete the Job, scale the feeder to 1.
```

**Not-open pass (`RELATION_SEED_NOT_OPEN_ONLY=1`).** Each full pass now appends the entities that had a not-open relation to
`/data/feeder/relation-seed/not-open-<space>.txt`. With the env set to `"1"` the Job reads only those entities (seconds, not 269 s), keeps no
cursor and so needs no move-aside, and records the ones geo-db has opened since. The 11-12 run predates the list, so one full pass with the
cursor moved aside (above) is needed once to write it; after that the not-open pass is the cheap repeat. A move that arrives before a pass
records its relation is still dropped (`relation-move-cell-unknown`), so run it before relying on moves of those relations.

Do not restart `geodb` (serve) during either run (see "Where the Job runs").

### 2b-quater-post. After the relation-seed: first post-roll readout (11-13)

The feeder was rolled to `geodb-feeder:bdada8fb` after the seed. Read 2026-11-13 00:15Z to 00:16Z with read-only kubectl and
the feeder's `/metrics` through the apiserver proxy (no Secret read; only plain `value:` env entries printed).

| what | value |
| -- | -- |
| pod | `geodb-feeder-9858cb779-w75bl`, created 2026-11-12 22:35:59Z, age 99 min at the read, `restartCount` 0, memory 3308Mi, CPU 112m |
| image | `geodb-feeder:bdada8fb` |
| applied block | `geodb_feeder_last_applied_offset`: partition 0 = 98666, partition 1 = 41187 (edits topic `testnet.knowledge.edits`); 17 `applied-block` puts, all ok (`applied_block_puts_total{result="ok"}`) |
| lag | `geodb_feeder_consumer_lag` 0 on both partitions; the membership, proposals, space-entities, votes, proposal-votes consumers also 0. `offset_gaps_total` 0. The last message finished at 23:48:42Z (a quiet topic: 17 edits in 99 min, not a stall) |
| dead letters since the roll | `dead_letters_total{kind="intent"}` 192, `chunks_total{result="dead_letter"}` 192 (167 ok); per consumer: proposal-votes 1, proposal-versions 2, proposal-status 2, edit-meta 1 |
| flags (plain values on the Deployment) | `GEODB_RELATION_POSITIONS` 1, `GEODB_RELATION_FACETS` 1, `GEODB_APPLIED_BLOCK` 1, `GEODB_ENTITY_TIMES` 1, `GEODB_EDIT_META` 1, `GEODB_RANKS` 1, `GEODB_RECORD_KEYS` 1, `GEODB_VOTES` 1, `GEODB_PROPOSAL_VOTES` 1, `GEODB_PROPOSAL_ACTIONS` 1, `GEODB_PROPOSAL_STATUS` 1, `GEODB_PROPOSAL_VERSIONS` 1, `GEODB_SUBSPACES` 1, `GEODB_SPACE_*` 1, `GEODB_MEMBERSHIP_DUAL_WRITE` 1, `GEODB_MEMBERSHIP_SHADOW_COMPARE` 1; `NODE_OPTIONS --max-old-space-size=6144`; memory request 3Gi, limit 7Gi |

The feeder's log has no per-edit line for a relation position or facet; the first evidence is the `geodb_feeder_translate_total` counters
since the roll: `createRelation` 2079, `relation-entity-claims` 2079, `relation-position-kept` 558 (positions written on the new
relation's `add`), `relation-facet-claims` 26, `deleteRelation` 2227. Zero for `relation-position-moved`,
`relation-move-cell-unknown` and `relation-position-update-dropped`: no position move of any relation has arrived yet, so
the seeded records are not yet exercised. Log lines read: `state loaded` (22:36:44Z: 1602 spaces, 2,231,103 entities, 6,691,056
statements, `hadOffsets` true), then each consumer's "running" line, two `founded space` lines, and a `membership shadow
comparison` every 5 minutes: `compared` 862, `mismatched` 0, `errors` 0 through 00:11:51Z.

Unexpected, to follow up:

1. **192 intents dead-lettered, 23:01:33Z to 23:01:42Z**, all `error: Refused / connect: Refused` from geo-db ("intent refused by
   geo-db, skipped"), on edit offsets 98656 and 98657 of partition 0 (146 of them) and offsets 172829 to 172833 (46; the
   log line does not name the consumer) across 5 Spaces. A skipped intent is not retried, so those writes are missing from geo-db
   until replayed. Follow-up: read `errors.jsonl` on the feeder's volume and replay the two edits with `geodb-replay-edit` (next
   section). The `Refused` points at serve being unreachable at that moment.
2. **`geodb-0` is 24 min old at the read (created 23:51:01Z), 0 restarts**: it was replaced about 50 min after the refusals, so serve
   was down or being rolled around 23:01Z. Find who rolled it; the runbook says not to restart serve during a seed or a Job.
3. **The heap does not match what the queue recorded for #1557**: the Deployment runs `--max-old-space-size=6144` with a 7Gi limit, not
   3584 MB in 4Gi. Working set is 3308Mi, 47% of the limit. Check the manifest and the live Deployment agree (a patch not committed, or a later change).
4. **Seed `withFacets` was 0**: none of the 796,288 older relations held a facet claim in geo-db, so no seeded record carries
   facets. New relations do (26 facet claims since the roll). Confirm that is expected for relations that predate `GEODB_RELATION_FACETS`.
5. **Position moves are unproven.** Re-read the counters after the first real position move arrives: `relation-position-moved` should rise and
   `relation-move-cell-unknown` should stay near the 322 not-open relations, no more.

### 2b-quater. Replaying one dropped edit (`geodb-replay-edit`)

When kg-indexer drops an edit (a statement timeout rolls the block back, a false `is_errored` in `ipfs_cache`), the
feeder never sees it either: it only consumes `knowledge.edits`. `replay_edit` re-applies such an edit to Postgres from
`ipfs_cache`; Job `geodb-replay-edit` (`geodb/k8s/v2/geodb-replay-edit-job.yaml`, same image,
`node dist/replay-edit-main.js`) is the geo-db side (plan 22 section 21, row B1). It fetches the payload from the IPFS
gateway (`REPLAY_EDIT_IPFS_GATEWAY`) or `--file`, translates it through the feeder's own `translateOps` with the
feeder's flags, and writes geo-db only. No Postgres, no Kafka.

Arguments: `--uri ipfs://<cid>`, `--space <gaia space id>`, `--block <n>`, `--created-at <block time, unix seconds>`
(the edit's block time: kg-indexer's `--created-at`), optional `--sequence`, `--file`, and `--apply`. Without `--apply` it
is a dry run: fetch, decode, translate, safety check, log counts.

**The refusal rule** (what `check_replay_safety` does by hand, in geo-db terms): the Job exits 2 and writes nothing when
any entity the edit touches already holds an `updatedAt` newer than the edit's block time, or holds one it cannot read
(or none: the entity was never stamped, so it cannot be shown older). An entity geo-db does not hold is a creation and
passes; an `updatedAt` equal to the edit's time is the edit itself and passes. The unit is the entity, not the
(entity, property) pair Postgres versions on, so it can refuse an edit `check_replay_safety` would pass, never the
reverse. It also refuses a Space not yet in geo-db (it founds none). Resolve a refusal by hand; do not widen the rule.

```bash
TAG=<the feeder tag deployed now, built from a main that contains this mode>
# dry run: the feeder may keep running; the Job prefers the feeder's node (podAffinity) because the state volume is RWO.
sed -e "s|geodb-feeder:latest|geodb-feeder:$TAG|" -e "s|__URI__|ipfs://<cid>|" -e "s|__SPACE__|<gaia space id>|" \
    -e "s|__BLOCK__|<n>|" -e "s|__CREATED_AT__|<unix seconds>|" -e "s|__MODE__|--dry-run|" \
    geodb/k8s/v2/geodb-replay-edit-job.yaml | $K apply -f -
$K logs -f job/geodb-replay-edit     # "replay-edit plan" (intents, touched, conflicts), then "replay-edit dry-run" or "refused"
$K delete job geodb-replay-edit
# real run, only after a clean dry run: stop the feeder (it shares the state volume) as in §2b-ter, then __MODE__ -> --apply
$K scale deployment/geodb-feeder --replicas=0
$K wait --for=delete pod -l app=geodb-feeder --timeout=120s
sed ... -e "s|__MODE__|--apply|" geodb/k8s/v2/geodb-replay-edit-job.yaml | $K apply -f -
$K logs -f job/geodb-replay-edit     # "replay-edit applied" with deadLettered 0
$K delete job geodb-replay-edit
$K scale deployment/geodb-feeder --replicas=1
```

**`replay_edit` and this Job are a pair; running one alone leaves the stores apart.** The kg-indexer tool writes Postgres only,
so after it runs geo-db holds none of the edit until this Job does. Edit `6a1398bd` (version key 125690:0, Space `88883e1e`) was
replayed to Postgres with no twin: 45 of the Space's 49 entities were never in geo-db. `replay_edit` now ends every run with a
`POSTGRES ONLY` banner that prints this Job's arguments (`--uri`, `--space`, `--block`, `--sequence`, `--created-at`, `--edit`);
run the dry run from that banner in the same sitting.

To find edits whose twin was skipped, run `scripts/check-pg-only-edits.py` (read only; its docstring has the three steps):
`list` the sequence-0 edits since a cutoff from the public GraphQL, `sql` prints the Postgres read that names each edit's
(edit, Space, entity) pairs, and `check` compares them with the feeder's `known-entities.log` and `space-map.json` (both read with
`cat`). Sequence 0 only names candidates (a live edit first in its block has it too); an edit is a repair item when `check`
lists it. Its rows carry the arguments for this Job; the CID is not in `edit_versions` (read it from the `ipfs_cache` URI of the
edit, or pass `--cids`).

Rerunning an applied edit is a no-op (its `updatedAt` equals the edit's, and each chunk carries an idempotency key).
The Job's `GEODB_*` flags copy `geodb-feeder.yaml`'s; change them together. The `updatedAt` it compares is the row written
under `GEODB_ENTITY_TIMES` (§2e), whose value it reads as microseconds since the epoch.

### 2b-quater-replay. Replaying the 192 dead letters of 2026-11-12 23:01Z

**Held for Patrick (as of 2026-11-13 05:10Z): nothing in this section is run, dry run or apply, until he says so.** #1570, #1577 and #1578
are merged, but no feeder image containing them is deployed and no replay Job exists.

Read from `/data/feeder/errors.jsonl` on the feeder pod (`cat` only). The 192 intents of this event were dead-lettered while serve
was unreachable. #1566 makes the feeder retry that class from now on; it does not replay what was already skipped. What the 192 are:

| consumer | topic, partition 0, offsets | intents | what to replay with |
| -- | -- | -- | -- |
| edits consumer | `knowledge.edits` 98656, edit `742e60d91fc0490ea4cd3579bd19c72c`, Space `c9f267dcb0d270718c2a3c45a64afd32` | 140 | `geodb-replay-edit` |
| edit-meta consumer | `knowledge.edits` 98657, the `edit_meta` records of the next edit | 6 | `geodb-replay-keyed --family edit-meta` |
| proposal-status, -versions, -votes consumers | `space.governance` 172829 to 172833 (status 172829 and 172832, versions 172830 and 172833, votes 172831) | 46 | `geodb-replay-keyed --family governance` |

Offsets 172829 to 172833 are not on `knowledge.edits` (its partition 0 ends near 98666): they are `space.governance`, which three keyed
consumers read, each in its own group.

**Why not rewind the consumer groups.** A keyed consumer keeps its own offset file on the state volume and skips every offset at or below
its last done offset (`keyedBatchHandler`); a group rewind changes only Kafka's copy. The consumers would have to restart from a deleted
offsets directory (`BACKFILL_KEYED_RESET_CONSUMER`), which replays the whole retained topic. The smaller path is `geodb-replay-keyed`
(`geodb/k8s/v2/geodb-replay-keyed-job.yaml`, `replay-keyed-main.ts`): it reads just the named offsets with a throwaway group that commits
nothing and runs them through the handlers (each ignores events that are not its own), moving no offset. Keyed records are written to ids
fixed by their key, so a rerun is a no-op.

**Edit 742e60d9** (read from the public testnet GraphQL, no Secret): `--uri ipfs://QmPNvCA3FWaoS4vk37WiEDV7vfhvTki3wDfyqRwinUX7Bg`
(the PUBLISH action's contentUri of the proposal executed at that time),
`--block 120865` and `--created-at 1794524471` (`editVersions`: block 120865, sequence 3, `2026-11-12T23:01:11Z`). The CID must still be checked against the payload: the dry run's `replay-edit plan` shows its op
count (it should account for the 140 intents). The public mesh3 gateway answers 404 for this CID, so the Job reads the gateway from the same
Secret reference hermes-ipfs-cache uses; no one reads the value. The Job manifest used to hardcode `GEODB_RELATION_POSITIONS=0` and
omit `GEODB_RELATION_FACETS`; it now copies the live feeder (positions 1, facets 1), and `replay-edit-main.ts` passes `facets` to the
translator as the live consumer does.

**Replaying an applied edit is not always a no-op (geo-db ISS-679-318).** Every single intent is idempotent, but six ordered
pairs inside one chunk are not when the chunk is sent a second time, which replay-edit does under a fresh idempotency key:
`put;unset` (same cell), `put;delete_entity`, `relation_move;delete_entity`, `delete_entity;relation_move` (same entity), and
`relation_retract;relation_move`, `relation_move;relation_move` (same relation; these two diverge only when a prefix of the chunk
applied first). So the replay-edit dry run splits the edit into the chunks `--apply` would send (`GEODB_CHUNK`), and for each
reads the feeder's dead-letter record, `/data/feeder/errors.jsonl` on the shared state volume (read only), filtered to
`--edit` and `--space`. A chunk whose every intent is dead-lettered there never applied: a first apply, safe. Any intent of the
chunk not in the record counts as applied (this includes an intent the replay translates differently from the original). An
applied chunk that holds one of the pairs refuses the replay, in the dry run and with `--apply`, and a `replay-edit chunk` line
says which chunk, which pair and which intents. Without `--edit` every chunk counts as applied. For edit 742e60d9 the expected
plan is every chunk `first-apply` (the dead letters were `connect: Refused`, so nothing of it reached geo-db) with
`deadLetteredMatched` equal to the record's count for the edit; a smaller match means the replay translates differently from the
original (the overlay was committed after the dead letters), and that needs reading before any `--apply`. The keyed families
(`geodb-replay-keyed`) write add, set_active true and put only, so no chunk of theirs can hold a pair; each document is still checked
before it is sent.

Run in this order, from `geodb/k8s/v2` (`K="kubectl -n gaia"` in bash; zsh users write the command out):

```bash
# 0. #1566 and #1570 are merged. Deploy the feeder (section 1b, step 1) and use the tag that deploy built.
TAG=<geodb-feeder tag built from a main containing both>
GEODB_TAG=$(awk '/^ *- name: serve$/{s=1} s && /image: registry.digitalocean.com\/geo\/geodb:/{sub(/.*geodb:/,""); print; exit}' geodb.yaml)
$K get deploy geodb-feeder -o jsonpath='{.spec.template.spec.containers[0].image}'   # = geodb-feeder:$TAG, pod Ready
$K get pod -l app=geodb -o wide     # serve must be Ready and not rolling: a refusal here is the original failure
$K exec deploy/geodb-feeder -- cat /data/feeder/errors.jsonl | wc -l          # baseline line count; note it
# baseline of geodb_feeder_dead_letters_total (apiserver proxy, as in 2b-quater-post); note it.

# 1. Dry runs (the feeder keeps running; nothing is written).
sed -e "s|geodb-feeder:latest|geodb-feeder:$TAG|" -e "s|__URI__|ipfs://QmPNvCA3FWaoS4vk37WiEDV7vfhvTki3wDfyqRwinUX7Bg|" \
    -e "s|__SPACE__|c9f267dcb0d270718c2a3c45a64afd32|" -e "s|__BLOCK__|120865|" -e "s|__CREATED_AT__|1794524471|" \
    -e "s|__EDIT__|742e60d91fc0490ea4cd3579bd19c72c|" -e "s|__MODE__|--dry-run|" geodb-replay-edit-job.yaml | $K apply -f -
$K logs -f job/geodb-replay-edit        # "replay-edit plan": conflicts 0 and chunks.applied 0 (see below), then "dry-run";
                                        # a refusal: resolve by hand, section 2b-quater; never --apply past it
$K delete job geodb-replay-edit
for fam in "governance 0 172829-172833" "edit-meta 0 98657"; do set -- $fam
  sed -e "s|geodb-feeder:latest|geodb-feeder:$TAG|" -e "s|geodb:GEODB_TAG|geodb:$GEODB_TAG|" -e "s|__FAMILY__|$1|" \
      -e "s|__PARTITION__|$2|" -e "s|__OFFSETS__|$3|" -e "s|__MODE__|--dry-run|" geodb-replay-keyed-job.yaml | $K apply -f -
  $K logs -f job/geodb-replay-keyed      # one "replay-keyed message" per offset, with its event type, then "dry-run: nothing written"
  $K delete job geodb-replay-keyed
done

# 2. Stop the feeder (the Jobs share its state volume).
$K scale deployment/geodb-feeder --replicas=0
$K wait --for=delete pod -l app=geodb-feeder --timeout=120s

# 3. Apply: the edit first, then the keyed families (same commands as step 1 with --apply instead of --dry-run).
#    replay-edit logs "replay-edit applied" with deadLettered 0; replay-keyed logs "replay-keyed applied" with deadLettered 0.
#    Delete each Job before the next apply.

# 4. Start the feeder again.
$K scale deployment/geodb-feeder --replicas=1

# 5. Verify.
#    - dead-letter delta 0: geodb_feeder_dead_letters_total at the baseline value after 10 minutes, and errors.jsonl line count unchanged
#      (the replay Jobs' own dead letters would append: a growth means a refusal, read the new lines).
#    - the entities edit 742e60d9 touches are in geo-db: rerun the geodb-replay-edit dry run (feeder running): "plan" shows
#      absent 0 and conflicts 0 (every touched entity is held, its updatedAt equal to or newer than the edit's block time).
#    - feeder lag still 0 on every consumer; no GeoDbFeederStalled alert.
```

If a replay Job fails midway, the feeder stays at 0 until its log is read: a rerun is safe.

#### The verbatim path: `geodb-replay-deadletters` (use this for edit 742e60d9)

The replay-edit path above cannot restore edit 742e60d9. The edits consumer commits its overlay (the journals of known
entities, statements and relations) after `applyIntents` returns, also when every intent of the message was dead-lettered
(`handle.ts`). So the journals already claim what the 140 intents would have created: a re-translation skips the 42 relation
creates as creates of known relations, and its dry run matches about 56 of the 140 (none of the 84 adds). That gap is filed
separately; it is not fixed here.

`geodb-replay-deadletters` (`geodb/k8s/v2/geodb-replay-deadletters-job.yaml`, `replay-deadletters-main.ts`,
`replayDeadLetters.ts`) sends the record itself: the exact intent texts in `/data/feeder/errors.jsonl` (read only), in the
record's order. What it does:

- keeps the entries whose error is on the allowlist (default `connect: Refused`; `--error <substring>` adds one), narrowed by
  `--source edit|keyed|all`, `--edit`, `--offsets`, `--space`, `--partition` (`-` means not given);
- groups them per original document (partition, offset, Space label, edit) and resolves each target: an edits-consumer entry
  (it names its `edit`) goes to the gaia Space's geo-db Space (`spaces.json`); a keyed record (no `edit`: its `space` field
  is a label, the edit or proposal id, not a Space) goes to its family's system Space (`system-spaces.json`), the family read
  from the record columns its intents write. A target that is not mapped refuses; this Job founds nothing;
- checks each document for the ISS-679-318 pairs (`replayHazard.ts`): a pair refuses unless every error of the document
  proves nothing was sent (`connect: Refused`, `connect: IoError`);
- reads the target's state with the api's reader key: for the edit document, the `updatedAt` of every entity its adds and
  unsets name against `--created-at` (the replay-edit rule; without `--edit` and `--created-at` the dry run says
  `unchecked` and `--apply` refuses); for a keyed record, the cell of each `put` (`absent` or `held-same` pass;
  `held-other` refuses: a later message wrote the cell, and an older put would revert it);
- prints one `replay-deadletters document` line per document (entries, done, pending, intent counts by tag, family, pairs,
  check, state) and a `plan` line; any refused document refuses the whole run (exit 2);
- with `--apply`, sends each document's pending entries in `CHUNK`-sized pieces under a key derived from the document and
  the entries, and appends each sent entry to `/data/feeder/replay-deadletters.done.jsonl` (fsync) before the next chunk. A
  rerun skips done entries. A failed connect is retried 5 times with backoff; any other refusal stops the run (exit 1) and
  writes nothing to `errors.jsonl`.

What the dry run shows for this event (the record as read 2026-11-12, 367 lines):

| offset | label | target | entries | intents |
| -- | -- | -- | -- | -- |
| 98656 | edit 742e60d9, Space c9f267dc | the Space's geo-db Space | 140 | 84 add, 48 set_active false, 8 unset |
| 98657 | 91686a82 | governance system Space (`editMeta`) | 6 | create_entity, add, set_active true, 3 put |
| 172829, 172832 | 047aff76, 11011517 | governance (`proposalStatus`) | 4 + 4 | create_entity, add, set_active true, put |
| 172830, 172833 | 047aff76, 11011517 | governance (`proposalEscalation`) | 13 + 13 | create_entity, 2 add, 2 set_active true, 8 put |
| 172831 | 52c7ae14 | votes (`proposalVote`) | 12 | create_entity, 4 add, 4 set_active true, 3 put |

None holds a pair. The rest of the record is not selected: 147 `MalformedEdit` decode dead letters from the 2026-11-04
backfills (no intent; permanent), and **28 `connect: IoError` entries** logged 2026-11-12 22:13:42 to 22:14:02Z, keyed
records of `space.governance` 165613 (13, `proposalEscalation`), 165615 (13) and 165616 (2, `proposalVersion`). IoError is
also a failed connect (nothing sent), so they are as replayable as the 192; they are a separate decision: add
`--error "connect: IoError" --offsets 165613-165616` to a keyed run once the 192 are done. The 46 governance keyed records
and the 6 edit-meta records can go either way: verbatim here, or re-derived from Kafka with `geodb-replay-keyed` above. Use
one, not both.

Run from `geodb/k8s/v2` (`K="kubectl -n gaia"` in bash), after step 0 above (a feeder image that contains this Job's entry):

```bash
run() {  # $1 source, $2 edit, $3 created-at, $4 offsets, $5 mode
  sed -e "s|geodb-feeder:latest|geodb-feeder:$TAG|" -e "s|geodb:GEODB_TAG|geodb:$GEODB_TAG|" -e "s|__SOURCE__|$1|" \
      -e "s|__EDIT__|$2|" -e "s|__CREATED_AT__|$3|" -e "s|__OFFSETS__|$4|" -e "s|__MODE__|$5|" \
      geodb-replay-deadletters-job.yaml | $K apply -f -
  $K logs -f job/geodb-replay-deadletters     # "replay-deadletters document" per document, then the outcome line
  $K delete job geodb-replay-deadletters
}
E=742e60d91fc0490ea4cd3579bd19c72c
# 1. Dry runs (feeder running, nothing written): 1 document of 140, then 6 documents of 52; every state "pending",
#    check "updated-at" with conflicts [] for the edit, "put-cells" with no "held-other" for the keyed ones.
run edit "$E" 1794524471 - --dry-run
run keyed - - - --dry-run
# 2. Stop the feeder.
$K scale deployment/geodb-feeder --replicas=0
$K wait --for=delete pod -l app=geodb-feeder --timeout=120s
# 3. Apply: "replay-deadletters applied", sent 140, then sent 52.
run edit "$E" 1794524471 - --apply
run keyed - - - --apply
# 4. Start the feeder.
$K scale deployment/geodb-feeder --replicas=1
# 5. Verify: errors.jsonl line count and geodb_feeder_dead_letters_total at their baselines; the done-file holds 192
#    lines ($K exec deploy/geodb-feeder -- wc -l /data/feeder/replay-deadletters.done.jsonl); a rerun of both dry runs shows
#    every document "done" with pending 0.
```

A refusal in a dry run is read, not worked around: `updated-at` conflicts mean a later edit touched the entity (resolve by
hand, section 2b-quater); `held-other` means a later message wrote that record cell.

### 2b-sexies. Relation legacy-id map (`GEODB_LEGACY_ID_MAP` for existing relations)

With `GEODB_LEGACY_ID_MAP=1` (`geodb-feeder/src/config.ts`, `geodb-feeder/src/legacyMap.ts`), the live feeder writes the
`(statement S, sys.legacy.Id, Bytes original16)` map claim beside every non-UUID-v4 relation it creates (or moves). It
never revisits relations geo-db already holds, and the Space backfill skips held statements, so existing non-v4 relations
(about 12% of relations) carry no map claim until backfilled. Job `geodb-relation-legacy-map`
(`geodb/k8s/v2/geodb-relation-legacy-map-job.yaml`, `BACKFILL_MODE=relation-legacy-map`,
`geodb-feeder/src/relationLegacyMap.ts`) fills them. Default off: nothing runs it but this Job, applied by hand.

- **Preconditions**:
  - `geodb` (serve) and the Job's `geodb-client` must carry geo-db `df7f3a9a44` or later (statement-subject
    `sys.legacy.Id` claims and the Bytes edit form `.{ .bytes = "<hex>" }`; check in geo-db with
    `git merge-base --is-ancestor df7f3a9a44 <tag>`). The manifest derives `GEODB_TAG` from `geodb.yaml`'s `serve`
    container at apply time.
  - `GEODB_LEGACY_ID_MAP=1` is set in the Job manifest (`backfill-main.ts` refuses to run `relation-legacy-map` without
    it).
  - For `DRY_RUN=0`: scale `Deployment/geodb-feeder` to `0` first (the Job mounts the feeder's RWO `geodb-feeder-state`
    PVC, checks the Kafka ordering precondition as §2b, and stops between batches if the feeder's consumer group regains
    members).
- **What it does**: for each mapped Space it lists entities with an outgoing non-v4 relation from Postgres (read only),
  reads each entity's claims from geo-db using the read-only reader key, and writes `(statement S, sys.legacy.Id, Bytes
  original16)` when geo-db holds `S = cid("statement", relation_id)` open and `S` has no `sys.legacy.Id` claim yet.
  Relations not open in geo-db are counted as `notOpen` and left to the live path or Space backfill. It writes nothing
  else (no entity, no value, no relation, no Space).
- **Dry run vs real run**: `DRY_RUN` is required (`__DRY_RUN__` placeholder, no default; the Job refuses to start if
  unreplaced). `DRY_RUN=1` reads and logs counts only, writes nothing (no geo-db write, no cursor, no entity list), skips
  the Kafka ordering check, and needs no stopped feeder (it still mounts `geodb-feeder-state`, so it schedules on the
  feeder's node; see "Where the Job runs" above). `DRY_RUN=0` writes the claims and persists its cursor under
  `/data/feeder/relation-legacy-map/` (`cursor.json` and `entities-<space>.txt`).
- **Idempotent and resumable**: a mapped relation is skipped as `alreadyMapped`, and the claim id is derived so a
  repeated `add` is the same claim. Knobs: `BACKFILL_BATCH` (`100`), `BACKFILL_PAUSE_MS` (`100`),
  `BACKFILL_MAX_ENTITIES` (`0` = no limit; set for a staged first run).
- **Final log line** (`relation-legacy-map done`): `dryRun`, `spaces`, `spacesUnmapped`, `entities`, `relations`,
  `alreadyMapped`, `notOpen`, `toWrite`, `written`, `intents`, `deadLettered` (must be `0`), `stoppedAtLimit`, `seconds`.

```bash
TAG=<the feeder tag deployed now, built from main with #1847>
GEODB_TAG=$(awk '/^ *- name: serve$/{s=1} s && /image: registry.digitalocean.com\/geo\/geodb:/{sub(/.*geodb:/,""); print; exit}' geodb/k8s/v2/geodb.yaml)
[ "$(printf '%s\n' "$GEODB_TAG" | wc -l)" -eq 1 ] || echo "geodb.yaml pins more than one geodb tag"
sed -e "s|geodb-feeder:latest|geodb-feeder:$TAG|" -e "s|geodb:GEODB_TAG|geodb:$GEODB_TAG|" -e "s|__DRY_RUN__|1|" \
  geodb/k8s/v2/geodb-relation-legacy-map-job.yaml | $K apply -f -
$K logs -f job/geodb-relation-legacy-map    # "relation-legacy-map plan", per-Space lines, "relation-legacy-map done"
$K delete job geodb-relation-legacy-map
# real run: scale geodb-feeder to 0 (as §2b steps 0-1), apply with __DRY_RUN__ -> 0, delete the Job, scale geodb-feeder back to 1.
```

If the Job fails, read the logs, delete the Job, and apply it again to resume from `/data/feeder/relation-legacy-map/`.
Giving up is just deleting the Job and scaling `geodb-feeder` back to `1`.

### 2b-bis. Proposal system entities

The kg-indexer writes a system entity per proposal (type Proposal, five values, two System/Proposal type
relations) straight to Postgres on PROPOSAL_CREATED; no edit carries it. With `GEODB_PROPOSAL_ENTITIES=1` the
feeder consumes `<env>.space.governance` in its own group (`geodb-feeder-proposals-v1-<env>`, own offsets under
`feeder/proposals`) and writes the same rows, only into Spaces geo-db already holds (it never founds one).
Metrics: `geodb_feeder_proposal_events_total{outcome}` (`unmapped` = Space not founded), `geodb_feeder_proposals_consumer_lag`,
`geodb_feeder_proposals_consumer_running`. The Kafka user needs consume on `space.governance`. Proposals created
before the consumer first ran, or in a Space founded later, are loaded by the backfill (`BACKFILL_SPACES=<ids>`).

### 2b-ter. Space system entities

The kg-indexer writes a system entity per registered Space (id = the Space id, four values, System/Space/EoaSpace-or-DaoSpace
relations) straight to Postgres on `space.creations`; no edit carries it. With `GEODB_SPACE_ENTITIES=1` the feeder
consumes `<env>.space.creations` in its own group (`geodb-feeder-space-creations-v1-<env>`, own offsets under
`feeder/space-entities`, from the earliest offset when it has none) and writes the same rows into the Space they describe.
It never founds a Space: an entity for a Space geo-db does not hold yet is parked in `feeder/space-entities/pending.json`
and applied by a sweep (every lag poll) once an edit has founded the Space. Metrics:
`geodb_feeder_space_entity_events_total{outcome}`, `geodb_feeder_space_entities_pending`,
`geodb_feeder_space_entities_consumer_lag`, `geodb_feeder_space_entities_consumer_running`. The Kafka user needs consume on
`space.creations`. The topic keeps only a short window (testnet 2026-11-04: about two dozen messages), so the consumer
replays only that; it is not a backfill. Spaces the backfill loaded already hold the entity (its rows carry the Space's own
`space_id`), so those are no-ops. A Space founded later by an edit whose creation message has expired gets its entity from a
backfill of that Space (`BACKFILL_SPACES=<id>`, §2b), not from this consumer.

### 2c. Membership backfill (before GEODB_MEMBERSHIP_DUAL_WRITE)

Space members and editors reach geo-db only through the `space.membership` consumer, which is off
(`GEODB_MEMBERSHIP_DUAL_WRITE`, `GEODB_MEMBERSHIP_SHADOW_COMPARE`; the feeder reads `1` or `true` as on, anything else as off).
The topic does not hold full history, so load the current state first. Job `geodb-membership-backfill`
(`geodb/k8s/v2/geodb-membership-backfill-job.yaml`, `node dist/membership-backfill-main.js`) reads every row of
`members` and `editors` (read only) and applies each as a grant through the dual-write path, recording it in the
membership journal. Rows the journal holds are no-ops, so a rerun resumes. It never retracts. Like §2b it runs
with the feeder scaled to 0 and refuses to start while any feeder consumer group has members. Its init container
takes the geodb image tag from `geodb.yaml` at apply time (the `GEODB_TAG` placeholder), so its geodb-client matches
the running serve; with `GEODB_RECORD_KEYS` that serve must be 9d97069a78 or later (§2c-bis).

```bash
$K scale deployment/geodb-feeder --replicas=0
$K wait --for=delete pod -l app=geodb-feeder --timeout=120s
GEODB_TAG=$(awk '/^ *- name: serve$/{s=1} s && /image: registry.digitalocean.com\/geo\/geodb:/{sub(/.*geodb:/,""); print; exit}' geodb/k8s/v2/geodb.yaml)
sed -e "s|geodb-feeder:latest|geodb-feeder:$TAG|" -e "s|geodb:GEODB_TAG|geodb:$GEODB_TAG|" \
  geodb/k8s/v2/geodb-membership-backfill-job.yaml | $K apply -f -
$K logs -f job/geodb-membership-backfill   # "membership backfill done", deadLetter 0
$K delete job geodb-membership-backfill
# then GEODB_MEMBERSHIP_DUAL_WRITE "1" in the feeder manifest, scale to 1; once lag is ~0, SHADOW_COMPARE "1".
```

The comparison checks the full id sets per Space and role; a mismatch logs the differing ids (5 per side, 10
Spaces per run) and sets `geodb_feeder_membership_shadow_diff_ids{role,side}`.

### 2c-bis. Keyed membership records (GEODB_RECORD_KEYS)

`GEODB_RECORD_KEYS` (default off) moves membership from the journal-planned dual write to natural-key records
(geo-db plan 10.12; `geodb-feeder/src/membershipKeyed.ts`). Every (Space, role, member) row becomes one edge
statement under `recordStatementId(membership kind, [space entity, role property, member entity])` in the
`governance` system Space; a grant is `create_entity` + `add` + `set_active(true)`, a revoke `set_active(false)`.
The intents depend on the event alone, so there is no journal and a replay from offset zero converges. It also
allows the `put` intent. Activation order, each step only after the one before it is live:

1. geo-db serve and the geodb-client init container on 9d97069a78 or later (`put`, and a retract of an unseen id;
   §1). A serve before that refuses `put` as an invalid wire payload.
2. A feeder image that carries this path (it is inert while the flag is off).
3. Required: the backfill Job of §2c with `GEODB_RECORD_KEYS: "1"` added to its env, which writes the Postgres
   snapshot as keyed grants (rerunnable; it never retracts). `testnet.space.membership` keeps 7 days
   (`retention_ms` 604800000, cleanup `delete`; `doctl databases topics get <cluster id> testnet.space.membership`),
   so the consumer's replay from the start only covers that window, and every older grant comes from this snapshot.
   Run it before step 4, while the keyed consumer has never run: the Job refuses once
   `/data/feeder/membership-keyed/offsets.json` exists, because a grant-only snapshot taken after the consumer has
   applied a revoke would grant that role again, and nothing would replay the revoke. To run it later anyway, add
   `BACKFILL_KEYED_RESET_CONSUMER: "1"`: the Job deletes those offsets, and the keyed consumer resets its group to
   earliest on its next start and replays the retained topic over the snapshot, so every key the window touched ends
   at its last event. A ResourceExhausted while founding the governance Space fails the Job; nothing is skipped.
4. `GEODB_RECORD_KEYS: "1"` beside `GEODB_MEMBERSHIP_DUAL_WRITE: "1"` in the feeder manifest. The keyed consumer
   runs instead of the legacy one, on its own group (`geodb-feeder-membership-keyed-v1-<env>`, offsets in
   `/data/feeder/membership-keyed`), and the shadow compare reads the keyed rows. The legacy rows stay in each
   Space's own geo-db Space, untouched and no longer written.

The first keyed write founds the `governance` Space (one Space against the cap of §2d; three at most, one per
family: governance, votes, config). Its nonce is fixed by the family name
(`recordEntityId(SYSTEM_SPACE_NONCE_KIND, ["gaia.system-space.governance"])`), its id is serve's
`foundingSpaceId(sealer, nonce)`, and it is recorded in `/data/feeder/system-spaces.json` and published to the
`geodb-space-map` ConfigMap under `system-spaces.json`, beside `space-map.json` (the publisher keeps its own copy of
what it last sent in `/data/feeder/system-spaces.published.json`; the record is `system-spaces.json`):

```bash
$K get configmap geodb-space-map -o jsonpath='{.data.system-spaces\.json}'
```

Unlike a gaia Space (§7, `space_cap`), a system Space is never skipped: every row of its family lives there, so
dead-lettering would drop the whole family. If founding answers ResourceExhausted (the cap of §2d, or a serve
limit; the two look alike on the wire), the keyed consumer retries the message every 5 s without committing it,
the partition stalls and `GeoDbFeederMembershipStalled` fires after 30 min (`GeoDbFeederStalled` watches the
edits consumer only); it resumes by itself once founding succeeds. Raise the cap
(§2d) if `founded` is at `spaces`. `geodb_feeder_space_map_publish_total{key="system-spaces.json"}` counts the
system map's publishes apart from the gaia map's.

Rollback: unset `GEODB_RECORD_KEYS`. The legacy consumer resumes from its own offsets; the keyed rows stay in
the governance Space, unread.

### 2c-ter. Keyed user votes (GEODB_VOTES)

`GEODB_VOTES` (default off; it takes effect only with `GEODB_RECORD_KEYS`) writes gaia's `user_votes` as natural-key
records in the `votes` system Space (`geodb-feeder/src/votesKeyed.ts`). The feeder consumes `<env>.curation.votes`
(HermesVoteCast) on its own group, `geodb-feeder-votes-keyed-v1-<env>`; vote-indexer's group is untouched, and it
still writes Postgres, which the api still reads. One record per `user_votes` primary key:

- record entity `recordEntityId(userVote kind, [user, object, object_type, space, vote_kind])`, over the raw gaia ids;
  `vote_kind` is an i16 and is keyed as its u16 bit pattern, so a negative kind (vote-indexer stores `kind as i16`)
  gets its own record like any other;
- key columns (voter, object, Space as references; object type and kind as numbers), each `add` +
  `set_active(true)` under `recordStatementId(userVote kind, [record, column, target])`. The object references
  `cid("entity", id)` for an entity and `cid("statement", id)` for a relation (geo-db holds a relation as a statement).
  UNCONFIRMED: neither hermes-pipeline nor vote-indexer says whether a relation vote's `object_id` is the relation's
  own id (assumed) or its reified entity id, and no client sends relation votes yet; settle it before anything reads
  that column (the record key uses the raw id either way);
- mutable columns `direction` (0 up, 1 down, 2 removed) and `voted_at` (instant, whole seconds) as `put`, under
  `recordStatementId(userVote kind, [record, column, value])`: a put closes the cell's other values, so a changed
  vote replaces the old one, and a replay of the current value is a no-op. A removal keeps the record with
  direction 2, as vote-indexer keeps the row. Column property ids are pinned in `recordKinds.ts` (`RECORD_COLUMNS`).

The feeder rejects (dead-letters, never writes) exactly what vote-indexer rejects: no metadata, an id that is not
16 bytes, an object type other than entity/relation, an unknown direction, Interested + Down. An unknown kind keeps
its raw value (narrowed to i16) as its own key. Like vote-indexer it decodes every message on the topic, whatever its
`event-type` header.

A permanent refusal of a single intent inside a vote (geo-db refusing one statement for good) is dead-lettered on its
own (`GeoDbFeederDeadLetters`) and the vote's other intents are written, so that record is left partial, for
example missing a key column. Replaying the same event is refused again, so it does not repair itself: fix the
cause, then rerun the votes backfill (step 4, with `BACKFILL_KEYED_RESET_CONSUMER: "1"` once the consumer has run).
The same holds for keyed membership (§2c-bis).

Activation order, each step only after the one before it is live:

1. geo-db serve and the init container on 9d97069a78 or later (`put`; §1), as for §2c-bis. The backfill Job's init
   container takes `geodb.yaml`'s tag at apply time, so it is only as new as that pin: `db33c7e6e1` (the pin now) carries
   `put`; a pin older than `9d97069a78` would dead-letter every row.
2. A feeder image that carries this path (inert while either flag is off).
3. Kafka ACL (not yet checked; reading the user's ACLs means reading its credentials, so whoever holds them does it):
   the feeder's Kafka user needs consume on `<env>.curation.votes` and on the group
   `geodb-feeder-votes-keyed-v1-<env>`, and the backfill Job needs describe on every feeder group for its
   empty-group check. Without them the votes consumer fails to start: the edits consumer is unaffected, the error is
   logged, and `geodb_feeder_consumer_start_failed{consumer="votes"}` goes to 1 (`GeoDbFeederConsumerStartFailed`).
4. Required: the votes backfill Job (`geodb/k8s/v2/geodb-votes-backfill-job.yaml`), with the feeder scaled to 0. It
   reads `user_votes` READ ONLY, a page of 5000 at a time in primary-key order, and writes every row as its record
   (rerunnable: the same ids again). `testnet.curation.votes` keeps 7 days (`retention_ms` 604800000, cleanup
   `delete`), so every older vote comes from this snapshot. Run it while the votes consumer has never run: the Job
   refuses once `/data/feeder/votes-keyed/offsets.json` exists, because a snapshot row read after the consumer has
   applied a later vote would put the older value back with nothing to replay the newer one. To run it later anyway,
   add `BACKFILL_KEYED_RESET_CONSUMER: "1"`: the Job deletes those offsets and the consumer replays the retained topic
   from earliest over the snapshot, in order (the topic is keyed by object id, and every key includes it), so every
   key the window touched ends at its last event. A row Postgres holds that no event could have written is
   dead-lettered and fails the Job at the end; a ResourceExhausted founding the votes Space fails it at once.

   ```bash
   $K scale deploy/geodb-feeder --replicas=0
   GEODB_TAG=$(awk '/^ *- name: serve$/{s=1} s && /image: registry.digitalocean.com\/geo\/geodb:/{sub(/.*geodb:/,""); print; exit}' geodb/k8s/v2/geodb.yaml)
   sed -e "s|geodb-feeder:latest|geodb-feeder:$TAG|" -e "s|geodb:GEODB_TAG|geodb:$GEODB_TAG|" \
     geodb/k8s/v2/geodb-votes-backfill-job.yaml | $K apply -f -
   $K logs -f job/geodb-votes-backfill
   ```

5. `GEODB_RECORD_KEYS: "1"` and `GEODB_VOTES: "1"` in the feeder manifest, then scale it back to 1. The consumer
   resets its new group to earliest and replays the retained week over the snapshot. Turning on `GEODB_RECORD_KEYS`
   for membership alone does not start it.

The first vote founds the `votes` Space (nonce `744a1a2a52d0432199372b395a4057b7`, published under
`system-spaces.json` as for governance in §2c-bis). A ResourceExhausted founding it, or a failing message of any
kind, is retried every 5 s without committing: the partition stalls and `GeoDbFeederVotesStalled` fires after 30
min. Metrics: `geodb_feeder_vote_events_total{outcome}`, `geodb_feeder_votes_consumer_lag`,
`geodb_feeder_votes_consumer_running`, `geodb_feeder_vote_freshness_seconds`.

Not migrated by this path (gaps): the `votes` log (append-only history; geo-db's statement history of each record
carries the changes from the switch on), `votes_count`, the curation score values and ranking scores (all derived
from `user_votes`). `proposal_votes` is §2c-quater.

Rollback: unset `GEODB_VOTES`. The records stay in the votes Space, unread; nothing reads them yet.

### 2c-quater. Keyed proposal votes (GEODB_PROPOSAL_VOTES)

`GEODB_PROPOSAL_VOTES` (default off; it takes effect only with `GEODB_RECORD_KEYS`) writes gaia's `proposal_votes` as
natural-key records in the same `votes` system Space as §2c-ter (`geodb-feeder/src/proposalVotesKeyed.ts`; the
pinned `proposalVote` kind belongs to the votes family). It is its own flag, not `GEODB_VOTES`, because its backfill
must run before its consumer: turning on `GEODB_VOTES` after the user-votes backfill must not start a proposal-votes
consumer whose snapshot was never taken. The feeder consumes `<env>.space.governance` on its own group,
`geodb-feeder-proposal-votes-keyed-v1-<env>`, and handles only `event-type: PROPOSAL_VOTED` (as kg-indexer routes);
every other event on the topic counts as `ignored`. kg-indexer's group is untouched, it still writes Postgres, and the
api still reads Postgres. One record per `proposal_votes` primary key:

- record entity `recordEntityId(proposalVote kind, [proposal, proposal_version, voter])`, over the raw 16-byte ids.
  The version is kg-indexer's: the event's u32, 0 read as 1, stored as i32 and keyed as its u32 bit pattern;
- key columns (proposal, voter, Space as references to `cid("entity", id)`; version as a number), each `add` +
  `set_active(true)`. The Space is written once, as Postgres writes it once (its upsert does not update `space_id`);
- mutable columns `vote` (1 Yes, 2 No, 3 Abstain; a missing or unknown vote is Abstain, as kg-indexer maps it),
  `created_at` (whole seconds, as an instant) and `created_at_block`, as `put`: a changed vote replaces the old one, a
  replay of the current value is a no-op. Column property ids are pinned in `recordKinds.ts`.

The feeder dead-letters (never writes) what kg-indexer rejects: an id that is not 16 bytes, or a message that does not
decode. Missing metadata gives created_at 0 and block 0, as kg-indexer does. The backfill dead-letters a row no event
could have produced (an unknown vote, version 0, a value outside i64).

Known difference, in either direction: kg-indexer drops the WHOLE block from Postgres when any write in it fails
permanently, on any topic (`proposal_votes_version_fk`, checked at commit, is one cause; any other row in the block
is another). The feeder writes each vote on its own, so geo-db can hold a vote Postgres lacks, or a newer value for a
key than Postgres holds. Drift between `proposal_votes` and the records is expected, to be investigated, never read
as a bug in either side. The backfill cannot see it; the stream replays it only while retained. Tallies
(`proposal_versions` yes/no/abstain counts) are derived by the tally worker and are not written. Assumption: the
event's `space_id` is the proposal's Space; a record is written with that one Space reference.

Tally gate (shadow only, nothing reads it): a geo-db serve that carries the view sink (geo-db c8c04842af or later) and
runs with `derived_rows_max` above 0 keeps one derived row per (proposal, version) in collection 9
(`proposal_vote_counts`: key proposal id then big-endian version, value yes/no/abstain as three u64, group the owning
Space), updated in the same frame as each vote the write path carries. The feeder writes the same records and needs no
change. It counts only votes written after the sink is live, so run it after the §2c-quater backfill is rewritten or
re-run on such a serve. Diff it against `proposal_versions` with `geodb-feeder/src/proposalTallyGate.ts <postgres.tsv>
<scan.tsv>`; the inputs and the findings it classifies are in that file's header. It exits non-zero on a count
difference or a version geo-db lacks; geo-db-only versions are reported, as for the votes.

Gate before anything reads these records (a shadow read, a diff job, a cutover): diff `proposal_votes` against the
keyed records, by row count and by a checksum over (proposal, version, voter, vote), and assert that every record has
exactly one active space reference. Report geo-db-only keys and geo-db-newer values as findings, and make the shadow
target tolerate them rather than fail on them. Do not proceed on an unexplained difference.

Activation order, each step only after the one before it is live (steps 1 and 3 as §2c-ter):

1. geo-db serve and the init container on 9d97069a78 or later (`put`).
2. A feeder image that carries this path (inert while either flag is off).
3. Kafka ACL (not yet checked): consume on `<env>.space.governance` (the proposals consumer already has it, §2b-bis)
   and on the group `geodb-feeder-proposal-votes-keyed-v1-<env>`, and describe on every feeder group for the
   backfill Job's empty-group check. Without them the consumer fails to start, the edits consumer is unaffected, and
   `geodb_feeder_consumer_start_failed{consumer="proposal_votes"}` goes to 1 (`GeoDbFeederConsumerStartFailed`).
4. Required: the proposal-votes backfill Job (`geodb/k8s/v2/geodb-proposal-votes-backfill-job.yaml`), with the
   feeder scaled to 0. It reads `proposal_votes` READ ONLY in primary-key pages and writes every row as its record
   (rerunnable). `testnet.space.governance` keeps 7 days (`retention_ms` 604800000, cleanup `delete`, 2 partitions;
   `doctl databases topics get <cluster id> testnet.space.governance`), so every older vote comes from this
   snapshot. The Job refuses once `/data/feeder/proposal-votes-keyed/offsets.json` exists, for the reason in
   §2c-ter step 4; `BACKFILL_KEYED_RESET_CONSUMER: "1"` deletes those offsets and the consumer replays the retained
   topic over the snapshot. Ordering holds: hermes keys PROPOSAL_VOTED by Space, and every record key includes the
   proposal, which belongs to one Space, so one key's events are on one partition in order.

   ```bash
   $K scale deploy/geodb-feeder --replicas=0
   GEODB_TAG=$(awk '/^ *- name: serve$/{s=1} s && /image: registry.digitalocean.com\/geo\/geodb:/{sub(/.*geodb:/,""); print; exit}' geodb/k8s/v2/geodb.yaml)
   sed -e "s|geodb-feeder:latest|geodb-feeder:$TAG|" -e "s|geodb:GEODB_TAG|geodb:$GEODB_TAG|" \
     geodb/k8s/v2/geodb-proposal-votes-backfill-job.yaml | $K apply -f -
   $K logs -f job/geodb-proposal-votes-backfill
   ```

5. `GEODB_RECORD_KEYS: "1"` and `GEODB_PROPOSAL_VOTES: "1"` in the feeder manifest, then scale it back to 1.
6. The gate above, before any reader depends on the records.

   The gate is `geodb-feeder/src/votesGate.ts` (`bun src/votesGate.ts proposal|user <postgres.tsv> <dump dir>`;
   `user` is the §2c-ter gate). Read only on both sides: `\copy` the Postgres rows from a read-only session, then dump
   each record column from the votes Space with one GQL query per column (`MATCH (r)-[:`<kind's first key column>`]->(k)
   RETURN r, r.`<column>``; ids in backticks; one column per query, a two-column dump of every record exceeds the
   gRPC message limit). Take the Postgres read first and the geo-db dumps after it: both sides keep moving, and a vote
   that lands between the two reads shows up as a geo-db-only record or a one-column difference that the next read
   closes. Exit status is 1 for a Postgres-only key, a value difference or a record without exactly one reference.

A failing message of any kind, a ResourceExhausted founding the votes Space included, is retried every 5 s without
committing: the partition stalls and `GeoDbFeederProposalVotesStalled` fires after 30 min. Metrics:
`geodb_feeder_proposal_vote_events_total{outcome}`, `geodb_feeder_proposal_votes_consumer_lag`,
`geodb_feeder_proposal_votes_consumer_running`, `geodb_feeder_proposal_vote_freshness_seconds`.

Not migrated, and why (the rest of the governance family is not clean as keyed records): `proposals` and
`proposal_versions` (the version number is assigned by Postgres as `current_version + 1`, settings escalation updates
a version row in place (§2c-octies keeps it as a record), tallies are derived, `unexecutable_at` is set only by an operator backfill, `executed_at`
comes from PROPOSAL_EXECUTED), and `proposal_actions` (keyed on the Postgres-assigned version). Proposal entities are
already written by §2b-bis.

Rollback: unset `GEODB_PROPOSAL_VOTES`. The records stay in the votes Space, unread.

### 2c-quinquies. Keyed proposal actions (GEODB_PROPOSAL_ACTIONS)

`GEODB_PROPOSAL_ACTIONS` (default off; takes effect only with `GEODB_RECORD_KEYS`) writes gaia's `proposal_actions`
as natural-key records in the `governance` system Space (`geodb-feeder/src/proposalActionsKeyed.ts`; the pinned
`proposalAction` kind). Its own flag, because its backfill must run before its consumer. The feeder consumes
`<env>.space.governance` on its own group, `geodb-feeder-proposal-actions-keyed-v1-<env>`, and handles
`PROPOSAL_CREATED` and `PROPOSAL_UPDATED`; every other event counts as `ignored`. kg-indexer's group is untouched and
the api still reads Postgres.

Key, and the one deliberate difference from Postgres: Postgres keys a row by (proposal, version ordinal, index). An
UPDATE event does not carry its ordinal (storage assigns `current_version + 1`), so the record is keyed by
(proposal, version-stamp block, index), where the block is the event's `meta.block_number`, equal to
`proposal_versions.version_created_at_block` and unique per proposal. The ordinal is not stored; a later
`proposal_versions` consumer, or ranking the blocks per proposal, recovers it. The backfill and the gate map a row's
version to its block with a join on `proposal_versions(proposal_id, proposal_version)`. The legacy `fast_threshold`
(= flat) and `slow_threshold` (= partial) columns are not stored; readers derive them.

The feeder dead-letters a bad 16-byte id, missing settings, a wrong wire type or a non-UTF-8 `content_uri`; an action
with a bad target length or no oneof member is written as `Unknown`. As for §2c-quater, drift in either direction
(kg-indexer drops a whole block on a permanent failure) is to be investigated, never read as a bug in either side.

Activation order, each step only after the one before it is live:

1. geo-db serve and init container on 9d97069a78 or later (`put`); a feeder image that carries this path.
2. Kafka ACL: consume on the group `geodb-feeder-proposal-actions-keyed-v1-<env>` (the topic is already granted), and
   describe on every feeder group for the backfill Job's empty-group check. Without them the consumer fails to start
   and `geodb_feeder_consumer_start_failed{consumer="proposal_actions"}` goes to 1.
3. Required: the backfill Job (`geodb/k8s/v2/geodb-proposal-actions-backfill-job.yaml`), feeder scaled to 0, applied
   as in §2c-quater step 4. It reads `proposal_actions` JOIN `proposal_versions` READ ONLY in keyset pages and is
   rerunnable. `space.governance` keeps 7 days, so every older action comes from this snapshot.
4. `GEODB_RECORD_KEYS: "1"` and `GEODB_PROPOSAL_ACTIONS: "1"` in the feeder manifest, then scale it back to 1.
5. The gate, before any reader depends on the records: `bun src/proposalActionsGate.ts <postgres.tsv> <dump dir>`
   (`geodb-feeder/src/proposalActionsGate.ts`; its header lists the `\copy` columns and the `pa-<name>.tsv` dumps).
   It exits non-zero on a Postgres-only key or a value difference; geo-db-only keys are reported, not failed.

Rollback: unset `GEODB_PROPOSAL_ACTIONS`. The records stay in the Space, unread; nothing reads them yet.

### 2c-sexies. Keyed subspaces (GEODB_SUBSPACES)

`GEODB_SUBSPACES` (default off; takes effect only with `GEODB_RECORD_KEYS`) writes gaia's `subspaces` and
`subspace_topics` as edges in the `governance` system Space (`geodb-feeder/src/subspacesKeyed.ts`; kinds `subspace`
and `subspaceTopic`). Its own flag, because its backfill must run before its consumer. The feeder consumes
`<env>.space.trust.extensions` on its own group, `geodb-feeder-subspaces-keyed-v1-<env>`, and handles
`event-type: TRUST_EXTENSION`; everything else counts as `ignored`. kg-indexer's group is untouched and the api and
PostGraphile still read Postgres. One edge per Postgres primary key, as §2c-bis does for membership:

- subject `cid("entity", parent Space)`, value a reference to `cid("entity", child Space)` (or the topic entity);
- property by type: `verified` and `related` (the `type` is part of `subspaces`' primary key) and `topic` for
  `subspace_topics`, pinned in `recordKinds.ts`;
- an insert variant is `create_entity` + `add` + `set_active(true)`; a removal variant (kg-indexer deletes the row) is
  `set_active(false)`. A reader takes the ACTIVE edges as the table's rows.

The feeder dead-letters a source or target that is not 16 bytes and ignores a message with no recognised variant, as
`handle_trust_extension` does. Drift in either direction (kg-indexer drops a whole block on a permanent failure, an
FK violation among them) is to be investigated, never read as a bug in either side.

Activation order, each step only after the one before it is live:

1. geo-db serve and init container on 9d97069a78 or later; a feeder image that carries this path.
2. Kafka ACL: consume on `<env>.space.trust.extensions` (not yet granted to the feeder) and on the group
   `geodb-feeder-subspaces-keyed-v1-<env>`, and describe on every feeder group for the backfill Job's empty-group
   check. Without them the consumer fails to start and `geodb_feeder_consumer_start_failed{consumer="subspaces"}`
   goes to 1.
3. Required: the backfill Job (`geodb/k8s/v2/geodb-subspaces-backfill-job.yaml`), feeder scaled to 0, applied as in
   §2c-quater step 4. It reads both tables READ ONLY (small) and writes every row as an active edge (rerunnable). It
   never retracts, so it refuses once the consumer has offsets, as §2c-ter step 4 explains
   (`BACKFILL_KEYED_RESET_CONSUMER: "1"` to replay the retained topic over the snapshot).
4. `GEODB_RECORD_KEYS: "1"` and `GEODB_SUBSPACES: "1"` in the feeder manifest, then scale it back to 1.
5. The gate, before any reader depends on the edges: `bun src/subspacesGate.ts <postgres.tsv> <dump dir>`
   (`geodb-feeder/src/subspacesGate.ts`; its header gives the `\copy` query and the `subspaces-<type>.tsv` dumps of
   active edges). It exits non-zero on a Postgres-only row; geo-db-only edges are reported, not failed.

Rollback: unset `GEODB_SUBSPACES`. The edges stay in the Space, unread; nothing reads them yet.

### 2c-septies. Keyed space voting settings (GEODB_SPACE_VOTING_SETTINGS)

`GEODB_SPACE_VOTING_SETTINGS` (default off; takes effect only with `GEODB_RECORD_KEYS`) writes gaia's
`space_voting_settings` as natural-key records in the `governance` system Space
(`geodb-feeder/src/spaceVotingSettingsKeyed.ts`; the pinned `spaceVotingSettings` kind). Its own flag, because its
backfill must run before its consumer. The feeder consumes `<env>.space.governance` on its own group,
`geodb-feeder-space-voting-settings-keyed-v1-<env>`, and handles `VOTING_SETTINGS_UPDATED`; every other event counts as
`ignored`. kg-indexer's group is untouched and the api still reads Postgres.

One record per Space, keyed by the Space (the table's primary key). The key column is a reference to the Space's entity;
the eight settings columns, `updated_at` and `updated_at_block` are mutable and written by `put`, so a later event
replaces the earlier one as `ON CONFLICT (space_id) DO UPDATE` does (last event per Space on its partition wins; a
replay converges, and A, B, A ends on A). Values are the `as i64` casts kg-indexer makes.

The feeder dead-letters a `space_id` that is not 16 bytes or a wrong wire type; missing metadata is written as time 0,
block 0. As for §2c-quater, drift in either direction (kg-indexer drops a whole block on a permanent failure, and the
table has an FK to `spaces`) is to be investigated, never read as a bug in either side.

Activation order, each step only after the one before it is live:

1. geo-db serve and init container on 9d97069a78 or later (`put`); a feeder image that carries this path.
2. Kafka ACL: consume on the group `geodb-feeder-space-voting-settings-keyed-v1-<env>` (the topic is already granted),
   and describe on every feeder group for the backfill Job's empty-group check. Without them the consumer fails to
   start and `geodb_feeder_consumer_start_failed{consumer="space_voting_settings"}` goes to 1.
3. Required: the backfill Job (`geodb/k8s/v2/geodb-space-voting-settings-backfill-job.yaml`), feeder scaled to 0,
   applied as in §2c-quater step 4. It reads `space_voting_settings` READ ONLY (one row per Space) and is rerunnable.
   `space.governance` keeps 7 days, and settings change rarely, so almost every row comes from this snapshot.
4. `GEODB_RECORD_KEYS: "1"` and `GEODB_SPACE_VOTING_SETTINGS: "1"` in the feeder manifest, then scale it back to 1.
5. The gate, before any reader depends on the records: `bun src/spaceVotingSettingsGate.ts <postgres.tsv> <dump dir>`
   (`geodb-feeder/src/spaceVotingSettingsGate.ts`; its header lists the `\copy` columns and the `svs-<name>.tsv` dumps).
   It exits non-zero on a Postgres-only key or a value difference; geo-db-only keys are reported, not failed.

Rollback: unset `GEODB_SPACE_VOTING_SETTINGS`. The records stay in the Space, unread; nothing reads them yet.

### 2c-config. Keyed for_you_config mirror (GEODB_FOR_YOU_CONFIG)

`GEODB_FOR_YOU_CONFIG` (default off; takes effect only with `GEODB_RECORD_KEYS`) lets the
`geodb-for-you-config-backfill` Job write the one `personalization.for_you_config` row as a natural-key record in the
`config` system Space (`geodb-feeder/src/forYouConfigKeyed.ts`; the pinned `forYouConfig` kind). First slice of the
config tables (geo-db `docs/plans/10-wire-and-federation/11-zero-postgres-table-inventory.md` §3.4 and §6). A mirror,
not a move: Postgres stays the source (`readSettings` and `user_topic_weights` read it). There is no consumer, because
nothing writes the table but migrations and operator SQL; the Job is the only writer, and a rerun after an operator edit
writes the new values (a changed value closes the old statement; the record keeps one active value a column).

The api compares it: `GEODB_FOR_YOU_CONFIG_SHADOW` (api, default `0`) reads the record on a timer (a single-flight, unref'd sampler, `GEODB_FOR_YOU_CONFIG_SHADOW_INTERVAL_MS`, default 300 s; no per-request cost) and counts
`gaia_api_for_you_config_shadow_total{result=match|mismatch|unsupported|failed|reference_timeout|reference_failed}` (the last two: the Postgres reference read timed out, SQLSTATE 57014, or failed; `failed` is the geo-db read). It never changes a response.

Enable, each step only after the one before it is live:

1. A feeder image that carries this path (the Job's image) and a geo-db serve at 9d97069a78 or later (`put`).
2. Kafka: describe on every feeder group (the Job's empty-group check). No consume ACL is new.
3. The backfill Job (`geodb/k8s/v2/geodb-for-you-config-backfill-job.yaml`), feeder scaled to 0, applied as in §2c-quater
   step 4. It reads one row READ ONLY and is rerunnable. It founds the `config` system Space on first use, the third of
   the three families against the serve's Space cap.
4. The gate: `bun src/forYouConfigGate.ts <postgres.tsv> <dump dir>` (its header lists the `\copy` and the `fyc-<name>.tsv`
   dumps). Exits non-zero on a difference.
5. `GEODB_FOR_YOU_CONFIG_SHADOW: "1"` in `api/k8s/v2/api.yaml`; watch `mismatch`, `unsupported{system_space_missing}`.

Rollback: set both flags back to 0. The record stays in the Space, unread.

### 2c-config-ranking. Keyed entity_ranking_config mirror (GEODB_ENTITY_RANKING_CONFIG)

`GEODB_ENTITY_RANKING_CONFIG` (default off; takes effect only with `GEODB_RECORD_KEYS`) lets the
`geodb-entity-ranking-config-backfill` Job write the one `entity_ranking_config` row (31 tunables: tau, Wilson, caps,
participation, comment, topic, watch, trending) as a natural-key record in the `config` system Space
(`geodb-feeder/src/entityRankingConfigKeyed.ts`; the pinned `entityRankingConfig` kind). Second slice of the config tables
(after §2c-config). A mirror, not a move: Postgres stays the source. Every reader but one is a plpgsql function
(`SELECT * INTO cfg FROM entity_ranking_config WHERE id`, migrations 0073 to 0118, plus the feed-composition samplers and
`trending`/`watch` scorers), which cannot read geo-db, so those keep reading the table. The one TypeScript reader is
`readSettings` (`api/src/forYou/queries.ts`), which reads `tau_seconds`. Nothing writes the table but migrations and
operator SQL, so there is no consumer: the Job is the only writer, and a rerun after an operator edit writes the new
values (a changed value closes the old statement). `updated_at` is not mirrored.

The api compares it: `GEODB_ENTITY_RANKING_CONFIG_SHADOW` (api, default `0`) reads the record on a timer (`GEODB_ENTITY_RANKING_CONFIG_SHADOW_INTERVAL_MS`, default 300 s) and
counts `gaia_api_entity_ranking_config_shadow_total{result=match|mismatch|unsupported|failed|reference_timeout|reference_failed}` for `tau_seconds`, the only
value the api sees. It never changes a response. The other 30 columns are checked by the gate, not live.

Enable, each step only after the one before it is live:

1. A feeder image that carries this path (the Job's image) and a geo-db serve at 9d97069a78 or later (`put`).
2. Kafka: describe on every feeder group (the Job's empty-group check). No consume ACL is new.
3. The backfill Job (`geodb/k8s/v2/geodb-entity-ranking-config-backfill-job.yaml`), feeder scaled to 0, applied as in
   §2c-quater step 4. It reads one row READ ONLY and is rerunnable. The `config` system Space already exists once
   §2c-config has run (no new Space against the serve's cap).
4. The gate: `bun src/entityRankingConfigGate.ts <postgres.tsv> <dump dir>` (its header lists the `\copy` and the
   `erc-<column>.tsv` dumps). Exits non-zero on a difference.
5. `GEODB_ENTITY_RANKING_CONFIG_SHADOW: "1"` in `api/k8s/v2/api.yaml`; watch `mismatch`, `unsupported{system_space_missing}`.

Rollback: set both flags back to 0. The record stays in the Space, unread.

### 2c-config-interest. Keyed interest_config and interest_signal_weights mirror (GEODB_INTEREST_CONFIG)

`GEODB_INTEREST_CONFIG` (default off; takes effect only with `GEODB_RECORD_KEYS`) lets the `geodb-interest-config-backfill`
Job write `personalization.interest_config` (the one tunables row: half-life, spread, co-occurrence limits, sweep lookback)
and every `personalization.interest_signal_weights` row (one per signal kind: weight, decays, note) as natural-key records
in the `config` system Space (`geodb-feeder/src/interestConfigKeyed.ts`; the pinned `interestConfig` and
`interestSignalWeight` kinds). Third slice of the config tables (after §2c-config and §2c-config-ranking). A mirror, not a
move: Postgres stays the source. Every reader is a plpgsql function (api/drizzle 0100, 0105, 0117) and no application code
reads either table, so there is no api shadow; the gate is the check. Nothing writes the tables but migrations
(0100 seeds; 0105, 0106, 0107 retune weights) and operator SQL, so there is no consumer: the Job is the only writer, and a
rerun after an operator edit writes the new values (a changed value closes the old statement). `sweep_lookback` is an
interval, mirrored as seconds. A note set to null, or a kind deleted from Postgres, is not cleared in geo-db; the gate
reports it.

Enable, each step only after the one before it is live:

1. A feeder image that carries this path (the Job's image) and a geo-db serve at 9d97069a78 or later (`put`).
2. Kafka: describe on every feeder group (the Job's empty-group check). No consume ACL is new.
3. The backfill Job (`geodb/k8s/v2/geodb-interest-config-backfill-job.yaml`), feeder scaled to 0, applied as in
   §2c-quater step 4. It reads two small tables READ ONLY and is rerunnable. The `config` system Space already exists once
   §2c-config has run.
4. The gate, once per table: `bun src/interestConfigGate.ts config <postgres.tsv> <dump dir>` and
   `bun src/interestConfigGate.ts weights <postgres.tsv> <dump dir>` (its header lists the `\copy` and the `ic-<column>.tsv`
   / `isw-<column>.tsv` dumps). Exits non-zero on a Postgres-only key or a value difference.

Rollback: set the flag back to 0. The records stay in the Space, unread.

### 2c-config-experiments. Keyed feed_experiments mirror (GEODB_FEED_EXPERIMENTS)

`GEODB_FEED_EXPERIMENTS` (default off; takes effect only with `GEODB_RECORD_KEYS`) lets the `geodb-feed-experiments-backfill`
Job write every `personalization.feed_experiments` row (id, active, arm_a, arm_b, share, salt, note) as a natural-key record
in the `config` system Space (`geodb-feeder/src/feedExperimentsKeyed.ts`; the pinned `feedExperiment` kind, keyed by the
experiment id). Fourth slice of the config tables (after §2c-config-interest). A mirror, not a move: Postgres stays the
source. The reader is the plpgsql `personalization.feed_experiment_for_user` (api/drizzle 0102:184), called from
`readExperiment` (api/src/forYou/queries.ts); the api has a flag-off shadow of it, `GEODB_FEED_EXPERIMENT_SHADOW`
(`gaia_api_feed_experiment_shadow_total`; timer-driven, `GEODB_FEED_EXPERIMENT_SHADOW_INTERVAL_MS`, default 300 s; each pass checks a random UUID and one sampled member; results also include `reference_timeout` and `reference_failed`), that checks the served experiment is active in geo-db with the same arms and, for a
hash-assigned user, recomputes `interleaved` from the record's salt and share. `created_at` is not mirrored; membership is
§2c-config-experiment-members. Nothing writes the table but migrations and operator SQL, so
there is no consumer: the Job is the only writer, and a rerun after an operator edit writes the new values. A note set to
null, or an experiment deleted from Postgres, is not cleared in geo-db; the gate reports it.

Enable, each step only after the one before it is live:

1. A feeder image that carries this path (the Job's image) and a geo-db serve at 9d97069a78 or later (`put`).
2. Kafka: describe on every feeder group (the Job's empty-group check). No consume ACL is new.
3. The backfill Job (`geodb/k8s/v2/geodb-feed-experiments-backfill-job.yaml`), feeder scaled to 0, applied as in
   §2c-quater step 4. It reads one small table READ ONLY and is rerunnable.
4. The gate: `bun src/feedExperimentsGate.ts <postgres.tsv> <dump dir>` (its header lists the `\copy` and the
   `fe-<column>.tsv` dumps). Exits non-zero on a Postgres-only key or a value difference.
5. Only then set `GEODB_FEED_EXPERIMENT_SHADOW=1` on the api and watch the mismatch counter.

Rollback: set the flags back to 0. The records stay in the Space, unread.

### 2c-config-experiment-members. Keyed feed_experiment_members mirror (GEODB_FEED_EXPERIMENT_MEMBERS)

`GEODB_FEED_EXPERIMENT_MEMBERS` (default off; takes effect only with `GEODB_RECORD_KEYS`) lets the
`geodb-feed-experiment-members-backfill` Job write every `personalization.feed_experiment_members` row (explicit
membership, which wins over the hash) as a natural-key record in the `config` system Space
(`geodb-feeder/src/feedExperimentMembersKeyed.ts`; the pinned `feedExperimentMember` kind, keyed by experiment id and
user). Fifth slice of the config tables. A mirror, not a move: Postgres stays the source. The one reader is the plpgsql
`personalization.feed_experiment_for_user` (api/drizzle/0102:184-193), called from `readExperiment`
(api/src/forYou/queries.ts:236); the api's existing shadow, `GEODB_FEED_EXPERIMENT_SHADOW`, now also compares a member's
served `interleaved` with the member record (a missing record counts as unsupported, `member_record_missing`). `added_at`
is not mirrored. Nothing writes the table but migrations and operator SQL, so the Job is the only writer; rerun it after an
edit. A membership deleted from Postgres is not cleared in geo-db; the gate reports it.

Enable, each step only after the one before it is live (run §2c-config-experiments first, the shadow needs both):

1. A feeder image that carries this path and a geo-db serve at 9d97069a78 or later (`put`).
2. Kafka: describe on every feeder group (the Job's empty-group check).
3. The backfill Job (`geodb/k8s/v2/geodb-feed-experiment-members-backfill-job.yaml`), feeder scaled to 0, applied as in
   §2c-quater step 4. It reads one small table READ ONLY and is rerunnable.
4. The gate: `bun src/feedExperimentMembersGate.ts <postgres.tsv> <dump dir>` (its header lists the `\copy` and the
   `fem-<column>.tsv` dumps). Exits non-zero on a Postgres-only key or a value difference.

Rollback: set the flags back to 0. The records stay in the Space, unread.

### 2c-config-entity-feed. Keyed entity-feed config mirror and operator edit path (GEODB_ENTITY_FEED_CONFIG)

`GEODB_ENTITY_FEED_CONFIG` (default off; takes effect only with `GEODB_RECORD_KEYS`) lets the
`geodb-entity-feed-config-backfill` Job write every `entity_type_weights`, `entity_type_exclusions` and
`entity_feed_blocklist` row as a natural-key record in the `config` system Space (`geodb-feeder/src/entityFeedConfigKeyed.ts`;
the pinned `entityTypeWeight`, `entityTypeExclusion` and `entityFeedBlock` kinds, each keyed by its uuid). Plan 10.22
section 6 sketched exclusions and the blocklist as edge rows; they are presence records here so one proven writer, gate and
Job serve all three. A mirror, not a move: Postgres stays the source and its ranking and feed functions are unchanged.

The operator edit path: operator SQL edits the Postgres row, then the Job is rerun (it is the only writer, there is no
consumer, and a rerun writes the same ids; a changed weight closes the old value). A note or reason set to null is
unset by the rerun. A row deleted from Postgres is cleared too (its key column and fields are unset, so an unblock reaches
geo-db), but only a key the previous complete run held: the Job keeps a manifest `held-<table>.json` per table under
`<DATA_DIR>/feeder/entity-feed-config-keyed/`, replaced only after all three tables were read, never after a read that
failed. A row deleted before the first run of this version has no manifest entry; the gate finds it as stale. `updated_at` and `created_at` are not mirrored. The
weight must satisfy the table's check (0.1 < weight <= 10), else the row is dead-lettered.

Enable, each step only after the one before it is live:

1. A feeder image that carries this path and a geo-db serve at 9d97069a78 or later (`put`).
2. Kafka: describe on every feeder group (the Job's empty-group check).
3. Count first: `geodb/k8s/v2/geodb-entity-feed-config-count-job.yaml` (the same code with `DRY_RUN=1`; Postgres only, so the
   feeder can stay up) prints the three row counts and writes nothing. Then the backfill Job
   (`geodb/k8s/v2/geodb-entity-feed-config-backfill-job.yaml`), feeder scaled to 0, applied as in §2c-quater step 4 (the
   apply command is in the file's header). It reads three small tables READ ONLY, is paced by `BACKFILL_MAX_ROWS_PER_S`
   (20), has a one hour `activeDeadlineSeconds` and is rerunnable.
4. The gate, once per table: `bun src/entityFeedConfigGate.ts <weights|exclusions|blocklist> <postgres.tsv> <dump dir>`
   (its header lists the `\copy` and the `etw-`, `etx-`, `efb-<column>.tsv` dumps). Exits non-zero on a Postgres-only key,
   a value difference or a stale record (geo-db holds a key Postgres no longer does; `counts.stale`).

5. The api reader twins (api/src/geodb/entityFeedConfigShadow.ts), one flag per table, all `0` in `api/k8s/v2/api.yaml`:
   `GEODB_ENTITY_TYPE_WEIGHTS_SHADOW`, `GEODB_ENTITY_TYPE_EXCLUSIONS_SHADOW`, `GEODB_ENTITY_FEED_BLOCKLIST_SHADOW`
   (`_SAMPLE`, default 20, and `GEODB_ENTITY_FEED_CONFIG_SHADOW_INTERVAL_MS`, default 60 s, are shared; all config shadows run on the one helper in api/src/geodb/intervalSampler.ts, and a Postgres sample failure counts as `reference_timeout` or `reference_failed`). Each samples rows of
   its table from Postgres and reads the record back from the `config` Space:
   `gaia_api_entity_feed_config_shadow_total{table,result=match|mismatch|missing|stale|unsupported|failed}`. `missing` means the
   backfill Job was not run (or the row is newer); `stale` counts a record geo-db holds for a key Postgres dropped, and stays 0 until
   the readers can list geo-db's keys (no keyed enumeration read exists yet); `unsupported` means the `config` Space is not in the system-space map. The
   twins serve nothing: the plpgsql functions and `rankedReadsShadow` still read Postgres. Blind spot: a record geo-db keeps
   after Postgres dropped the row is not sampled; the gate reports it, and `stale` will once keys can be listed.

Rollback: set the flags back to 0. The records stay in the Space, unread.

### 2c-octies. Keyed proposal versions (GEODB_PROPOSAL_VERSIONS)

`GEODB_PROPOSAL_VERSIONS` (default off; takes effect only with `GEODB_RECORD_KEYS`) writes gaia's `proposal_versions`
as natural-key records in the `governance` system Space (`geodb-feeder/src/proposalVersionsKeyed.ts`; the pinned
`proposalVersion` kind). It reads the same `PROPOSAL_CREATED` and `PROPOSAL_UPDATED` events as §2c-quinquies, on its
own group, `geodb-feeder-proposal-versions-keyed-v1-<env>` (kg-indexer's group is untouched; the api still reads
Postgres). It closes the gap §2c-quinquies leaves: the version each action belongs to.

Key: (proposal, version-stamp block), the block being `meta.block_number` of the event, equal to
`proposal_versions.version_created_at_block` (unique per proposal). The ordinal `proposal_version` is not stored
(storage assigns `current_version + 1`, which an event does not carry); a reader ranks the blocks of a proposal. The gate
checks that rank against Postgres.

Columns: voting_mode (`Fast`/`Slow`), start_time, end_time, quorum, partial, universal, flat, created_at, and only when
present execute_by (the event's 0 is "no deadline") and name (kg-indexer's `derive_proposal_name`; none for an event
without actions). Not stored: the ordinal; `threshold` (legacy copy of flat for Fast, partial for Slow); `yes_count`,
`no_count`, `abstain_count` (kg-indexer's tally worker writes them; geo-db derives them from the proposal-vote records).

Escalation: a fast-to-slow escalation (`PROPOSAL_SETTINGS_UPDATED`) rewrites the current version's settings in place in
Postgres, and the event does not say which version. The same consumer writes it as its own immutable record keyed
(proposal, block of the event), holding the eight settings the event set (execute_by absent when the event's is 0). The
version it hit is resolved at READ time: the proposal's version with the greatest block at or before the escalation's block;
the latest escalation of a version (greatest block, then record id) supplies all eight settings. An escalation with no
version at or before its block is an orphan (kg-indexer did nothing). Because the record depends on the event alone, a
replay is a no-op and converges, including after the backfill, which carries the escalated values in the version records.
There is no escalation backfill (Postgres keeps no history of the event), so an escalation older than the topic's 7 days
is represented only by the escalated values in the backfilled version. Two events in one block cannot be ordered: an
escalation in the block that creates a version is taken to follow it, and two in one block resolve by record id.

Activation order, each step only after the one before it is live:

1. geo-db serve and init container on 9d97069a78 or later (`put`); a feeder image that carries this path.
2. Kafka ACL: consume on the group `geodb-feeder-proposal-versions-keyed-v1-<env>` (the topic is already granted), and
   describe on every feeder group for the backfill Job's empty-group check. Without them the consumer fails to start
   and `geodb_feeder_consumer_start_failed{consumer="proposal_versions"}` goes to 1.
3. Required: the backfill Job (`geodb/k8s/v2/geodb-proposal-versions-backfill-job.yaml`), feeder scaled to 0, applied
   as in §2c-quater step 4. It reads `proposal_versions` READ ONLY in keyset pages and is rerunnable.
   `space.governance` keeps 7 days, so every older version comes from this snapshot.
4. `GEODB_RECORD_KEYS: "1"` and `GEODB_PROPOSAL_VERSIONS: "1"` in the feeder manifest, then scale it back to 1.
5. The gate, before any reader depends on the records: `bun src/proposalVersionsGate.ts <postgres.tsv> <dump dir>`
   (`geodb-feeder/src/proposalVersionsGate.ts`; its header lists the `\copy` columns and the `pv-<name>.tsv` and `pe-<name>.tsv`
   dumps; the escalation dumps overlay the versions before the compare).
   It exits non-zero on a Postgres-only key, a value difference or an ordinal that is not the block's rank; geo-db-only
   keys and orphan escalations are reported, not failed.

Rollback: unset `GEODB_PROPOSAL_VERSIONS`. The records stay in the Space, unread; nothing reads them yet.

Proposer and owning Space (`GEODB_PROPOSAL_VERSION_PROPOSER_SPACE`, default off, shipped as "0" in the feeder manifest and
the backfill Job): when on, each version record also gets the `proposer` and `space` references (`proposed_by`,
`space_id`), so the notification-indexer twin can compare values instead of only existence. Order: rerun the backfill Job
with the flag "1" (it is idempotent and adds the references to records already written; it fails a row whose proposal
lacks a proposer or space), then set the flag "1" on the feeder. The Job writes the proposal-level proposer to every
version of a proposal, while the feeder writes the event's own proposer. Until the flag is on the twin reports
`values_not_stored` as Unsupported, not as a mismatch.

Run record, testnet, 2026-11-12: Job `geodb-proposal-versions-backfill` ran 21:10:47Z to 21:38:57Z (28 min) and is
`Complete` 1/1 (read-only check; its pod outlives the Job for `ttlSecondsAfterFinished`, 7 days). Final log line:
`proposal_versions backfill done` rows 54,342, applied 54,342, deadLetter 0, seconds 1669. Images: container
`geodb-feeder:0c1fa882`, init container `geodb:67b6974a5e`. Env it ran with, beyond the checked-in manifest's: `GEODB_RECORD_KEYS=1`,
`GEODB_PROPOSAL_VERSIONS=1` (both required, the Job refuses otherwise), `GEODB_PROPOSAL_VERSION_PROPOSER_SPACE=1` (the manifest
ships "0") and `BACKFILL_KEYED_RESET_CONSUMER=1` (the log shows `backfill gate` = `reset`, the consumer already had offsets). The
live feeder (`geodb-feeder:bdada8fb`) has `GEODB_PROPOSAL_VERSIONS=1` and `GEODB_PROPOSAL_VERSION_PROPOSER_SPACE=1`.

Safe re-run: it is idempotent. Every row is written to the same record ids (`keyedBackfillJob.ts` header; the key is
(proposal, version-stamp block)), Postgres is read in a READ ONLY transaction, and the escalation records converge on replay. With
`geodb-feeder` scaled to 0, delete the finished Job, then apply the manifest with the image and geodb tags filled in as in its
header and `BACKFILL_KEYED_RESET_CONSUMER: "1"` added (without it the Job refuses once the consumer has offsets; with it the
consumer replays the retained topic from earliest on its next start, which is a no-op for the same reason):
`$K delete job geodb-proposal-versions-backfill && sed -e "s|geodb-feeder:latest|geodb-feeder:$TAG|" -e "s|geodb:GEODB_TAG|geodb:$GEODB_TAG|" geodb/k8s/v2/geodb-proposal-versions-backfill-job.yaml | $K apply -f -`
Before applying, edit a copy of the manifest so `GEODB_PROPOSAL_VERSION_PROPOSER_SPACE` is "1" (the feeder's value) and add the reset env.

### 2c-novies. Keyed proposal status facts (GEODB_PROPOSAL_STATUS)

Read this first: **gaia stores no proposal status, so this does not mirror one.** `proposals` has no status column. The
api computes "proposed", "executable", "rejected" and the rest on every read (`api/src/proposals/status.ts`
`computeProposalStatus`, and the SQL twins `sqlIsProposed`, `sqlIsExecutable`, `sqlIsRejected` in
`api/src/proposals/queries.ts`) from the votes, the settings snapshot, `executed_at`, `unexecutable_at` and the current
time. Most of those transitions have no event: a voting window closes, a grace period lapses. A status column in geo-db
would be stale the moment it was written, so the transitions do not belong in the feeder.

What the feeder can mirror are the two stored inputs, and `GEODB_PROPOSAL_STATUS` (default off; takes effect only with
`GEODB_RECORD_KEYS`) does exactly that, as natural-key records in the `governance` system Space
(`geodb-feeder/src/proposalStatusKeyed.ts`; the pinned `proposalStatus` kind), one per proposal, keyed by the proposal:

- `executed_at`: event-written. `PROPOSAL_EXECUTED` on `<env>.space.governance` becomes
  `UPDATE proposals SET executed_at = <block time>` in kg-indexer; the feeder consumes it on its own group,
  `geodb-feeder-proposal-status-keyed-v1-<env>`, and `put`s it (a second event replaces the first, as the UPDATE does).
  Every other event counts as `ignored`.
- `unexecutable_at`: **no event.** It is set by an operator-run script,
  `proposal-executor/src/backfill-unexecutable.ts` (dry run by default, an on-chain `latestProposalVersion == 0`
  check). The consumer cannot carry it; only the backfill does, reading Postgres. A value set after the backfill reaches
  geo-db only on a rerun (below), until that script publishes an event, a change in `proposal-executor`.

Where the computed status belongs: a function over these records, the votes (`proposal_votes`, §2c-quater), the
settings (`space_voting_settings`, §2c-septies) and `now`, evaluated at read time, or a derived store class
refreshed on the clock (the GAP-9 materialized-view question). It is not a stored column, and it needs a reader,
which does not exist yet. The gate below checks only the stored facts.

Activation order, each step only after the one before it is live:

1. geo-db serve and init container on 9d97069a78 or later (`put`); a feeder image that carries this path.
2. Kafka ACL: consume on the group `geodb-feeder-proposal-status-keyed-v1-<env>` (the topic is already granted), and
   describe on every feeder group for the backfill Job's empty-group check. Without them the consumer fails to start and
   `geodb_feeder_consumer_start_failed{consumer="proposal_status"}` goes to 1.
3. Required: the backfill Job (`geodb/k8s/v2/geodb-proposal-status-backfill-job.yaml`), feeder scaled to 0, applied as in
   §2c-quater step 4. It reads `proposals` READ ONLY, only rows with `executed_at` or `unexecutable_at` set, and is
   rerunnable. `space.governance` keeps 7 days, so almost every row comes from this snapshot.
4. `GEODB_RECORD_KEYS: "1"` and `GEODB_PROPOSAL_STATUS: "1"` in the feeder manifest, then scale it back to 1.
5. The gate, before any reader depends on the records: `bun src/proposalStatusGate.ts <postgres.tsv> <dump dir>`
   (`geodb-feeder/src/proposalStatusGate.ts`; its header lists the `\copy` columns and the `ps-<name>.tsv` dumps). It
   exits non-zero on a Postgres-only key or a value difference; geo-db-only keys are reported, not failed.

Carrying a later `unexecutable_at`: after an operator runs the unexecutable script, rerun the Job. Once the consumer has
offsets the Job refuses unless `BACKFILL_KEYED_RESET_CONSUMER` is `"1"` (which deletes the consumer's offsets, so it replays
the retained 7 days from earliest on its next start: safe here, because a replayed PROPOSAL_EXECUTED carries the
same value Postgres holds and writes the same ids).

Drift in either direction is to be investigated, never read as a bug in either side: the UPDATE matches no row for a
proposal Postgres does not hold yet, and kg-indexer drops a whole block on a permanent failure.

Rollback: unset `GEODB_PROPOSAL_STATUS`. The records stay in the Space, unread; nothing reads them yet.

### 2c-decies. Keyed ranks (GEODB_RANKS)

`GEODB_RANKS` (default off; takes effect only with `GEODB_RECORD_KEYS`) mirrors the three tables ranking-indexer folds
out of `knowledge.edits` into the `ranks` schema (`ranking_blocks`, `rankings`, `ranking_items`; api migrations 0061 and
0068) as natural-key records, one per primary key (`geodb-feeder/src/ranksKeyed.ts`; the pinned `rankingBlock`,
`ranking` and `rankingItem` kinds). They live in the `votes` system Space, so no fourth system Space is founded. The
consumer is its own group on `<env>.knowledge.edits`, `geodb-feeder-ranks-keyed-v1-<env>`; the edits consumer's group and
ranking-indexer's are untouched, and the feeder's Kafka user already consumes the topic.

How the fold maps (ranking-indexer's, replayed through `detectRanks`):

- Blocks and rankings: each column is a mutable `put`, the value in the statement id, so a replay writes the same ids
  and is a no-op, and A then B then A ends on A. A value an edit does not carry is never written and never cleared.
- Items: a ranking edit replaces the ranking's items as a whole. geo-db has no read-before-write, so every item carries
  a `generation` (the edit's block number; 0 for the backfill) and a reader takes, per ranking, only the items at the
  ranking's maximum generation. Replaying the stream from the start converges on the same state; the stream supersedes
  the backfill.
- Not mirrored: `ranking_scores`, and the `RANK_POSITION` projection. `author_address` is carried by the backfill only.

Differences from Postgres, to be known before reading the records:

- Two edits in the same block for one ranking have the same generation, so their items are unioned (Postgres keeps the
  later). A missing block number in the edit metadata gives generation 0.
- A `RANK_BLOCK` link writes the ranking's `block` column even when the ranking is created in another edit.
- A value absent from an edit is not cleared; Postgres overwrites it with NULL.
- An item without `to_space` is skipped, as ranking-indexer skips it.

Activation order, each step only after the one before it is live:

1. geo-db serve and init container on 9d97069a78 or later (`put`); a feeder image that carries this path.
2. Kafka ACL: consume on the group `geodb-feeder-ranks-keyed-v1-<env>` (the topic is already granted), and describe on
   every feeder group for the backfill Job's empty-group check. Without them the consumer fails to start and
   `geodb_feeder_consumer_start_failed{consumer="ranks"}` goes to 1.
3. Required: the backfill Job (`geodb/k8s/v2/geodb-ranks-backfill-job.yaml`), feeder scaled to 0, applied as in
   §2c-quater step 4. It reads the three tables READ ONLY and is rerunnable. `knowledge.edits` retains a bounded window,
   so older rankings come only from this snapshot.
4. `GEODB_RECORD_KEYS: "1"` and `GEODB_RANKS: "1"` in the feeder manifest, then scale it back to 1.
5. The gate, once per table, before any reader depends on the records:
   `bun src/ranksGate.ts <blocks|rankings|items> <postgres.tsv> <dump dir>` (`geodb-feeder/src/ranksGate.ts`; its header
   lists the `\copy` columns and the `rb-`, `rk-` and `ri-` dumps). It exits non-zero on a Postgres-only key or a value
   difference; geo-db-only keys (items of a superseded generation) are reported, not failed.

A rerun of the Job once the consumer has offsets refuses unless `BACKFILL_KEYED_RESET_CONSUMER` is `"1"` (which deletes
the consumer's offsets, so it replays the retained window from earliest on its next start; safe, the replay writes the
same ids).

Rollback: unset `GEODB_RANKS`. The records stay in the Space, unread; nothing reads them yet.

### 2c-duodecies. Keyed edit meta (GEODB_EDIT_META)

`GEODB_EDIT_META` (default off; takes effect only with `GEODB_RECORD_KEYS`) mirrors `edit_versions.block_number`,
`sequence` and `name` as one natural-key record per edit in the `governance` system Space
(`geodb-feeder/src/editMetaKeyed.ts`; the pinned `editMeta` kind). It is its own consumer group on `<env>.knowledge.edits`
(`geodb-feeder-edit-meta-keyed-v1-<env>`, override `KAFKA_EDIT_META_GROUP_ID`), which needs the same Kafka ACL as the edits
consumer's group, and reads the envelope only. An edit with no `meta` writes no record, as kg-indexer writes no row. Design:
geo-db plan 10.22 section 22.

Check: `gaia_api_edit_meta_shadow_total{result}` with `GEODB_EDIT_META_SHADOW=on` on the api once the consumer has caught up.

The versions list's other fields: `GEODB_VERSIONS_SHADOW` compares count, order, author and, with `GEODB_ENTITY_TIMES` on the feeder, the page's two ends' `createdAt` against the entity times (`gaia_api_versions_shadow_mismatch_total{field="newest_time"|"oldest_time"}`, `gaia_api_versions_shadow_times_total{result}`). Nothing is served from geo-db.

Rollback: unset `GEODB_EDIT_META`. The records stay in the Space, unread; nothing reads them yet.

### 2c-undecies. Keyed space topics (GEODB_SPACE_TOPICS)

`GEODB_SPACE_TOPICS` (default off; takes effect only with `GEODB_RECORD_KEYS`) mirrors `spaces.topic_id`, the column
kg-indexer sets from `<env>.space.topics`, as one natural-key record per Space in the `governance` system Space
(`geodb-feeder/src/spaceTopicsKeyed.ts`; the pinned `spaceTopic` kind). The consumer is its own group on
`<env>.space.topics`, `geodb-feeder-space-topics-keyed-v1-<env>`; kg-indexer's group is untouched.

How the fold maps: `TOPIC_DECLARED` (or no `event-type` header, as kg-indexer reads it) is a `put` of the topic
reference, the topic in the statement id, so a new topic replaces the old one, a replay is a no-op and A then B then A
ends on A. `TOPIC_REMOVED` closes that topic's statement, so it clears the column only when the removed topic is the
current one, as `clear_space_topic` does. An id that is not 16 bytes is dead-lettered.

`spaces.address` is its own consumer (§2c-duodecies). A topic event for a Space Postgres lacks is written anyway
(kg-indexer's UPDATE would match no row).

Activation order, each step only after the one before it is live:

1. geo-db serve and init container on 9d97069a78 or later (`put`); a feeder image that carries this path.
2. Kafka ACL: consume on the group `geodb-feeder-space-topics-keyed-v1-<env>` and read on `<env>.space.topics`, and
   describe on every feeder group for the backfill Job's empty-group check. Without them the consumer fails to start and
   `geodb_feeder_consumer_start_failed{consumer="space_topics"}` goes to 1.
3. Required: the backfill Job (`geodb/k8s/v2/geodb-space-topics-backfill-job.yaml`), feeder scaled to 0, applied as in
   §2c-quater step 4. It reads `spaces WHERE topic_id IS NOT NULL` READ ONLY and is rerunnable.
4. `GEODB_RECORD_KEYS: "1"` and `GEODB_SPACE_TOPICS: "1"` in the feeder manifest, then scale it back to 1.
5. The gate, before any reader depends on the records: `bun src/spaceTopicsGate.ts <postgres.tsv> <dump dir>`
   (`geodb-feeder/src/spaceTopicsGate.ts`; its header lists the `\copy` columns and the `st-space.tsv` and
   `st-topic.tsv` dumps). It exits non-zero on a Postgres-only key or a value difference; geo-db-only keys (a removed
   topic's record, or a Space Postgres lacks) are reported, not failed.

A rerun of the Job once the consumer has offsets refuses unless `BACKFILL_KEYED_RESET_CONSUMER` is `"1"`.

Rollback: unset `GEODB_SPACE_TOPICS`. The records stay in the Space, unread; nothing reads them yet.

### 2c-duodecies. Keyed space addresses (GEODB_SPACE_ADDRESSES)

`GEODB_SPACE_ADDRESSES` (default off; takes effect only with `GEODB_RECORD_KEYS`) mirrors `spaces.address` as one
natural-key record per Space in the `governance` system Space (`geodb-feeder/src/spaceAddressesKeyed.ts`; the pinned
`spaceAddress` kind). The consumer is its own group on `<env>.space.creations`,
`geodb-feeder-space-addresses-keyed-v1-<env>`, a NEW group (the Kafka ACL must allow it); kg-indexer's and the Space
entities consumer's groups are untouched.

How the fold maps: `SPACE_ADDRESS_UPDATED` is a `put` of `0x` plus the lowercase hex of the 20-byte address, as
`update_space_address` writes it. A `HermesCreateSpace` (no `event-type` header) is a `put` of the EIP-55 checksummed
address of its `eoa_space.owner` or `default_dao_space.address`, as `handle_create_space` inserts it. The address is in
the statement id, so a new address replaces the old one, a replay is a no-op and A then B then A ends on A. A message
that is malformed, has no payload or an address that is not 20 bytes is dead-lettered, as kg-indexer errors on it.

Differences from Postgres, none of which the gate fails on except the first:
- A create is `ON CONFLICT DO NOTHING` in Postgres; a keyed write cannot read, so a second create for the same Space
  would overwrite an address an update set. kg-indexer emits one create per Space; the gate would show a mismatch.
- An update for a Space Postgres never saw created is written anyway (Postgres updates no row). Reported by the gate as
  geo-db-only.
- Casing follows the path, as in Postgres: checksummed from a create, lowercase from an update.

Activation order, each step only after the one before it is live:

1. geo-db serve and init container on 9d97069a78 or later (`put`); a feeder image that carries this path.
2. Kafka ACL: consume on the group `geodb-feeder-space-addresses-keyed-v1-<env>` and read on `<env>.space.creations`.
   Without them the consumer fails to start and `geodb_feeder_consumer_start_failed{consumer="space_addresses"}` goes to 1.
3. Required: the backfill Job (`geodb/k8s/v2/geodb-space-addresses-backfill-job.yaml`), feeder scaled to 0, applied as in
   §2c-quater step 4. It reads `spaces WHERE address IS NOT NULL` READ ONLY and is rerunnable.
4. `GEODB_RECORD_KEYS: "1"` and `GEODB_SPACE_ADDRESSES: "1"` in the feeder manifest, then scale it back to 1.
5. The gate: `bun src/spaceAddressesGate.ts <postgres.tsv> <dump dir>` (`geodb-feeder/src/spaceAddressesGate.ts`; its header
   lists the `\copy` columns and the `sa-space.tsv` and `sa-address.tsv` dumps).

A rerun of the Job once the consumer has offsets refuses unless `BACKFILL_KEYED_RESET_CONSUMER` is `"1"`.

Rollback: unset `GEODB_SPACE_ADDRESSES`. The records stay in the Space, unread; nothing reads them yet.

**Reverse index (`GEODB_SPACE_BY_ADDRESS`, default off; needs `GEODB_SPACE_ADDRESSES`).** Beside each address record the
consumer also writes a `spaceByAddress` record keyed by the LOWERCASE address text, one column referencing the Space (the
gateway's `spaces(filter: {address})` reads it, then checks the Space's own address record, because an address change leaves
the old address's record behind). Activation: run the space-addresses backfill Job with `GEODB_SPACE_BY_ADDRESS=1` and the
feeder scaled to 0 (it rewrites every address record and writes the index), then set the flag on the feeder. Turning the flag
on without that backfill indexes only new events; a missing index record makes the gateway decline `empty`, never answer wrong.
Design: geo-db plan 22 note GEODB-SPACE-READ-SLICE-2. The gate does not cover the index yet.

### 2f. Derived score tables (GEODB_DERIVED_MIRROR)

Shadow only, nothing reads these rows. With `GEODB_DERIVED_MIRROR=1` (default off) the score writers copy the rows they
write into geo-db's derived class (last-write-wins, no history) after their Postgres write commits. Postgres stays the
source of truth: a geo-db error is counted (`geodb_derived_mirror_errors_total{table}`) and logged, never returned, a
call is bounded by `GEODB_DERIVED_BUDGET_MS` (default 5000), and after a failure the pipe is not respawned for 2 s.
Rows not sent are held in memory and re-sent; see 2f-backlog and 2f-dropped.

| writer | tables mirrored (collection) |
| -- | -- |
| `vote-indexer` (vote batches, `comment_sweep`, `new_entity_sweep`) | `entity_type_ranking` (0), `entity_topic_ranking` (1) |
| `ranking-indexer` (`replace_ranking_scores`) | `ranks.ranking_scores` (11) |

Both need `geodb-client` in the image (the init-container pattern of hermes, `hermes/k8s/v2/hermes-pipeline.yaml`),
`GEODB_KEY_PATH`, `GEODB_BINDING_PATH` and `GEODB_CLIENT_BIN`, and a serve opened with `derived_rows_max` above 0
(144 B a row resident). The key's binding line must grant `derived=0,1,2,3,4,5,11,12,13`; the hermes key grants only collection 10, so
this is a new key and binding (not minted). Not mirrored: `entity_ranking_scores` (48.9M rows, over the resident class),
trending and agenda listings.

`global_scores` (2), `local_scores` (3) and `space_scores` (4), written by the Python scoring cronjob
(`scoring-service/cronjob`), are mirrored behind `GEODB_DERIVED_MIRROR` in that cronjob (#1169, default `"0"`). It
rewrites every row each run (upserts, no deletes), after its Postgres commit. It uses the shared `geodb-scores-key`
(binding `derived=0,1,2,3,4,5,11,12,13`, see §2f-scores). **Sizing warning:** count `local_scores` (one row per
entity perspective) and add it to the other mirrored tables against `derived_rows_max` (4194304 since Stage A (#1182), was 2097152; 144 B a row
resident) before the flag goes on; a full rewrite past the cap is refused. Raise `GEODB_DERIVED_BUDGET_MS` and set
`GEODB_DERIVED_BATCH=1` for the full rewrite.

The SQL function `refresh_entity_ranking_scores` writes the type and topic tables itself, so the vote-indexer reads the
rows for the touched entity ids before and after the call and sends the difference (changed or new rows as puts, keys
that left as deletes). By default the pipe takes one row a line and fsyncs each, which suits incremental writes. For
a backfill set `GEODB_DERIVED_BATCH=1`: rows go 256 a request (`putn` / `deleten`, geo-db 14 V11), one fsync per
request. It needs a `geodb-client` that has those verbs (an older one answers the head with a refusal and desyncs the
pipe), so bump the image before turning it on.

Type ranking gate: `geodb-feeder/src/typeRankingGate.ts <postgres.tsv> <scan.tsv>` diffs `entity_type_ranking` against
`geodb-client derived scan 0 0x<type uuid hex> --first 512 --pages 100000` per type; the inputs and the classification
are in that file's header. Rows for entities not refreshed since the flag went on show as Postgres-only until their
next refresh, so run `refresh_ranking_scores_for` over the entity set after turning the flag on.


### 2f-order. Enable order for the derived mirrors (Stage A is live)

Plan 14 §10. Stage A (`geodb.yaml`, #1182, live: `derived_rows_max = 4194304`, serve request 5Gi, limit 7Gi; 144 B a row, ~604 MB)
holds the 2.86M rows counted on 11-06 (collections 0, 1, 8, 9, 10, 11). The full set with collections 2, 3 and 4 is 6.80M and does
not fit it: that is Stage B (`derived_rows_max = 8388608`, serve 6Gi/8Gi, one more restart and its own node-headroom check; the node
had 13.65 GiB allocatable and 11.1 GiB requested on 11-06 with Stage A in; Stage B's +1 GiB request would make it about 12.2 GiB
(89%), which fits but is tight, so re-check before rolling).

Turn the mirrors on one at a time, one flag per PR, each after the serve roll that carries its binding, checking
`geodb_derived_rows` against `geodb_derived_rows_max` between steps:
1. account_weights (§2f-weights, collection 5): one row per voting account, small.
2. account_exclusions (§2f-exclusions, collection 12): smaller still.
3. the scores (§2f-scores, collections 2, 3, 4). Count first: `global_scores` and `space_scores` are small, **`local_scores` is
   about 3.9M rows (one per entity perspective) and does not fit Stage A with the 2.86M already held: it waits for Stage B.** The
   scoring cronjob's `GEODB_DERIVED_MIRROR` mirrors all three tables unless `GEODB_DERIVED_MIRROR_TABLES` narrows it, and a
   full rewrite past the cap is refused partway, so keep the flag `"0"` until the counts show it fits. Under Stage A set
   `GEODB_DERIVED_MIRROR_TABLES=global_scores,space_scores` (the two small tables) together with `GEODB_DERIVED_MIRROR=1`;
   leave `local_scores` out until Stage B, then drop the variable (unset or empty means all three; a name that is not one
   of the three is ignored with a warning, and a value with no valid name mirrors nothing).

### 2f-private. Per-user collections 27, 28, 29 (mirror and private switch in the manifests; enable order below)

Three collections hold one person's private data: 27 `external_interest_signals` (`not_interested_sync`), 28
`user_topic_signals` (`topic_interest` sweep and refit) and 29 `feed_user_seen_daily` (`feed_signals_sync`). Until
geo-db restricts who may read a derived collection (plan 14 V5/V12), any authenticated session can read any of them, so
each mirror needs two switches: `GEODB_DERIVED_MIRROR` and `GEODB_DERIVED_MIRROR_PRIVATE` (`1` or `true`). The shared flag
alone never copies a personal row. Sizes measured 2026-11-06: 0, 32,252 and 10,313 rows (about 6 MB resident together).
Collection 27 is empty today; the others are the whole load.

Order. Do each step, check it, then the next. Never swap steps 2 and 4.
1. **Serve grant.** Roll geo-db serve on an image that has collections 27, 28 and 29 (geo-db final e71d8d4bbf or later),
   and mint the feeder key's binding with `derived=...,27,28,29` added. Check `geodb_derived_rows_max` has room for the
   extra ~43k rows (Stage A holds 4,194,304). Older serve builds do not refuse these writes (nothing on the wire consults
   the registry), so the roll comes first only so the rows are served by the build that knows their layout.
2. **READ-RESTRICT.** The engine's read restriction for per-user collections (W-GP's item; the grant is named
   `derived_read=<collections>` in the current proposal, which W-GP may rename) is landed, rolled, and checked: a session
   without the read grant gets a refusal on `derived_get` / `derived_scan` of 27, 28 and 29, and the readers' keys carry it.
3. **MIRROR on.** Set `GEODB_DERIVED_MIRROR=1` (with `GEODB_KEY_PATH`, `GEODB_BINDING_PATH`, `GEODB_CLIENT_BIN`) on the
   three cronjobs. With `_PRIVATE` still off this changes nothing for 27, 28 and 29. It starts the non-private mirrors.
4. **`_PRIVATE` on.** Set `GEODB_DERIVED_MIRROR_PRIVATE=1` on `not_interested_sync`, `topic_interest` (sweep and refit) and
   `feed_signals_sync`. The first run after it puts every row; collection 28 fills fully only after the nightly refit
   (the sweep puts just the last 10 minutes), so run `topic_interest refit` once by hand if you cannot wait.
5. **Check.** `geodb_derived_rows` rose by about the counts above; `geodb_derived_mirror_errors_total` for
   `external_interest_signals`, `user_topic_signals` and `feed_user_seen_daily` stays 0. Compare a user's group scan with
   Postgres for one id. Collection 29's retention prune and window replace are mirrored as deletes by the identity diff, so
   after a run the row count in geo-db equals `count(*)` of the table.

State in the manifests: steps 1 and 2 are done (serve a476ea1115 carries `derived_restricted = 27,28,29` and the scores
key's `derived=` to 29, geo-db 9b871ed4e4). `not-interested-sync` and the `topic_interest` sweep gained the geodb-client
wiring (init container, scores key, binding) and set `GEODB_DERIVED_MIRROR=1` and `GEODB_DERIVED_MIRROR_PRIVATE=1`; the
`topic_interest` refit and `feed-signals-sync` already had the shared flag and gained `_PRIVATE=1`. Merging and the
`deploy-v2` that applies these CronJobs is steps 3 and 4 in one move. If the restriction is not live, set the four
`_PRIVATE` values back to `"0"` before applying: the shared flag alone copies no personal row.

Rollback: unset `_PRIVATE` first (stops the personal copies), then the shared flag. Rows already copied stay until a
`derived_clear` of the collection (a clear can take a group, which is the per-user erasure path).

### 2f-reconcile. Stale rows in collection 28 (one-shot reconcile Job)

Before gaia#1501, `not_interested_sync`'s delete-and-reinsert of a user's `user_topic_signals` rows was never mirrored, and the
sweep and the refit only delete identities that were in their own prior, so a row Postgres dropped stayed in geo-db and inflated
that user's private `weights`. #1501 stops new ones; `user_topic_signals_reconcile` removes the old ones. For every user (every
id in `user_topic_signals` plus every Personal space) it scans the user's group in collection 28, compares it with Postgres,
and plans a delete for each key only geo-db holds and a put for each row geo-db lacks or holds with another score or value.
A key that is not a 33-byte collection 28 key is left alone. Counts and kinds are logged, never an id. A user in geo-db who is
in neither id list is not found (a deleted account is the erasure path's job).

Run it as a Job, the same way as the snapshot Job (`ranking-indexer/k8s/v2/user-topic-signals-reconcile-job.yaml`, by hand,
not part of any deploy, same init containers, scores key and `GEODB_*` wiring as `private-mirror-snapshot-job.yaml`):

1. Needs a ranking-indexer image that contains the binary (the Dockerfile copies it) and the `_PRIVATE` switch on.
2. Dry run (the manifest's default, no write possible): `sed -e "s|ranking-indexer:IMAGE_TAG|ranking-indexer:<tag>|" ranking-indexer/k8s/v2/user-topic-signals-reconcile-job.yaml | kubectl apply -f -`,
   then `kubectl -n gaia logs -f job/ranking-indexer-signals-reconcile`. Read the `reconcile: counts` line: `delete_stale` is the
   rows to remove, `put_missing` and `put_drifted` the rows to write, `partial_groups` users with over 8,192 rows (not fully judged).
   Exit 0 means nothing to change, 2 means it found changes, 1 means it could not read.
3. Apply: delete the finished Job, change the container args to `["--apply"]`, apply again. It plans the whole table first and
   refuses (exit 1) if it would delete over 20% of geo-db's rows, Postgres returned nothing, or it changes over 200,000 rows
   (`--max-delete-fraction`, `--max-changes`; `--allow-mass-change` overrides). Then it walks again, per page scanning geo-db
   before reading Postgres, and applies each page at once. Last write wins, so re-running is safe after any stop.
4. Verify: delete the Job and run the dry run again. It must exit 0 with `delete_stale=0`. Deletes are not individually
   acknowledged by the pipe, so this re-run is the check.

### 2f-reconcile-topics. Stale and missing rows in collection 1 (one-shot reconcile Job)

Collection 1 (`entity_topic_ranking`) drifted from Postgres. Keys Postgres dropped before gaia#1368 mirrored the reconcile's
deletes (a removed Debate tag) stayed in geo-db, and rows the mirror missed were never put; the shadow's type counts mismatch is
that drift (W-ZDMJ, 12-11: 3 sampled topics, 147 stale keys and 26 missing rows). `feed_signals_sync` and
`agenda_listings_refresh` re-score entities and rewrite their `entity_topic_ranking` rows in SQL; they now read those entities'
rows before and after and mirror the change into collection 1 (`topic_ranking_mirror::touched_before` / `mirror_touched`, the
same entity sets as their collection 21 mirror), so no new drift arrives from them. The old drift needs
`entity_topic_ranking_reconcile`: for every topic with rows in Postgres it scans the topic's group in collection 1, plans a delete
for each key only geo-db holds and a put for each row it lacks or holds with another score. A key that is not a 48-byte key of that
topic is left alone. Counts only are logged, never an id. A topic Postgres has no rows for at all is not found.

Run it as a Job, by hand, not part of any deploy (`ranking-indexer/k8s/v2/entity-topic-ranking-reconcile-job.yaml`, same init
containers, scores key and `GEODB_*` wiring as the signals reconcile Job above):

1. Needs a ranking-indexer image that contains the binary (the Dockerfile copies it).
2. Dry run (the manifest's default, no write possible): `sed -e "s|ranking-indexer:IMAGE_TAG|ranking-indexer:<tag>|" ranking-indexer/k8s/v2/entity-topic-ranking-reconcile-job.yaml | kubectl apply -f -`,
   then `kubectl -n gaia logs -f job/ranking-indexer-topic-reconcile`. Read the `reconcile: counts` line: `delete_stale` is the
   keys to remove, `put_missing` and `put_drifted` the rows to write, `partial_topics` topics with over 8,192 rows (not fully judged).
   Exit 0 means nothing to change, 2 means it found changes, 1 means it could not read. It reads at most `--topics-per-s` (5) topics
   a second.
3. Apply: delete the finished Job, change the container args to `["--apply", "--expect-max", "<N>", "--topics-per-s", "5"]` with N
   a little above the dry run's `put_missing + put_drifted + delete_stale` (`--apply` without `--expect-max` is refused). It plans
   the whole table first and refuses (exit 1) if the plan changes more than N rows, Postgres returned nothing, or it deletes over 20%
   of geo-db's rows (`--max-delete-fraction`). Then it walks again, per page scanning geo-db before reading Postgres, applies each
   page at once and stops if the running total passes N. Last write wins, so re-running is safe after any stop.
4. Verify: delete the Job and run the dry run again. It must exit 0 with `delete_stale=0`. Deletes are not individually
   acknowledged by the pipe, so this re-run is the check; a few rows from writes in flight are expected, a repeat of the same
   count is not.

Scoping to a few topics: `--topic <uuid>` (repeat it, or comma-separate; full uuids only) makes the bin read only those topics
that have rows in Postgres, so a check costs a few scans instead of the ~1.48M-row walk. Container args for a scoped dry run:
`["--topic", "<uuid>,<uuid>", "--topics-per-s", "5"]`. A scoped dry run also prints, on stdout, the key it would change as
`topic=<uuid> put_missing|put_drifted|delete_stale type=<uuid> entity=<uuid>`, at most 200 lines, then
`keys not listed (over 200 lines): N`. A full dry run and `--apply` print counts only. The rails apply to the topics read in that
run: with `--apply`, `--expect-max` bounds the changes to those topics and the 20% delete refusal compares against geo-db's rows
in those topics only. A scoped `--apply` is the same command plus `--apply --expect-max N`.

### 2f-state-and-loud. Watermark collections 6 and 7, the collection 11 backfill, and loud mirror failures

- **Collections 6 `interest_sweep_state` and 7 `trending_refresh_state`** are one-row watermarks written inside plpgsql
  functions. `topic_interest sweep` reads the row back after each run and puts it (6, key `incremental`, value `last_run_at`
  as i64 microseconds); `agenda_listings_refresh` does the same for `last_full_pass_on` (7, key `last_full_pass_on`, value
  days since 1970-01-01 as i32). Both sit behind `GEODB_STATE_MIRROR` (manifests `"1"` since #1325), on top of `GEODB_DERIVED_MIRROR`.
  The scores key's binding needs `derived=6,7` (`geodb/supervisor.sh`, applies when geodb-0 restarts); until then the puts
  are refused and now logged at error level.
- **Collection 11** is mirrored only when a block recomputes (`replace_ranking_scores`), so blocks that have not
  recomputed since the flag went on have no rows. `ranking_scores_backfill` (not scheduled) puts the whole of
  `ranks.ranking_scores`; run it once with `ranking-indexer/k8s/v2/ranking-scores-backfill-job.yaml` (by hand, not part
  of any deploy; the header has the apply and log commands). It exits non-zero when a page is not fully acknowledged.
- **A refused or short mirror write is never silent.** `geodb_cursor::derived` logs every call's acknowledged row count
  (`geodb_derived.acknowledged`, info), logs a refusal or pipe failure at error level (`geodb_derived.mirror_failed`), and
  logs and counts a call that got fewer rows acknowledged than asked (`geodb_derived.not_acknowledged`,
  `geodb_derived_mirror_unacknowledged_total{table}`). None of them change a job's exit status. A mirror CronJob's
  `RUST_LOG` must include `geodb_cursor=info`: the lines carry that crate's target, and `ranking_indexer=info` hides them.

### 2f-scores. global_scores / local_scores / space_scores (derived collections 2, 3, 4, GEODB_DERIVED_MIRROR)

Shadow only, nothing reads the rows. The daily 03:00 UTC `scoring-service` CronJob (`scoring-service/cronjob`,
`scoring_data_writer.py`: `_write_global_scores` :89, `_write_local_scores` :112, `_write_space_scores` :146, all upserts
with no deletes) is the only writer of the three tables. With `GEODB_DERIVED_MIRROR=1` (manifest default `"0"`) it rewrites
every row into geo-db after its Postgres commit (`geodb_derived/__init__.py`, #1169): collection 2 group 0 key the 16-byte
entity id; collection 3 group the space id (u128) key entity id then space id (32 bytes); collection 4 group 0 key the
space id; score the table's `score`, no value. A geo-db error is logged, never fails the run.

- Readers (Postgres, unchanged), all inside SQL: `api/src/kg/valueOrderByScorePlugin.ts:14` and `:27` (orderBy LOCAL_SCORE
  and GLOBAL_SCORE subselects), the `entities_ordered_by_score` function (`api/drizzle/0056_entities_ordered_by_score.sql`
  :37/:43/:52/:58, redefined in `0071_vote_kind.sql:121-142`; hidden from GraphQL by `hideProceduresPlugin.ts`), and
  `geodb-feeder/src/replay.ts:64` (`local_scores` top entities per Space). search-indexer gets scores only through Kafka
  (`<ENV>.curation.scores`), not these tables.
- api shadow, `GEODB_SCORES_SHADOW` (manifest `"0"`): the api never serves a row of these tables, so there is no request
  to compare. A background timer (`GEODB_SCORES_SHADOW_INTERVAL_MS`, default 60 s; `_SAMPLE` rows per table, default 20)
  reads rows from Postgres at a random primary-key position (wrapping) and does a derived `get` for each
  (`api/src/geodb/scoresShadow.ts`). `gaia_api_scores_shadow_total{table,result}` (absent until the flag is on): match,
  mismatch (a different score), unsupported (geo-db has no row Postgres has, or the row has a value or another group),
  failed. Expect `unsupported` until the mirror has run once. **Blind spot:** only rows Postgres has are sampled, so a row
  geo-db keeps after Postgres dropped it (the mirror never deletes) is not seen; and a sample is not a full scan.
- api shadow, `GEODB_ENTITIES_BEST_ORDER_SHADOW` (manifest `"0"`, `api/src/geodb/entitiesBestOrderShadow.ts`, twin in
  `api/src/geodb/rankedReads/bestOrder.ts`): the ordered reads `entities_in_best_order` and `entities_ordered_by_score` return a
  page, so what is compared is the id ORDER, ties included. Every `_INTERVAL_MS` (60 s) it builds three pages (`_SAMPLE` ids, 20,
  at most 64): `best_order` (sampled scored ids through the real function, against the twin ordering them by the ranking scores
  geo-db serves, `DerivedScores`), `global_score` (the function's own query, `LIMIT _SAMPLE`, against a scan of collection 2) and
  `local_score` (one random space, against collection 3). `gaia_api_entities_best_order_shadow_total{read,result}` (absent until
  the flag is on): match, mismatch, failed (geo-db side only), reference_timeout (the Postgres reference query hit its statement
  timeout, SQLSTATE 57014) and reference_failed (any other Postgres error). A `local_score` mismatch of kind `ids` is re-read on both
  sides and counted by primary cause in `gaia_api_entities_best_order_shadow_ids_cause_total{read,cause}` (`extra_no_pg_row`,
  `extra_no_entity`, `missing_no_geo_row`, `*_score_drift`, `*_tie_edge`, `other`), with a bounded `ids diff` log line (Space, up to five
  ids a side with both scores, 20 a process). The two score reads run the function's inner query rather than the function, because
  a plpgsql `RETURN QUERY` materialises the whole table (1.8M and 2.1M rows) before any limit. Best-order mismatches are partly
  benign: the SQL reads the stored `entity_ranking_scores` snapshot and geo-db serves the current formula. Not covered: ASC
  (geo-db cannot scan upward), `raw` ordering (no geo-db reader for `votes_count`), unscored entities, duplicates and unknown ids,
  and the 1000-id cap (these are pinned by `__tests__/bestOrder.golden.test.ts` only, from `api/scripts/bestorder/gen_golden.py`).
  Needs wire revision 11 for `best_order`.
- Key: the scoring CronJob now mounts the shared `geodb-scores-key` (was an unminted `geodb-derived-key`); `supervisor.sh`
  grants it `derived=0,1,2,3,4,5,11,12,13`. Collections 2-4 were already registered in geo-db (nothing to land there).
- **Snapshot:** the CronJob's own mirror is bounded by a time budget and swallows short sends, so it is not a backfill.
  `mirror_scores_snapshot` (vote-indexer image, `scoring-service/vote-indexer/src/bin/mirror_scores_snapshot.rs`) reads the
  three tables whole in keyset pages of 256 rows, sends each as one batch request through `put_counted`, retries a short
  page three times and exits non-zero if it still cannot be acknowledged. Order: `space_scores`, `global_scores`,
  `local_scores`; `SCORES_SNAPSHOT_TABLES` narrows it. Row layout is the Python mirror's, so the nightly run and the
  snapshot write the same cells. Run it as a Job from `scoring-service/deployment/v2/scores-snapshot-job.yaml` (applied by
  hand; not in any deploy list). Counts on 2026-11-06 per plan 14: `global_scores` 1,821,435, `local_scores` 2,145,026,
  `space_scores` 1,580 (3,968,041 together). Re-count before running; this file is not a source of live numbers.
- **Enable order:** (1) the Stage B serve restart with `derived_rows_max` 12,582,912 (gaia#1267) and a binding that grants
  `derived=2,3,4` (already in `geodb/supervisor.sh`), check `geodb_derived_rows` against `geodb_derived_rows_max`;
  (2) run the snapshot Job; (3) set the flag `"1"` in `scoring-service/deployment/v2/cronjob.yaml` in its own PR (the nightly
  run then repairs drift; it never deletes); (4) the api shadow flag `GEODB_SCORES_SHADOW`. Rollback: set the flags `"0"`.
- **Nightly mirror volume:** `GEODB_DERIVED_BATCH=1` (256 rows a request, one fsync each) and `GEODB_DERIVED_BUDGET_MS=1200000`
  (per table) are set in the manifest. The unbatched 5 s budget put about 1,000 rows a table a night (about 200 a second) and
  dropped the other 3.6M, so geo-db never caught up. The writer now keeps `public.score_mirror_state` (migration 0120, one row per
  table): `synced` is set false in the Postgres commit and true only after a mirror with no drop and no error. A synced table
  sends only the keys whose score is new or different from what Postgres held before the upsert (diffed in SQL against a temp
  table, numeric equality); an unsynced or missing row sends the whole table. Log lines: `Diffed <table> ... N changed` and
  `geodb_derived table=<t> mode=changed|full|resume puts=N`. Without the table the cronjob still runs and sends everything.
  **Resumable (migration 0121, `score_mirror_state.resume_after`):** the big tables go out in key order and the hex key of the
  last request geo-db answered ok is saved every 15 s and at the end. A run the budget cuts off leaves `synced` false with that key;
  the next run (`mode=resume`) sends the rows past it plus any earlier row whose score changed, so a full fill takes
  ceil(rows / (budget x send rate)) nights and then the changed-only path takes over. A failed request is never recorded. A crash
  before the first save, or a run that sends nothing while a changed row sorts before the old key, starts the table over.
  Without the column the cronjob falls back to the old synced-only behaviour.

- api shadow, `GEODB_RANKING_SCORES_SHADOW` (manifest `"0"`, `api/src/geodb/rankingScoresShadow.ts`): `entity_ranking_scores` against
  the engaged-only overlay in derived collection 21 (plan 10.21 section 9). Every `GEODB_RANKING_SCORES_SHADOW_INTERVAL_MS` (60 s)
  it reads the first `_SAMPLE` (20) overlay rows and looks each up in Postgres, and reads `_SAMPLE` random Postgres rows and `get`s
  each from collection 21. `gaia_api_ranking_scores_shadow_total{result}` (absent until the flag is on): match, mismatch,
  absent_ok (un-engaged, no overlay row), missing (engaged, no overlay row), stale (overlay row for an un-engaged or absent Postgres
  row), unsupported (a value that is not 62 bytes of version 1, the old 48-byte layout), failed. Logs counts only. Turn it on only
  after the overlay writer has run once. The overlay direction reads only the highest-scored page.
  **Un-engaged entities** (`_SHADOW_DEFAULT_SAMPLE`, default 20, at most 64 a pass): it also samples random
  un-engaged Postgres rows beyond the top page, sends each one's card (property and relation counts, created time, largest
  type weight) and the ranking config to geo-db's `DerivedScores` op (`geodb-client derived pipe`, `scoresn`) and compares
  the four scores the feed reads (quality, intrinsic, type weight, ranking).
  `gaia_api_ranking_scores_default_shadow_total{result}`: match, mismatch, engaged (geo-db holds an overlay row), no_card
  (no `entities` row), failed (including a missing config row and a damaged overlay row, which geo-db refuses). A `mismatch` is
  benign when the entity's card changed since its row was last refreshed, since the row is a snapshot; a persistent
  mismatch over entities whose card has not changed is a defect in the default formula. Needs a geo-db with wire revision 11;
  an older node makes every read `failed`. Set `_DEFAULT_SAMPLE` to `0` to turn this half off.

- api shadow, `GEODB_ENTITY_COLUMNS_SHADOW` (manifest `"0"`, `api/src/geodb/entityComputedColumnsShadow.ts`, twin in
  `api/src/geodb/rankedReads/entityColumns.ts`): the GraphQL `Entity` computed columns. Fourteen of the 17 `entities_*` SQL
  functions (agrees, comment_score, commenters, disagrees, downvotes, intrinsic_score, participation_score, quality_score,
  ranking_score, trending_age_credit, trending_score, trending_source, trending_topic_id, upvotes) each read one row of
  `entity_ranking_scores`. Every `_INTERVAL_MS` (60 s) it samples `_SAMPLE` (20, at most 64) entities that have a score row, calls
  the real SQL functions on them, reads the same entities from geo-db's `DerivedScores` (overlay row if engaged, else the default
  from the card and config) and compares column by column: `gaia_api_entity_columns_shadow_total{column,result}` (absent until the
  flag is on): match, mismatch, failed (geo-db side only), reference_timeout (Postgres statement timeout, SQLSTATE 57014) and
  reference_failed (any other Postgres error). A mismatch is benign when the Postgres row is a stale snapshot of a changed card; read
  the rate. `gaia_api_entity_columns_shadow_reason_total{column,reason}` splits each mismatch: `near` (rounding, under 1e-6
  relative), `counts_differ` (an engagement count differs: overlay gap), `card_drift` (intrinsic or ranking score with equal counts: stale
  snapshot) and `unexplained` (alert on this one). The three listing columns (`last_listed_on`, `listed_on_agenda_id`, `trending_topic_listed_on`) are live reads over
  the trending listings: their twin is `rankedReads/trending.ts`, held to the SQL by `GEODB_RANKED_READS_SHADOW`, and geo-db has
  no Postgres-free source for the rows yet, so this shadow does not cover them. An entity with no score row is not sampled (SQL
  gives NULL, geo-db serves a default). The pure mapping is pinned to real plpgsql output by
  `api/scripts/entitycols/gen_golden.py` and `__tests__/entityColumns.golden.test.ts`. Needs wire revision 11.

### 2f-vote-engaged-backfill. Collection 21 backfill (`mirror_entity_scores_snapshot`)

The live collection 21 mirror puts only entities touched after it was enabled, so the roughly 9.5k rows already
engaged in `public.entity_ranking_scores` are absent (the Prometheus row count of `entity_ranking_scores` stays 0
until they are put). The vote-indexer image carries `mirror_entity_scores_snapshot`: keyset pages (2048) of only the
engaged rows by entity id, each sent with an acknowledgement check, three tries per page, exit 1 on an
unacknowledged page. Idempotent. Apply `scoring-service/deployment/v2/entity-scores-snapshot-job.yaml` by hand with
the image tag substituted (the header of the file has the command), watch `kubectl -n gaia logs -f
job/vote-indexer-entity-scores-snapshot` for `entity scores snapshot complete`, then check the collection 21 row
count in Prometheus against the logged `rows_sent`. Delete the Job before a re-run.

### 2f-primer. claim_overlap_samples (derived collection 14, GEODB_DERIVED_MIRROR)

Shadow only, nothing reads the rows. The hourly `ranking-indexer-primer-claims` CronJob (`primer_claims_refresh`) is the only
writer of `public.claim_overlap_samples` (one row a day, never deleted). With `GEODB_DERIVED_MIRROR=1` (manifest default `"0"`)
it reads the whole table after its Postgres work and puts every row (`ranking-indexer/src/primer_mirror.rs`): group 0, key
`sampled_at` as a big-endian i64 of microseconds (8 bytes), score `share` (0.0 when null), value 32 little-endian bytes
(`min_votes`, `min_shared`, `users`, `anchor_set_id` or -1 as i32; `pairs`, `pairs_sharing` as i64). No deletes. Uses the shared
`geodb-scores-key`, whose binding now grants `derived=...,12,13,14,15,16,17,18,19` (`geodb/supervisor.sh`). **Needs serve built with collection 14
registered** (geo-db, after collection 13) and serve restarted for the binding; until then the key's writes are refused and logged.
Rollback: set the flag `"0"`.

Collections 15-19 (`ranking-indexer/src/primer_claims_mirror.rs`) are the rest of the family, written by the same job and flag.
A key is unique in its collection, so each key carries what the group would hold. 15 `anchor_claim_sets`: group 0, key set id
(i32 big-endian), score `effective_from` seconds, value 20 bytes (`effective_from`, `created_at` i64 us; `claim_count` i32; the
`params` jsonb is dropped). 16 `anchor_claim_members`: group set id, key set id then claim id (20 bytes), score minus the rank,
value 28 bytes (`score`, `weighted_voters`, `agree_share` f64; `rank` i32). 17 `primer_claim_stats`: group 0, key claim id,
score the claim's score, value 57 bytes (`voters`, `name_length` i32; `weighted_voters`, `weighted_agree`, `agree_share`,
`information`, `engagement` f64; `computed_at` i64 us; `contested` u8). 18 `primer_claim_topics` and 19 `primer_claim_spaces`:
group the topic or Space id, key that id then the claim id (32 bytes), score the claim's score, empty value; they replace the
`topic_ids` and `space_ids` arrays. Sets and members are only added, so they are put and never deleted. The stats table is
rebuilt each run, so the job reads its membership before the refresh and deletes every claim, (topic, claim) and (Space, claim)
key that left; if that prior read fails the stats mirror is skipped for the run (a delete list without it would be wrong).
**Needs serve built with 14-19 registered** (one batched geo-db landing).

### 2f-weights. account_weights (derived collection 5, GEODB_DERIVED_MIRROR)

Shadow only, nothing reads the rows. The hourly `ranking-indexer-account-weights` CronJob
(`ranking-indexer/src/bin/account_weights_refresh.rs`, `refresh_account_weights()` of migration 0101) is the only writer
of `public.account_weights`. With `GEODB_DERIVED_MIRROR=1` (manifest default `"0"`) it reads the table after the refresh
commits and copies the whole of it into collection 5 (`ranking-indexer/src/account_weights_mirror.rs`): group 0, key the
user id (16 bytes), score the weight, value 28 little-endian bytes (`vote_count` i32, `stance_vote_count` i32,
`first_vote_at` i64 microseconds or `i64::MIN`, `computed_at` i64 microseconds, reason codes u32: 1 excluded, 2
new_account, 4 one_sided; the reasons' `detail` text is not mirrored). Every row is a put (last write wins) and an
account the table held before the refresh and no longer has is a delete. A geo-db error is logged, never fails the Job
(CronJob processes install no metrics recorder, so read the `geodb_derived` warn lines, not counters).

- Reader (Postgres, unchanged): `api/src/pairFit/queries.ts:101` (`readAccounts`, left join) and the plpgsql join at
  `api/drizzle/0101_account_weights.sql:179`. Writer: `0101_account_weights.sql:114` (upsert) and `:136` (delete),
  called from `account_weights_refresh.rs`.
- api shadow, `GEODB_ACCOUNT_WEIGHTS_SHADOW` (manifest `"0"`, `api/k8s/v2/api.yaml`): `/internal/pair-fit` hands the
  `readAccounts` result to `api/src/pairFit/accountWeightsShadow.ts`, which at most every
  `GEODB_ACCOUNT_WEIGHTS_SHADOW_INTERVAL_MS` (10 s) reads `GEODB_ACCOUNT_WEIGHTS_SHADOW_SAMPLE` (5) of the candidates from
  collection 5 through `api/src/geodb/derived.ts` (one held `geodb-client derived pipe`, `get` only; the api's own key
  and binding, since a derived get needs an authenticated non-anonymous session, not a grant) in the background. It
  never changes, delays or fails a response. `gaia_api_account_weights_shadow_total{result}`: match, mismatch (a
  different weight, or a geo-db row Postgres lacks), unsupported (`row_missing` = mirror not run or lagging,
  `bad_layout`, `busy`), failed. `excluded` is compared by a second shadow, see §2f-exclusions. Enable only after the
  mirror has run once; expect `row_missing` until then and mismatches only for accounts changed since the last hourly
  refresh. Refusals end the pipe session (the reader starts a new one on the next read); a refusal on every read means
  the api key's binding line cannot read the derived class, which is a binding change, not an api one.
- Uses the shared `geodb-scores-key`; its binding now grants `derived=0,1,2,3,4,5,11,12,13` (`geodb/supervisor.sh`), which takes
  effect when the geodb StatefulSet restarts. Until then collection 5 and 12 writes are refused and only logged.
- Enable order: restart serve (binding), check `derived_rows_max` has room (account_weights is one row per voting
  account, small; 144 B a row resident), run the Job once by hand with the flag on to backfill (the table is mirrored in
  full each run), then set the flag `"1"` in `account-weights-cronjob.yaml` in its own PR. Rollback: set it `"0"`.

### 2f-exclusions. account_exclusions (derived collection 12, GEODB_DERIVED_MIRROR)

Shadow only, nothing reads the rows. The daily `account-exclusions-sync` CronJob
(`ranking-indexer/src/bin/account_exclusions_sync.rs`, `replace_account_exclusions()` of migration 0101) replaces the
analytics-sourced rows of `public.account_exclusions`; rows with another source (`manual`) are inserted by hand. With
`GEODB_DERIVED_MIRROR=1` (manifest default `"0"`) the sync reads the whole table after the replace commits and copies it
into collection 12 (`ranking-indexer/src/account_exclusions_mirror.rs`): group 0, key the user id (16 bytes), score 0,
value 9 bytes (source tag u8: 0 analytics, 1 manual, 2 other; `synced_at` i64 microseconds; the `reason` text is not
mirrored). Every row is a put and an account the table held before the sync and no longer has is a delete. A manual row
inserted between syncs reaches geo-db at the next sync. `--dry-run` writes and mirrors nothing. A geo-db error is logged,
never fails the Job.

- Readers (Postgres, unchanged): `api/src/pairFit/queries.ts:102` (`readAccounts`, left join) and the plpgsql join at
  `api/drizzle/0101_account_weights.sql:93` (`refresh_account_weights`). Writers: `replace_account_exclusions`
  (`0101_account_weights.sql:150`, called from `account_exclusions_sync.rs`) and hand-run `INSERT`s of manual rows.
- api shadow, `GEODB_ACCOUNT_EXCLUSIONS_SHADOW` (manifest `"0"`): meaningful only with `GEODB_ACCOUNT_WEIGHTS_SHADOW=1`.
  For each sampled account the weights shadow also reads collection 12 and compares `excluded` with whether the row
  exists. `gaia_api_account_weights_shadow_total{result}` gains no new label values; the exclusion verdict is
  `gaia_api_account_exclusions_shadow_total{result}` (match, mismatch, unsupported, failed). A mismatch right after a sync
  is expected until the next hourly `refresh_account_weights` (the flag is the refresh's, the row is the sync's).
- Uses the shared `geodb-scores-key`, now granting collection 12 (`geodb/supervisor.sh`).
- **Enable order: roll serve to a build that registers collection 12 FIRST** (geo-db 12af13b5a7 or later), then the binding
  (the StatefulSet restart does both), then run the sync once by hand with the flag on, then set the flag `"1"` in
  `account-exclusions-sync-cronjob.yaml` in its own PR. An older serve does not refuse a put to 12 (it only checks
  `collection < 64`): it holds and replays the rows but does not count them in `/metrics` or the figures, so a
  write to an older serve is invisible, not harmful. Rollback: set the flag `"0"`.

### 2f-topics. space_topic_suggestions (derived collection 13, GEODB_DERIVED_MIRROR)

Shadow only, nothing reads the rows. The hourly `ranking-indexer-topic-suggestions` CronJob
(`ranking-indexer/src/bin/topic_suggestions_refresh.rs`, `refresh_space_topic_suggestions()` of migration 0095) deletes and
re-inserts the whole table in one transaction. With `GEODB_DERIVED_MIRROR=1` (manifest default `"0"`) it reads the table after
the refresh commits and copies it into collection 13 (`ranking-indexer/src/topic_suggestions_mirror.rs`): group the Space id
as a big-endian u128, key the Space id then the topic id (32 bytes), score minus the rank (a scan walks rank 1 first), value
16 bytes (`links` i32, `rank` i32, `refreshed_at` i64 microseconds, little-endian). `name_key` is not mirrored: it is the
topic name normalised and geo-db has the name. Every row is a put; a (Space, topic) the table held before the refresh and no
longer has is a delete. A geo-db error is logged, never fails the Job. About 5,200 rows (2026-09-29), 144 B a row resident.

- Reader (Postgres, unchanged): the plpgsql `topic_suggestions_for_spaces` (`api/drizzle/0095_space_topic_suggestions.sql`),
  which joins `spaces`, `values` and `entities`. It is not an api shadow candidate until it has a card-read equivalent
  (the plpgsql-reader blocker of plan 10.11 section 3.4), so there is no compare yet.
- Uses the shared `geodb-scores-key`, now granting collection 13 (`geodb/supervisor.sh`).
- **Enable order: roll serve to a build that registers collection 13 FIRST** (geo-db commit that registers it), then the
  binding (the StatefulSet restart does both), run the Job once by hand with the flag on, then set the flag `"1"` in
  `topic-suggestions-cronjob.yaml` in its own PR. An older serve does not refuse a put to 13 (it only checks
  `collection < 64`): it holds and replays the rows but does not count them in `/metrics` or the figures. Rollback: set the
  flag `"0"`.

### 2f-agenda. trending.agenda_listings (derived collection 20, GEODB_DERIVED_MIRROR)

Shadow only, nothing reads the rows. The hourly `ranking-indexer-agenda-listings` CronJob
(`ranking-indexer/src/bin/agenda_listings_refresh.rs`, `trending.refresh_agenda_listings()` of migrations 0113 and 0118)
inserts and deletes listing rows in place. With `GEODB_DERIVED_MIRROR=1` (manifest default `"0"`) it reads the identities
before the refresh and the whole table after the commit, and copies it into collection 20
(`ranking-indexer/src/agenda_listings_mirror.rs`): group the listed entity's id as a big-endian u128, key the agenda id, the
Space id and the entity id (48 bytes, the key maximum), score the `listed_on` day as days since 1970 (a scan of one entity
walks its newest listing first), value 13 bytes (`listed_on` i32, a source mask u8, `written_at` i64 microseconds,
little-endian). The Postgres primary key also holds `source`, which would not fit the key; the mirror folds an identity's
sources into the mask (1 `block_item`, 2 `agenda_claims`, 4 `agenda_topics`, 8 `agenda_debates`). A claim listing is a
mask with a bit other than 4. Every folded row is a put; an identity the table held before and no longer has is a delete.
A geo-db error is logged, never fails the Job. Small (agendas are one per Space per day).

- Readers (Postgres, unchanged): the plpgsql `trending.claim_listings` and `trending.current_debate_agendas`
  (`api/drizzle/0113`, `0115`, `0118`). Not an api shadow candidate until they have an application equivalent
  (the plpgsql-reader blocker of plan 10.11 section 3.4).
- Uses the shared `geodb-scores-key`, now granting collection 20 (`geodb/supervisor.sh`).
- **Enable order: roll serve to a build that registers collection 20 FIRST**, then the binding (the StatefulSet restart does
  both), run the Job once by hand with the flag on, then set the flag `"1"` in `agenda-listings-cronjob.yaml` in its own PR.
  An older serve does not refuse a put to 20 (it only checks `collection < 64`) but does not count it. Rollback: flag `"0"`.

### 2f-feed-signals. personalization.feed_item_signals_hourly (derived collection 22, GEODB_DERIVED_MIRROR)

Shadow only, nothing reads the rows. The hourly `ranking-indexer-feed-signals-sync` CronJob
(`ranking-indexer/src/bin/feed_signals_sync.rs`, migrations 0109 and 0112) replaces a window of hourly buckets and expires
old ones in one transaction. With `GEODB_DERIVED_MIRROR=1` (manifest default `"0"`) it reads the identities before the run
and the whole table after the commit, and copies it into collection 22 (`ranking-indexer/src/feed_signals_mirror.rs`).
Dry runs and `unchanged` runs mirror nothing. Group the item id as a big-endian u128, score the UTC hour in epoch seconds
(a scan of one item walks its newest hour first), key the item id, the hour as a big-endian i64 and a part byte (25 bytes).
A bucket's counters are 72 bytes and a derived value holds 64, so each bucket is two rows: part 0 (48 bytes) holds twelve
little-endian i32 in this order: impressions, impressions_top3, impressions_4_10, impressions_11_30, impressions_31_plus,
opens, votes, plays, explore_plays, plays_with_duration, completed_plays, debate_claim_votes; part 1 (24 bytes) holds
watch_ms i64, explore_watch_ms i64 and watch_fraction_sum f64. Every bucket is two puts; an identity the table held before
and no longer has is a delete of both parts. A geo-db error is logged, never fails the Job.

- Size, measured 2026-11-06: 22,425 rows over 4,170 items, about 345 rows a day, 90-day item retention, so about 31 thousand
  buckets (62 thousand rows) at steady state against `derived_rows_max` 4,194,304. The whole table fits.
- Readers (Postgres, unchanged): `readCandidates` and `readPooledCandidates` in the for-you api, and
  `personalization.feed_item_signals` (migration 0109).
- Uses the shared `geodb-scores-key`, now granting collections 21 and 22 (`geodb/supervisor.sh`).
- **Enable order: roll serve to a build that registers collection 22 FIRST**, then the binding (the StatefulSet restart does
  both), run the Job once by hand with the flag on, then set the flag `"1"` in `feed-signals-sync-cronjob.yaml` in its own PR.


### 2f-feed-signal-runs. personalization.feed_signal_runs (cursors collection 10, GEODB_FEED_RUNS_MIRROR)

The run log is written inside plpgsql (`replace_feed_signals`, `record_feed_signal_run`), and its readers want a watermark, not
the log: `feed_signal_window` and the request path `readSeen` want the newest succeeded `data_through`, `feed_signal_freshness`
wants the newest `finished_at` of a succeeded or unchanged run. So the feed-signals sync reads back the newest row of each
status after every run (success, unchanged and failed; not a dry run) and puts three keys into collection 10 with the cursor
mirror (`ranking-indexer/src/feed_signal_runs_mirror.rs`): `feed_signal_run:succeeded`, `feed_signal_run:unchanged`,
`feed_signal_run:failed`. The value is the `cursors` shape `<block>:<cursor>`: block is `finished_at` in microseconds since the
epoch, cursor is `<data_through as RFC 3339 with microseconds and Z, or "-">/<generation>`. The error text is not mirrored.
No collection is registered for it, so no geo-db change is needed. The flag is `GEODB_FEED_RUNS_MIRROR` (manifest `"0"`). The
scores key does not grant collection 10, so the CronJob also mounts the `geodb-cursor-key` Secret (optional) and the mirror
reads it from `GEODB_FEED_RUNS_KEY_PATH`; it shares the binding and client with the derived mirror. A geo-db error is
logged, never fails the Job.
### 2f-cooccurrence. personalization.topic_cooccurrence (derived collection 23, GEODB_DERIVED_MIRROR)

Shadow only, nothing reads the rows. The nightly `ranking-indexer-topic-interest-refit` CronJob
(`ranking-indexer/src/bin/topic_interest.rs refit`, `personalization.refresh_topic_cooccurrence()` of migration 0100)
deletes and re-inserts the whole table in one transaction. With `GEODB_DERIVED_MIRROR=1` (manifest default `"0"`) it reads the
keys before the refit and the whole table after the commit, and copies it into collection 23
(`ranking-indexer/src/topic_cooccurrence_mirror.rs`): group the topic id as a big-endian u128, key the topic id then the
neighbour id (32 bytes), score the `similarity` (a scan of one topic walks its closest neighbour first), value 4 bytes (`support`
i32, little-endian). Every row is a put; a (topic, neighbour) pair the table held before and no longer has is a delete. A geo-db
error is logged, never fails the Job. The two-minute sweep CronJob never writes the table and carries no mirror env.

- Size: at most `spread_max_neighbours` (default 10) rows per topic, so at most 10 times the topics. `entity_topic_ranking` has
  424,701 rows, which bounds the topics, so the worst case is about 4.25M rows (about 612 MB resident at 144 B), and the realistic
  figure is a fraction of that. Under the recommended `derived_rows_max` of 8,388,608 (plan 10.14 sizing).
- Memory: the refit pod's limit is raised to 512Mi because the mirror holds the table and the prior keys in memory.
- Reader (Postgres, unchanged): the `personalization` interest spreading join in migration 0100, for the For you candidates.
- Uses the shared `geodb-scores-key`, now granting collection 23 as well (`geodb/supervisor.sh`).
- **Enable order: roll serve to a build that registers collection 23 FIRST**, then the binding (the StatefulSet restart does
  both), run the Job once by hand with the flag on, then set the flag `"1"` in `topic-interest-cronjob.yaml` in its own PR.
  Rollback: flag `"0"`.

### 2f-topology. scoring_topology_distances (derived collection 24, GEODB_DERIVED_MIRROR)

Shadow only, nothing reads the rows. The `topology-indexer` Deployment (`scoring-service/topology-indexer`, migration 0049)
consumes `CanonicalGraphDiff` events and upserts or deletes each Space's distance from the root Space. With
`GEODB_DERIVED_MIRROR=1` (manifest default `"0"`) it copies each applied change set into collection 24 after the batch
commits, and copies the whole table once at start (`mirror_snapshot`), which repairs any put the best-effort mirror dropped
(`scoring-service/topology-indexer/src/topology_mirror.rs`). Group is 0 (the scoring service loads the whole map), key is the
Space uuid (16 bytes), score is the distance as an f64, value is the distance as a little-endian i32. A Space that is removed
is a delete. A geo-db error is logged, never fails a batch.

- Size, measured 2026-11-06: 101 rows (distances 0 to 4) against `derived_rows_max` 4,194,304. The whole table fits.
- Reader (Postgres, unchanged): `_fetch_scoring_topology_distances` in the scoring-service cronjob. DR-046 may later make
  this an embedder-derived Space, in which case the mirror is retired.
- Uses the shared `geodb-scores-key`, now granting collections 23 and 24 (`geodb/supervisor.sh`).
- The topology-indexer image now builds with `geodb-cursor`; the Deployment gains the `geodb-setup` init container.
- **Enable order: roll serve to a build that registers collection 24 FIRST**, then the binding (the StatefulSet restart does
  both), roll topology-indexer once with the flag on, then set the flag `"1"` in `scoring-service/deployment/v2/topology-indexer.yaml`
  in its own PR. Rollback: flag `"0"`.

### 2f-votes-count. votes_count (derived collection 26, GEODB_DERIVED_MIRROR)

Shadow only, nothing reads the rows. The `vote-indexer` Deployment upserts absolute tallies into `votes_count` in each vote
transaction. With `GEODB_DERIVED_MIRROR=1` (manifest default `"0"`) it copies the tallies of each committed batch into
collection 26 (`scoring-service/vote-indexer/src/votes_count_mirror.rs`), and copies the whole table once at start
(`mirror_votes_counts_snapshot`), which backfills older rows and repairs any dropped put. Group the object id as a big-endian
u128, key the object id, Space id, object type and vote kind (34 bytes), score the net tally (`positive - negative`), value
24 bytes little-endian: positive i64, negative i64, `updated_at` i64 microseconds (the wall clock at the mirror write for a
batch, Postgres' own value for the snapshot). Rows are never deleted, because nothing deletes from `votes_count`. Other
writers of the table (the SQL backfills in `api/scripts`) are not mirrored; the next start's snapshot picks their rows up.
A geo-db error is logged, never fails a batch.

- Size, measured 2026-11-06: 10,090 rows over 9,545 objects (5,873 curation, 3,702 stance, 146 veracity, 368 interested,
  one relation row) against `derived_rows_max` 4,194,304, from 24,081 raw votes. The whole table fits.
- Readers (Postgres, unchanged): `api/src/kg` ordering plugins and `notification-indexer/src/storage.rs`.
- Uses the shared `geodb-scores-key`, now granting collections 25 and 26 (`geodb/supervisor.sh`).
- **Enable order: roll serve to a build that registers collection 26 FIRST**, then the binding (the StatefulSet restart does
  both), roll vote-indexer once with the flag on, then set the flag `"1"` in `scoring-service/deployment/v2/vote-indexer.yaml`
  in its own PR. Rollback: flag `"0"`. Turning the flag on also starts the `entity_ranking_scores` mirror's refresh read-backs
  if that mirror has merged, so check which mirrors the flag enables first.

### 2f-composition. entity_feed_composition_samples (derived collection 25, GEODB_DERIVED_MIRROR)

Shadow only, nothing reads the rows. The hourly `ranking-indexer-feed-composition` CronJob
(`ranking-indexer/src/bin/feed_composition_sample.rs`, migrations 0091, 0092 and 0093) inserts one window sample per
scope (the global feed and each space in `FEED_COMPOSITION_SPACE_IDS`) and one rendered sample. With
`GEODB_DERIVED_MIRROR=1` (manifest default `"0"`) it then reads the samples of the last 6 hours and copies them into
collection 25 (`ranking-indexer/src/feed_composition_mirror.rs`). Group the scope (the space id as a big-endian u128, 0
for the global feed), score the sample time in epoch seconds (a scan walks the newest sample first), key 25 bytes (a
source byte, 0 window or 1 rendered, the sample id as a big-endian i64, then a type id, all zero for the sample's own
row). A sample is a scalar row of 44 bytes (window size i32, median and oldest age i64 with `i64::MIN` for null, the
participation weight, cap and tau as f64, little-endian) plus one row per type of the composition (value the count as
i32). `type_ids` is not stored; the composition carries the types. The table is append-only, so nothing is deleted; a
geo-db error is logged, never fails the Job.

- Size: about ten samples an hour and at most four rows each, no retention, so at most 40 rows an hour, about 350
  thousand a year, against `derived_rows_max` 4,194,304 (8,388,608 planned). Check
  `SELECT count(*) FROM entity_feed_composition_samples` times four before enabling.
- Backfill: set `FEED_COMPOSITION_MIRROR_HOURS=0` on one manual run to send the whole history once, then unset it.
- Reader (Postgres, unchanged): `feed_composition_drift` (migration 0093), logged by the same Job.
- Uses the shared `geodb-scores-key`, now granting collection 25 as well (`geodb/supervisor.sh`).
- **Enable order: roll serve to a build that registers collection 25 FIRST**, then the binding (the StatefulSet restart
  applies both), run the Job once by hand with the flag on, then set the flag `"1"` in `feed-composition-cronjob.yaml` in
  its own change. Rollback: flag `"0"`.

### 2f-ranking. entity_ranking_scores (derived collection 21, GEODB_DERIVED_MIRROR)

Shadow only, nothing reads the rows. The writer is the SQL `refresh_entity_ranking_scores(uuid[])`, an upsert that never
deletes. Its callers are the vote-indexer's vote path and its `new_entity_sweep` / `comment_sweep` binaries, the
ranking-indexer's `topic_ranking_reconcile` (topic debates, mirrored after its commit), plus the
`api/scripts` backfills. With `GEODB_DERIVED_MIRROR=1` the vote-indexer reads the touched entities' rows right after the
call and puts them (`scoring-service/vote-indexer/src/entity_scores_mirror.rs`, called from `refresh_and_mirror`): group 0,
key the entity id (16 bytes), score `ranking_score` as the float8 the feed orders by, value 48 little-endian bytes
(`quality_score`, `intrinsic_score`, `type_weight` f64; `positive`, `negative` i64; `updated_at` i64 microseconds). A read
error is logged and counted (`geodb_derived_mirror_errors_total{table="entity_scores_readback"}`), never returned.

- Readers (Postgres, unchanged): `api/src/kg/entityOrderByRankingScorePlugin.ts` (a per-entity lookup of `ranking_score` or
  `quality_score`, ordering by the float8) and `entities_ranked_for_feed` (migration 0074 and later).
- **Sizing, read before enabling.** The table is 48.9M rows. Mirrored whole it is about 7.0 GB resident, 20 times the
  recommended `derived_rows_max` (plan 10.14 V4); a put past the cap is refused and logged. The mirror therefore sends only
  the entities a vote batch or a sweep touches and the SQL backfills are not mirrored. Do not load the whole table until
  `derived_rows_max` is sized for it or the top-N-per-group design of plan 10.14 is chosen.
- The two sweep CronJobs (`new-entity-sweep-cronjob.yaml`, `comment-sweep-cronjob.yaml`) carry no mirror env today, so only
  the vote-indexer Deployment mirrors until they are given the volumes and the flag.
- Uses the shared `geodb-scores-key`; its binding grants `derived=...,13,21` (`geodb/supervisor.sh`). **Needs serve built
  with collection 21 registered** and serve restarted for the binding; until then writes are refused and logged. Rollback:
  set the flag `"0"`.

### 2d. Raising the Space cap

`spaces` in `geodb-serve-config` caps the Spaces the store can hold; at the cap, founding refuses and the
feeder dead-letters the Space's edits as `space_cap` (§7). The cap cannot be raised in one jump on a store that
has been running: an open refuses with a bare `ResourceExhausted` when the last close kept more resident
versions than the new cap can load, and a larger cap loads fewer. Raise it in steps of 64, each a clean open and
close, with the StatefulSet scaled to 0 (a failed open does not change the store; this is a geo-db bug, fixed
upstream later):

```bash
$K scale sts/geodb --replicas=0 && $K wait --for=delete pod/geodb-0 --timeout=300s
$K apply -f geodb/k8s/v2/geodb-cap-raise-pod.yaml      # FROM/TARGET in its env
$K logs -f pod/geodb-cap-raise                         # ends "raised to <TARGET>", or "STOPPED at <cap>"
$K delete pod geodb-cap-raise
# set spaces = <TARGET> in geodb.yaml (merged, so a later deploy keeps it), apply the ConfigMap, then
$K scale sts/geodb --replicas=1
```

Never lower the cap below a founded ordinal: that open fails.

### 2e. Entity times (GEODB_ENTITY_TIMES) and the times backfill

The feeder can write each entity's `createdAt` / `updatedAt` into geo-db as two reserved properties, from the edit's
block time (contract: geo-db `docs/api/10-embedded-and-wire.md` §5.6). It is off by default: `GEODB_ENTITY_TIMES`
(`1` or `true` is on). The gateway entity shadow already compares them (`updated_at` / `created_at` leave the
uncompared reasons as soon as geo-db holds a time), so the api needs no switch, and an entity with no time row is
simply still uncompared.

Existing entities have no times until they are edited, so stamp them from Postgres `entities.created_at` /
`updated_at`. Job `geodb-times-backfill` (`geodb/k8s/v2/geodb-times-backfill-job.yaml`,
`node dist/times-backfill-main.js`) reads those two columns (read only), reads each entity back from geo-db, and
writes only the cell that is missing, in every Space where the entity has rows. It never overwrites a live value and
never creates an entity. A cursor on the state volume resumes a rerun. Like §2b it runs with the feeder scaled to 0
and refuses to start while the feeder's consumer group has members.

Order: deploy the feeder image with the flag off, run the Job, then set `GEODB_ENTITY_TIMES` to `1` and scale the
feeder back up.

Two rules for the flag and the Job:

- **Scale the feeder to 0 for the Job, always.** The Job's group check only sees members the broker currently
  lists; a feeder that is between a crash and its restart, or whose session has not yet expired, passes it. Scaling
  the Deployment to 0 and waiting for the pod to be gone (the commands below) is the real guard.
- **Never change `GEODB_ENTITY_TIMES` while a message may be half applied.** The flag changes the intents an edit
  translates to, and a resumed message continues at its saved intent index, so a flip across a crash between two
  chunks of one message would resume at the wrong place (an intent skipped or applied twice). A shutdown also
  aborts between chunks, so scaling to 0 alone is not enough. Flip it only when the feeder is idle: wait for
  `geodb_feeder_consumer_lag` near 0 (no message in flight), scale to 0, edit the manifest, scale to 1. If the
  feeder is crash-looping or was killed mid-message, let it restart under the SAME flag and catch up before
  flipping.

A rerun of the Job resumes its saved cursor and entity lists (`<data>/feeder/times-backfill/`), so it will not see
entities added to Postgres since the first run, nor a different Space set. For a clean re-list set `TIMES_FRESH=1`
in the Job (it discards the cursor and lists first; held cells are still skipped, so it only costs the read-back).
A batch geo-db refuses stops the run with the cursor not advanced and exit non-zero: fix the cause (see
`errors.jsonl`) and rerun, which retries that batch.

What the feeder does not write, and the Job does: an entity first seen only as a relation target or type, one
deleted and recreated, and one first seen while the flag was off carry no `createdAt` from the feeder (geo-db
`10-embedded-and-wire.md` §5.6, "new to the journal"). A Job run, now or later, fills them in; until then the
gateway answers those from Postgres and the shadow counts them uncompared. (Flag on first also works, but an entity the feeder sees first gets a "first seen" createdAt that
the backfill then cannot repair, because the cell is held.)

```bash
$K scale deployment/geodb-feeder --replicas=0
$K wait --for=delete pod -l app=geodb-feeder --timeout=120s
sed -e "s|geodb-feeder:latest|geodb-feeder:$TAG|" -e "s|__SPACES__|mapped|" geodb/k8s/v2/geodb-times-backfill-job.yaml | $K apply -f -
$K logs -f job/geodb-times-backfill   # "times backfill done", deadLettered 0
$K delete job geodb-times-backfill
# then GEODB_ENTITY_TIMES "1" in the feeder manifest, scale to 1.
```

Expected after both: shadow `updated_at` / `created_at` uncompared counts fall, with no `derivedMismatches` for them.
The shadow tolerates a geo-db updatedAt ahead of Postgres's by up to an hour (`TIME_LAG_SECONDS`: the feeder can run
ahead of kg-indexer, which also skips soft-deleted entities and can write out of order); a gap beyond that is a mismatch.
geo-db's updatedAt can lag Postgres's (it stamps only entities an edit changes, Postgres also stamps ones it merely
mentions), which the shadow counts as uncompared, not a mismatch; an updatedAt later than Postgres's, or a createdAt
earlier, is a real mismatch.

### 2f-backlog. `GeodbDerivedMirrorBacklog`: rows geo-db has not taken

The named indexer has held rows in memory for 15 minutes (`geodb_derived_mirror_backlog`). A geo-db restart drains in
minutes, so this is an outage, a mirror that cannot keep up, or one row that breaks the connection. Postgres is not
affected.

- Check geo-db serve first (`geodb-0` ready, its logs). When it answers again the held rows are sent by themselves.
- Do not restart or roll the indexer while rows are held: they are lost with the pod and need the table's backfill.
- `geodb_derived.mirror_failed` in the indexer log has the error. A small count that stays put while
  `geodb_derived_mirror_puts_total` rises is one row breaking the connection (next section). With no other writes
  to acknowledge, that row is kept and this alert stays on.

### 2f-dropped. `GeodbDerivedMirrorRowsDropped`: rows given up on

geo-db is missing the rows until a later write of the same key, or the table's backfill (sections 2f and 2f-*). The
log event says why:

- `geodb_derived.row_dropped` (with `table`, `collection`, `key`): the row broke the connection every time while other
  requests were acknowledged. A row is sent alone after 3 broken requests and dropped after 5 strikes, one for each
  time it broke alone again with something acknowledged since the last, and not before 10 minutes
  (`GEODB_DERIVED_POISON_MIN_AGE_MS`). An outage acknowledges nothing, so it gives no strikes. Find what geo-db logs
  for that key before backfilling, or the same row breaks again.
- `geodb_derived.backlog_overflow`: the backlog reached `GEODB_DERIVED_BACKLOG_MAX` (default 100000).
- `geodb_derived.row_refused` (with `table`, `collection`, `key`, `error`): geo-db refused this row itself. A request
  is applied whole or not at all, so a refused one is re-sent in halves until the refused row, or the rows that go with
  it, is alone. Only those are dropped, and they are also counted in `geodb_derived_mirror_refused_total{table}`. Fix
  what `error` names before backfilling.
- `geodb_derived.mirror_failed` without a retry, when no `row_refused` follows: geo-db refused too much to search. At
  most 64 refused requests a minute are cut down this way (about 4 bad rows in batches of 256). Past that, every row of
  a refused request is dropped, along with the unsent rest of its call. A table refused whole, for example by a binding
  without its collection, ends up here.
- `geodb_derived.backlog_unsent_at_exit`: the process exited with rows still held.
- With `GEODB_DERIVED_BACKLOG_MAX=0` nothing is held, and every unsent row counts as dropped.

The CronJobs that run the same mirror are not scraped, so this alert does not see their drops: read their logs.

## 3. The exit check: a week of traffic

Do not turn serve mode on until all of these hold over 7 days of shadow:

- `failed` is about 0: `sum(increase(gaia_api_geodb_card_shadow_total{result="failed"}[7d])) / sum(increase(gaia_api_geodb_card_shadow_total[7d])) < 0.001`.
- Differences are low and steady: `(only_postgres + only_geodb + both) / total` stays under 1%, and any bump
  matches a known cause. Known steady causes: edits older than the topic's retention window
  (`geodb_feeder_translate_total{counter="entity-predates-window"}`), and the translator's documented
  mapping gaps (PR #1054). Find specific cards from the api's shadow log lines.
- The replica keeps up: `geodb_feeder_consumer_lag` returns to near 0 after bursts, and
  `geodb_feeder_dead_letters_total` is flat or every dead letter is explained
  (`$K exec deploy/geodb-feeder -- cat /data/feeder/errors.jsonl`).
- p99 `gaia_api_geodb_read_seconds` is well under the 500 ms budget (`GEODB_TIMEOUT_MS`).
- No `GeoDbFeederDown`, `GeoDbFeederStalled`, `ApiGeoDbCardShadowFailing` alert in the window.

The topic does not hold full history; §2b's backfill fills in the older state once. Run it before the week
starts, so the week measures the replica as it would serve, not its coverage gap.

Reading the week. With the replay (§2a) running, most samples are its own, so the totals are steady and
comparable day to day:

```
# share of each result over the week (the replay's ~300k requests plus real users)
sum by (result) (increase(gaia_api_geodb_card_shadow_total[7d])) / ignoring(result) group_left sum(increase(gaia_api_geodb_card_shadow_total[7d]))
# day by day, to see a trend or a bump
sum by (result) (increase(gaia_api_geodb_card_shadow_total[1d]))
# the replay itself was healthy all week: ok dominates, error/http_error near 0
sum by (result) (increase(geodb_card_replay_requests_total[7d]))
```

A gap in `geodb_card_replay_requests_total{result="ok"}` is a gap in the sample, not a replica problem;
`http_error` or `error` from the replay means the api route itself failed. `skipped_unmapped` is a Space
that left the map. The diffs worth reading are in the api's `geodb card diff` log lines (entity, space, and
a sample of the differing statements).

## 4. Turn on serve mode

```bash
$K set env deployment/api GEODB_ENTITY_CARDS=on
$K rollout status deployment/api
```

geo-db answers; each request that times out or errors falls back to Postgres on its own, so users still get
a card. Watch `ApiGeoDbCardFallbackRateHigh` (more than 5% falling back for 10m). Break it down with
`sum by (reason) (rate(gaia_api_geodb_card_fallback_total[10m]))`. Apply the draft rules first:
`kubectl apply -f monitoring/k8s/v2/geodb-card-alerts.yaml`.

## 5. Rollback

Flag off. Nothing else is needed, and no data is lost:

```bash
$K set env deployment/api GEODB_ENTITY_CARDS=off      # or: rollout undo deployment/api
$K rollout status deployment/api
```

With the flag off the route is not mounted and the api never spawns `geodb-client`. The replica can keep
running (it only costs one pod and a volume), or be stopped with `$K scale statefulset/geodb --replicas=0`.
The PVC is kept; scaling back up resumes from the stored offset. To remove it entirely, delete the
StatefulSet, the Deployment `geodb-feeder`, the PVCs `data-geodb-0` and `geodb-feeder-state`, and the four Secrets and the `geodb-space-map` ConfigMap.

## 6. Alerts (monitoring/k8s/v2/geodb-feeder-alerts.yaml)

| alert | means | first look |
| --- | --- | --- |
| `GeoDbFeederDown` | no feeder series, serve down, or consumer down for 10m | `$K get pod geodb-0` and `-l app=geodb-feeder`; `logs deploy/geodb-feeder`, `logs geodb-0`; Kafka credentials and ACL |
| `GeoDbFeederStalled` | lag above 0 and nothing applied for 15m | the repeating error in the feeder log (`transient` = serve unreachable, `exhausted` = serve is out of capacity: `$K rollout restart statefulset/geodb`) |
| `GeoDbFeederStalledBehindReadyServe` | `sts/geodb` Ready 1/1 (`kube_statefulset_status_replicas_ready{statefulset="geodb"} == 1`), yet for 15m either `geodb_feeder_consumer_lag > 0` with `changes(geodb_feeder_last_applied_timestamp_seconds[5m]) == 0`, or 15m increases > 0 in `geodb_feeder_chunks_total{result=~"retry\|pool_refused\|dead_letter"}`, `geodb_feeder_dead_letters_total`, or `geodb_feeder_applied_block_puts_total{result="failed"}` (silent at `sts/geodb` 0/0) | `$K logs deploy/geodb-feeder --tail=200`, `/data/feeder/errors.jsonl`, and `$K logs geodb-0 --tail=100`; action: identify which arm fired (refused writes, dead letters to replay per §2b-quater-replay, or checkpoint put failures) and fix the cause — do not manually restart `deploy/geodb-feeder` during a soak or cutover freeze window, and never restart `geodb-0` during a seed |
| `GeoDbFeederLagHigh` | more than 5000 behind for 30m | expected once on first catch-up; otherwise throughput or a stall |
| `GeoDbFeederDeadLetters` | an edit or intent was skipped | `errors.jsonl` on the volume (see above) |
| `GeoDbFeederContainerRestarts` | any container in `pod=~"geodb-feeder-.*"` restarted in 15m (`increase(kube_pod_container_status_restarts_total[15m]) > 0`; silent at 0 replicas) | `$K describe pod -l app=geodb-feeder` (last state/reason, e.g. `OOMKilled`) and `$K logs -l app=geodb-feeder --previous`; check `GeoDbFeederMemoryHeadroom` below; action: a single restart safely replays from `/data/feeder/offsets.json`, so do not manually restart `deploy/geodb-feeder` during a soak or cutover freeze window; if restarts repeat, diagnose and fix the cause (or raise memory limit + `NODE_OPTIONS` heap together on OOM) before rolling |
| `GeoDbFeederAppliedAgeHigh` | lag above 0 and nothing applied for 120s, for 10m | card-shadow `only_postgres` while this fires is feeder lag, not data loss; check `get deploy geodb-feeder` (0 replicas during a backfill looks the same), then the feeder log |
| `GeoDbFeederDeadLettersGrowing` | more than 10 dead letters in 30m | `errors.jsonl`; `only_postgres` while this fires is lag or a skipped item, not proof of loss; skipped items are replayable (2b-quater-replay) |
| `GeoDbFeederMembershipStalled` | `space.membership` lag above 0 for 30m | the repeating error in the feeder log; with `GEODB_RECORD_KEYS`, an `exhausted` founding of the governance Space (§2c-bis) |
| `GeoDbFeederOffsetGaps` | `geodb_feeder_offset_gaps_total` rose in 15m: the Kafka broker skipped offsets on `knowledge.edits` (retention or compaction) ahead of the feeder's last applied offset | `$K -n gaia logs deploy/geodb-feeder` for the gap lines (offsets skipped), and `knowledge.edits` topic retention; skipped edits were never applied to geo-db and can show as card-shadow `only_postgres` diffs, which is then a lost-edit gap and not lag. Do not restart the feeder (or exec into its pod) without Patrick's OK; a restart does not recover skipped offsets |
| `GeoDbFeederVotesStalled` | `curation.votes` lag above 0 and nothing applied for 30m | the repeating error in the feeder log; an `exhausted` founding of the votes Space (§2c-ter) |
| `GeoDbFeederProposalVotesStalled` | `space.governance` lag above 0 and nothing handled by the proposal-votes consumer for 30m | the repeating error in the feeder log; an `exhausted` founding of the votes Space (§2c-quater) |
| `GeoDbFeederProposalActionsStalled` | `space.governance` lag above 0 and nothing handled by the proposal-actions consumer for 30m | the repeating error in the feeder log; an `exhausted` founding of the governance Space (§2c-quinquies) |
| `GeoDbFeederSubspacesStalled` | `space.trust.extensions` lag above 0 and nothing handled by the subspaces consumer for 30m | the repeating error in the feeder log; an `exhausted` founding of the governance Space (§2c-sexies) |
| `GeoDbFeederSpaceVotingSettingsStalled` | `space.governance` lag above 0 and nothing handled by the space-voting-settings consumer for 30m | the repeating error in the feeder log; an `exhausted` founding of the governance Space (§2c-septies) |
| `GeoDbFeederProposalVersionsStalled` | `space.governance` lag above 0 and nothing handled by the proposal-versions consumer for 30m | the repeating error in the feeder log; an `exhausted` founding of the governance Space (§2c-octies) |
| `GeoDbFeederProposalStatusStalled` | `space.governance` lag above 0 and nothing handled by the proposal-status consumer for 30m | the repeating error in the feeder log; an `exhausted` founding of the governance Space (§2c-novies) |
| `GeoDbFeederSpaceAddressesStalled` | `space.creations` lag above 0 and nothing handled by the space-addresses consumer for 30m | the repeating error in the feeder log; an `exhausted` founding of the governance Space (§2c-duodecies) |
| `GeoDbFeederSpaceTopicsStalled` | `space.topics` lag above 0 and nothing handled by the space-topics consumer for 30m | the repeating error in the feeder log; an `exhausted` founding of the governance Space (§2c-undecies) |
| `GeoDbFeederRanksStalled` | `knowledge.edits` lag above 0 and nothing handled by the ranks consumer for 30m | the repeating error in the feeder log; an `exhausted` write to the votes Space (§2c-decies) |
| `GeoDbFeederSpaceEntitiesStalled` | `space.creations` lag (`sum(geodb_feeder_space_entities_consumer_lag{namespace="gaia", job="geodb-feeder"}) > 0`) with `sum(increase(geodb_feeder_space_entity_events_total{namespace="gaia", job="geodb-feeder"}[30m])) == 0` for 30m (warning): the space-entities consumer retries a failing message in place and never skips it (§2b-ter) | `$K logs deploy/geodb-feeder --tail=200 \| grep -E 'space creation message failed\|space entities'` and `sum by (outcome) (increase(geodb_feeder_space_entity_events_total{namespace="gaia", job="geodb-feeder"}[30m]))`; check `$K get pod geodb-0`. Note `geodb_feeder_space_entities_pending` sits at 4 by design (Spaces registered before an edit founds them stay parked in `pending.json`; do not chase a non-zero pending gauge). Do not restart `deploy/geodb-feeder` without Patrick's OK, and never restart `geodb-0` during a seed |
| `GeoDbFeederEditMetaStalled` | `knowledge.edits` lag (`sum(geodb_feeder_edit_meta_consumer_lag{namespace="gaia", job="geodb-feeder"}) > 0`) with `sum(increase(geodb_feeder_edit_meta_events_total{namespace="gaia", job="geodb-feeder"}[30m])) == 0` for 30m (warning): the edit-meta consumer retries a failing message in place (e.g. `ResourceExhausted` founding or writing the governance system Space, §2c-duodecies) | `$K logs deploy/geodb-feeder --tail=200 \| grep -E 'edit_meta message failed\|edit_meta'` and `sum by (outcome) (increase(geodb_feeder_edit_meta_events_total{namespace="gaia", job="geodb-feeder"}[30m]))`; if `founded` is at serve's `spaces` cap, raise the cap (§2d). Do not restart `deploy/geodb-feeder` without Patrick's OK, and never restart `geodb-0` during a seed |
| `GeoDbFeederConsumerStartFailed` | an enabled optional consumer (`membership_keyed`, `votes`, `proposal_votes`, `proposal_actions`, `subspaces`, `space_voting_settings`, `proposal_versions`, `proposal_status`, `ranks`) threw at boot, for 10m | "consumer failed to start" in the feeder log; usually a missing Kafka ACL on its topic or group (§2c-ter step 3); fix, then restart the feeder |
| `GeoDbFeederMemoryHeadroom` | the feeder container's working set over 90% of its memory limit for 15m (warning, never pages) | see "Feeder memory headroom" below |
| `GeoDbClaimsShort` | `geodb_claims_short_total{claim_class="query_eval"}` rose in 15m (warning, no `for`): geo-db cut a request mid-flight (`claim_short`) because the `query_eval` region ran short even though admission passed it. Steady state is zero; separate from admission refusals (`geodb_claims_refused_total`, `geodb_claims_refused_by_cause_total`) | compare `geodb_claims_in_use{namespace="gaia", job="geodb", claim_class="query_eval"}` with `geodb_claims_in_use_max{namespace="gaia", job="geodb", claim_class="query_eval"}` and check `sum(increase(geodb_requests_claim_parked_total{namespace="gaia", job="geodb"}[15m]))` (PromQL via the apiserver proxy), plus `$K logs geodb-0 --tail=100` for the cut query shape. Do not restart `geodb-0` to clear it (never during a seed or soak freeze) and do not raise claim caps blindly before identifying the mispriced query |
| `GeoDbSessionsAtOldestRevision` | `geodb_sessions_by_wire_payload{revision="18"} > 0` or `increase(geodb_handshakes_by_wire_payload_total{revision="18"}[1h]) > 0` for 24h (info): a client still holds or opens sessions at the oldest watched `wire_payload` revision after the 24h post-roll window (e.g. a missed Deployment/CronJob or a rolled-back client; update or delete the rule when `payload_min_supported` moves) | read `geodb_sessions_by_wire_payload{namespace="gaia", job="geodb", revision="18"}` and `increase(geodb_handshakes_by_wire_payload_total{namespace="gaia", job="geodb", revision="18"}[1h])`, then find the straggler's `geodb-setup` image tag with `kubectl get sts,deploy,cronjob -A -o wide` (or `-o yaml` for init containers). Do not raise `payload_min_supported` past that revision while the client is live, and do not restart `geodb-0` (restarting serve does not upgrade the client) |
| `GeoDbDerivedImageNotUsed` | `geodb_derived_image_outcome{outcome!~"loaded\|off\|absent"} == 1` for 1m (info): serve found a derived image at start and refused it, so the derived table was replayed from the log instead. A slow start, not data loss; the row is published once at start, so it stays up for the process life and clears on the next restart | the `outcome` label on the alert says why; `$K logs geodb-0 --tail=200` around the start for the refusal line. Do not restart `geodb-0` just to clear it |
| `GeoDbDerivedRefusedCap` | `geodb_derived_refused_cap_total` rose in 15m (warning): a derived write was refused past the table cap; `GeoDbDerivedRowsHigh` warns at 80% first, so this means that warning was missed | `max(geodb_derived_rows)` against `max(geodb_derived_rows_max)` (PromQL via the apiserver proxy); raise `derived_rows_max` in ConfigMap `geodb-serve-config` (one serve restart; section 2d). Do not restart `geodb-0` ahead of that change, since a restart does not make room |
| `GeoDbDerivedViewFailures` | `geodb_derived_view_failures_total` rose in 15m (warning): a derived view failed to build or refresh | `$K logs geodb-0 --tail=200` for the failing view name, then `geodb_derived_collection_rows` by `collection` for a collection that stopped growing. Do not restart `geodb-0` before reading the log line; a restart rebuilds the view and hides the cause |
| `GeoDbStoreFenced` | `geodb_store_fenced` is 1 for 1m (critical): serve hit a failed or unsafe write, or found bad data, and refuses every write until the store reopens. Reads still work, and the pod stays Ready, so nothing restarts it | Read the cause. The feeder holds its position and retries, so leave it running. Do not restart on a full or failing volume or on corruption. See "GeoDbStoreFenced" below |
| `GeoDbStoreFoldRefused` | `geodb_store_fold_refused_total` rose in 15m (warning; must stay 0): Phase 1 staging rejected an atomic `commitSerial` Branch fold before any log write or shared mutation, so the store did not fence | `geodb_store_fenced` must still be 0; `$K logs geodb-0 --tail=200` and the owner-capacity metrics for why staging refused the fold (see ISS-837, ISS-838-417). Do not treat it as a fence or restore from backup: nothing was written |
| `GeoDbRankedReadsServeFallbackHigh` | more than 10% of ranked reads listed in `GEODB_RANKED_READS_SERVE` (`typeCounts`, `bestOrder`, `entityColumns`, `trending`, `feeds`) fell back to Postgres over 15m (`>= 20` `source="geodb"` + fallback answers, `for: 5m`, warning; silent while `GEODB_RANKED_READS_SERVE` is unset) | `sum by (reason) (increase(gaia_api_ranked_read_serve_fallback_total{read="<read>"}[15m]))` to separate lag (`lag`, `lag_unknown` — check `geodb_feeder_applied_block_puts_total` and `geodb_feeder_consumer_lag`), geo-db errors/timeouts (`timeout`, `error`, `overloaded`, `client_failed`, `bad_request` — `$K logs deploy/api --tail=200` and `$K logs geodb-0 --tail=100`), and declines (`no_source` for `trending`/`feeds`, `not_served`, `too_many_spaces`, `unmapped_space`, `serve_revision`, `resource_exhausted`); revert via §13.4 S3 (`GEODB_RANKED_READS_SERVE=`) if sustained. Do not restart `geodb-0` or raise `GEODB_RANKED_READS_SERVE_MAX_LAG_BLOCKS` / `GEODB_RANKED_READS_SERVE_TIMEOUT_MS` to silence it |
| `GeoDbHostPoolHeadroomLow` | `geodb_host_pool_priced_peak` over 80% of `geodb_host_pool_records_max` for 15m (warning): one Edit since the last open priced most of the host pool; the peak is a high-water mark, so it clears only at a serve restart | `max(geodb_host_pool_priced_peak) / max(geodb_host_pool_records_max)` (PromQL via the apiserver proxy). An Edit priced past the max is refused ResourceExhausted for good (owner=identity_table row=none) and no checkpoint makes room. Split the feeder's largest Edits or enlarge the pool's share in `serve.cfg` (one serve restart); do not restart `geodb-0` just to clear the peak |
| `GeoDbHostPoolRefused` | `geodb_host_pool_refused_total` rose in 15m (warning): an Edit was refused for a price past the host pool, terminal by design (owner=identity_table row=none), so a retry is refused the same way | compare `geodb_host_pool_priced_peak` with `geodb_host_pool_records_max`; `$K logs geodb-0 --tail=200` for the refusal line. Split the Edit at the feeder or enlarge the pool (one serve restart). Do not replay the Edit unchanged and do not restart the feeder without Patrick's OK |
| `GeoDbSpacesNearCap` | `geodb_spaces_in_use / geodb_spaces_max` over 0.85 for 1h (warning; 82.4% on 2026-12-08, 1687 of 2047, growing about 5 a day, so about 70 days to full): a founding past the max is refused ResourceExhausted, so the feeder dead-letters `space_cap` and a new Space gets no geo-db copy | `max(geodb_spaces_in_use)` against `max(geodb_spaces_max)` (PromQL via the apiserver proxy). Raising `spaces` in ConfigMap `geodb-serve-config` (`serve.cfg`; one serve restart) is a decision, not a bump: the medium profile cap is a code result (Heads ladder, `sizing.ladderFor` to `budget.derive`), and an open whose `spaces` is too large for the grant fails `InvalidConfig` naming `heads_pool_carving`. Per-profile caps (W-ZCKA, falling slightly with device memory): tiny 46..27, small 304..246, medium 2,916 (no reading) / 2,903 (7 GiB pod, today's) / 2,877 (16 GiB) / 2,846 (64 GiB), large 24,661..24,555. Stay under about 2,900 on the 7Gi medium pod or move to a bigger profile first. Do not restart `geodb-0` ahead of the config change |
| `GeoDbSpacesCapCritical` | `geodb_spaces_in_use / geodb_spaces_max` over 0.95 for 15m (critical): new Spaces are about to be refused | same as `GeoDbSpacesNearCap`; the table is nearly full, so decide the profile or `spaces` change now. Do not set `spaces` past the profile cap above (medium 7Gi about 2,903), because the restart would refuse to open |
| `GeoDbActivityNodesLow` | `geodb_spaces_in_use` over 0.8 of `geodb_store_activity_nodes_max` for 15m (warning; 2,101 of 4,014 on 2026-12-27): every Space in active use holds at least one activity-table node, so writes wait on evictions more often as the two get closer | `max(geodb_spaces_in_use)` against `max(geodb_store_activity_nodes_max)`; `geodb_store_activity_nodes_used` sits near seven eighths of the max on a full store and is not the signal. The node count is carved at open from the budget profile and the configured `spaces`, so it changes only with a config or profile change and a serve restart. Check `geodb_spaces_openable_max` too |
| `GeoDbWorkOpenRowsHigh` | `geodb_work_open_rows / geodb_work_open_rows_max` over 0.8 for 15m (warning): open (pending plus in-progress) work units are near the cap, so new units will be refused | `geodb_work_pending` and `geodb_work_in_progress` for a stalled consumer first; only then raise `work_open_rows_max` in `serve.cfg` (one serve restart). Do not raise the cap to hide a stalled consumer |
| `GeoDbApiServeFallbackHigh` | `> 10%` of geo-db reads for a served `api` family (`governance` or `versions`, `GEODB_GOVERNANCE_SERVE` / `GEODB_VERSIONS_SERVE`, §13.2 S1/S2) fell back to Postgres over 15m (`>= 20` total answers in `gaia_api_geodb_serve_total` + `gaia_api_geodb_serve_fallback_total`, `for: 8m`, warning; silent while both switches are off) | `sum by (read, reason) (increase(gaia_api_geodb_serve_fallback_total{family="<family>"}[15m]))`: `shadow_off`, `no_comparison`, `stale`, `mismatch`, `unsupported` mean the shadow match ledger is not holding; `timeout`/`error` mean `geodb-0` is slow or down (`$K logs geodb-0 --tail=100`, `$K logs deploy/api --tail=200`); `differs` means an unmapped id. If `timeout`/`error`/`differs` dominate, roll back per §13.4 S1/S2 (`$K set env deployment/api GEODB_GOVERNANCE_SERVE=0` or `GEODB_VERSIONS_SERVE=0` + manifest revert PR). Do not disable the family's shadow to silence it (every read becomes `shadow_off`) and do not restart `geodb-0` without checking serve health first |
| `GeoDbDeliveryWorkerLeaseLost` | `delivery_worker_geodb_acks_total{namespace="gaia", job="delivery-worker", result="lease_lost"}` increased over 15m (`for: 5m`, warning; active only when `DELIVERY_WORKER_CLAIM_SOURCE=geodb`, §13.2 S5): a claimed work unit outlived its lease (`DELIVERY_WORKER_CLAIM_LEASE_SECS`, default 300s) before `retry`/`fail` settled it, so another worker may re-deliver the same notification | Compare `sum by (result) (increase(delivery_worker_geodb_acks_total[15m]))` against `sum(increase(delivery_worker_geodb_claimed_total[15m]))` and check `$K logs deploy/delivery-worker --tail=200` for slow webhook deliveries or `geodb-client` pipe errors (`result="error"`). If sustained or causing duplicates, revert per §13.4 S5 (`$K set env deployment/delivery-worker DELIVERY_WORKER_CLAIM_SOURCE=` + manifest revert PR). Do not enable `GEODB_OUTBOX_SHADOW_READ` alongside `DELIVERY_WORKER_CLAIM_SOURCE=geodb` (both consume the same work class) and do not restart `geodb-0` to clear leases |
| `GeoDbSearchIndexerServeFallbackHigh` | more than 10% of `search-indexer` geo-db reads (`read` in `SEARCH_INDEXER_GEODB_SERVE`, `>= 20` served+fallback in 15m, `for: 5m`, warning; `geodb-serve-fallback-alerts.yaml`) fell back to Postgres (`search_indexer_geodb_serve_fallback_total` vs `search_indexer_geodb_serve_served_total`) | `sum by (reason) (increase(search_indexer_geodb_serve_fallback_total{read="<read>"}[15m]))` and `$K logs statefulset/search-indexer --tail=200` (`applied_block` reasons: `error`, `no_row`, `stale` > `SEARCH_INDEXER_GEODB_SERVE_APPLIED_BLOCK_MAX_AGE_SECS` [300s], `no_baseline`; `entities_for_spaces` reasons: `error`, `space_not_loaded`, `too_large`, `batch_too_large`, `bad_id`); also check `geodb-0` and feeder applied-block freshness (§13.4 S6). Do not flip `SEARCH_INDEXER_GEODB_SERVE` (or add `entities_for_spaces`) or restart `geodb-0` / `geodb-feeder` without Patrick's OK; Postgres is still answering every fallback |
| `GeoDbMigrateJobFailed` | `kube_job_status_failed{job_name=~"geodb-migrate.*"} > 0` for 5m (critical): a `geodb-migrate-*` Job has a failed pod, so the store may be half migrated | `$K logs job/<job_name>` and `$K describe job <job_name>` (OOMKill, full volume, a store that fails to open, a missed deadline). `sts/geodb` must stay scaled to 0 until the cause is understood. Delete the Job only once understood; the alert clears when the Job is gone. Do not scale `geodb` back up over a half-migrated store |
| `GeoDbFeederDeleteRelationPredatesWindow` | `geodb_feeder_translate_total{counter="deleteRelation-predates-window"}` rose by more than 5 in 1h (or appeared above 5 on a new series; `info`, no `for:` hold): `geodb-feeder/src/translate.ts` skipped `deleteRelation` ops whose statement id was not in the feeder's journal (`!ctx.knownStmt(sid)`) rather than sending `set_active = false`. A steady trickle is expected for relations created before the backfill floor; a sustained rise points to a missing `createRelation` in the journal or a backfill/replay gap | `sum by (counter) (increase(geodb_feeder_translate_total{namespace="gaia", job="geodb-feeder", counter=~".*-predates-window"}[1h]))` and `$K logs deploy/geodb-feeder --tail=200`; also check `GeoDbFeederOffsetGaps` and `GeoDbFeederDeadLetters` for a replay or offset gap. Do not restart `deploy/geodb-feeder` (or exec into its pod) without Patrick's OK — a restart does not backfill missing journal entries or recover a replay gap |
| `ApiGeoDbCardShadowDiffs` | more than 1% of non-failed shadow entity-card comparisons (`gaia_api_geodb_card_shadow_total{namespace="gaia", job="api", result=~"only_postgres\|only_geodb\|both"}` / `result!="failed"`) differed from Postgres over 30m (`for: 30m`, warning, `monitoring/k8s/v2/geodb-card-alerts.yaml`, emitted by `api/src/geodb/service.ts` while `entityCards` is in mode `"shadow"`) | `sum by (result) (rate(gaia_api_geodb_card_shadow_total{namespace="gaia", job="api"}[30m]))` to split `only_postgres` / `only_geodb` / `both`, check `geodb:feeder_behind_seconds` and `GeoDbFeederDeadLettersGrowing` to rule out lag or dead letters, and read `$K logs deploy/api --since=15m \| grep "geodb card diff"` (each warn logs `entityId`, `spaceId`, counts, and up to 5 sample statements per side). Do not flip `entityCards` to `"on"` in ConfigMap `geodb-read-source` while this fires, do not set it to `"off"` just to silence the alert, and do not restart `geodb-0` or `deploy/geodb-feeder` (restarting does not repair divergent rows; feeder restarts require Patrick's OK) |
| `GeodbLiveClaimQueueParking` | `sum(rate(geodb_requests_parked_by_cause_total{namespace="gaia", job="geodb", class="live", cause="claim_queue_cap"}[10m])) > 10` for 30m (warning): live reads wait for a claim slot until the gateway deadline (1500 ms) expires, which shows up as shadow `failed: timeout` (the 12-08 W-ZCGQ finding: 99.99% of 439k parks in 6h were `claim_queue_cap`). 48h baseline of this rate: median 1.2/s, p90 12/s, peak 87/s, in bursts | cause split: `sum by (class, cause) (increase(geodb_requests_parked_by_cause_total{namespace="gaia", job="geodb", session=""}[6h]))` (see "Park counters" in the latency-tail section). Shadow share: `GatewayShadowTimeoutShareHigh` and `sum by (field) (increase(gaia_api_gateway_shadow_failed_total{namespace="gaia", job="api", reason="timeout"}[6h]))`. Pool: `geodb:workers_busy_max:max5m` against `geodb_workers_pool_size`, and `geodb_worker_queue_depth_max` (60 s peak worker queue depth; 151 at its 6h peak on 12-08, pool size 8). Method: outbox W-ZCGQ (slow-request log lines by park state, `kubectl logs geodb-0`). `claim_queue_cap` is clamped to the worker count, so raising it alone does nothing; lower the shadow burst (`GATEWAY_SHADOW_*_PER_SECOND` is per api pod, ~29 pods) or add a shadow lane in geo-db. Do not restart `geodb-0` to clear it |
| `GatewayShadowComparedVolumeBelowFloor` | `sum by (field) (increase(gaia_api_gateway_shadow_total{namespace="gaia", job="api", result=~"match|mismatch", field=~"relations|entity|entities|spaces|space|relation|relationsConnection|entitiesOrderedByProperty"}[12h])) < 2500` for 6h, and only once the oldest api pod is over 12h old (`kube_pod_start_time`), so after an api roll it cannot fire for 12h (plus the 6h hold) while new counters fill the window (warning): one of the eight fields #2422 cut is comparing under the rate the Friday 10k compared / 48h bar needs (5,000 a day). 12-08 24h compared counts at the mixed old and new rates: space 9.2k, relationsConnection 10.2k, entitiesOrderedByProperty 9.0k, entities 11.5k, spaces 18.5k, relations 22.7k, relation 22.8k, entity 28.7k, so none was under yet, but the 24h window still held pre-cut hours | per-result split: `sum by (result) (increase(gaia_api_gateway_shadow_total{field="<field>"}[12h]))`: `refused_busy` or `failed` means samples are skipped or timing out (see `GeodbLiveClaimQueueParking`); otherwise the sample rate is too low for the traffic. Rates are `GRAPHQL_GATEWAY_SHADOW_SAMPLE_BY_FIELD` in `api/k8s/v2/api.yaml`; raising one loads geo-db and is the lead's call, not this alert's. The field list lives only in the rule expr in `geodb-gateway-shadow-volume-alerts.yaml` |
| `ApiGraphqlResponseBudgetNearCeiling` | `sum(increase(gaia_api_graphql_response_budget_exceeded_total{namespace="gaia", job="api"}[1h])) > 30` for 30m (info, `monitoring/k8s/v2/api-capacity-alerts.yaml`, emitted by `api/src/kg/responseBudgetPlugin.ts`): responses reaching `GRAPHQL_RESPONSE_BYTE_LOG_THRESHOLD` (10 MB) are running well above the 7-day normal (1h increase on 2026-12-08: p50 4, p99 10, max 14), so responses are growing toward the 40 MB ceiling and `ApiGraphqlResponseBudgetRefused` may follow | `sum by (pod) (increase(gaia_api_graphql_response_budget_exceeded_total{namespace="gaia", job="api"}[1h]))` and the refused counter `gaia_api_graphql_response_budget_refused_total`; `$K logs deploy/api --since=1h` for the warned query and size, then find the caller (see the Railway caller note). Tuning is the `GRAPHQL_RESPONSE_BYTE_LOG_THRESHOLD` / `GRAPHQL_RESPONSE_BYTE_CEILING` env values, not code; do not raise the ceiling to silence it |
| `ApiGraphqlResponseBudgetRefused` | `sum(increase(gaia_api_graphql_response_budget_refused_total{namespace="gaia", job="api"}[10m])) > 0` for 5m (warning, `monitoring/k8s/v2/api-capacity-alerts.yaml`, emitted by `api/src/kg/responseBudgetPlugin.ts`): the API refused GraphQL responses whose estimated size reached `GRAPHQL_RESPONSE_BYTE_CEILING` (40000000 in `api/k8s/v2/api.yaml`), so a client got an error instead of data. 7-day increase on 2026-12-08 was 0, so any rise is new | `sum by (pod) (increase(gaia_api_graphql_response_budget_refused_total{namespace="gaia", job="api"}[1h]))` and the early-warning counter `gaia_api_graphql_response_budget_exceeded_total` (reached the log threshold, not refused); `$K logs deploy/api --since=15m` for the refused query and size, then find the caller (see the Railway caller note). Tuning is the `GRAPHQL_RESPONSE_BYTE_CEILING` env value in `api/k8s/v2/api.yaml`, not code, and it is a deliberate memory guard (about 25 Mi per MB of response against a 2 GiB pod limit); do not raise it to silence the alert |
| `GovernanceShadowShedGrowing` | shed is at least 20 in 30m and at least 25% of the surface's attempts (`sum by (surface) (increase(gaia_api_governance_shadow_unsupported_total{namespace="gaia", reason="shed"}[30m])) >= 20`, divided by `shadow_total` minus `reason="rate_limited"` over the same 30m, `>= 0.25`) for 10m (info, `monitoring/k8s/v2/governance-shadow-alerts.yaml`, `surface` = `detail\|list`): the API's geo-db client pool was saturated so the proposal-status shadow (`api/src/proposals/governance/shadow.ts`) dropped comparisons (`reason="shed"`, distinct from the pod's own `cap` or `rate_limited`). Info only: the shadow never changes a user response, it just compares less. A few sheds per hundred comparisons is normal on this pool (7-day back-test 12-02..12-09: shed share peaked at 12.7% detail, 9.6% list, 15.6% active_member) and does not alert; the old count rule (>= 5 in 30m) fired about half the time on it | Compare `governance:shadow_unsupported:increase1h` by `reason` (`sum by (surface, reason) (increase(gaia_api_governance_shadow_unsupported_total{namespace="gaia"}[1h]))`), check `histogram_quantile(0.99, sum by (le) (rate(gaia_api_geodb_queue_wait_seconds_bucket{namespace="gaia"}[15m])))`, `$K logs deploy/api --tail=200`, and `geodb-0` saturation (`GeoDbWorkerPoolSaturated`) before reading the shadow match rate. Do not restart `deploy/api` or `geodb-0`, do not flip governance flags, and do not raise `maxInFlight` to silence it (shedding protects the shared geo-db client pool) |
| `GovernanceQueriesShadowShedGrowing` | shed is at least 20 in 30m and at least 25% of the query's attempts (`sum by (query) (increase(gaia_api_governance_queries_shadow_unsupported_total{namespace="gaia", reason="shed"}[30m])) >= 20`, divided by `queries_shadow_total` over the same 30m, `>= 0.25`) for 10m (info, `monitoring/k8s/v2/governance-shadow-alerts.yaml`, `query` = `detail\|list\|active_member\|active_editor`): the API's geo-db client pool was saturated so the governance queries shadow (`api/src/proposals/governance/queriesShadow.ts`) dropped comparisons (`reason="shed"`, distinct from the pod's own `cap`). Info only: the shadow never changes a user response, it just compares less | Compare `governance:queries_shadow_unsupported:increase1h` by `reason` (`sum by (query, reason) (increase(gaia_api_governance_queries_shadow_unsupported_total{namespace="gaia"}[1h]))`), check `histogram_quantile(0.99, sum by (le) (rate(gaia_api_geodb_queue_wait_seconds_bucket{namespace="gaia"}[15m])))`, `$K logs deploy/api --tail=200`, and `geodb-0` saturation (`GeoDbWorkerPoolSaturated`) before reading the queries shadow match rate. Do not restart `deploy/api` or `geodb-0`, do not flip governance flags, and do not raise `maxInFlight` to silence it (shedding protects the shared geo-db client pool) |
| `GeoDbDataVolumeFillingFast` | `data-geodb-0` free space forecast to reach zero within 24h on both its 6h and 1h trends (`predict_linear`), for 90m (warning); fires before the 75% and 90% alerts | `kubelet_volume_stats_available_bytes{persistentvolumeclaim="data-geodb-0"}` over 6h to see the slope, then find the writer (a migrate or snapshot spool, a runaway store) from the geo-data-volume section above. Stop the writer or grow the PVC (online, never shrink). Never restart `geodb-0` to free space |
| `ApiGeoDbWorkerHandshakeTimeouts` | over a fifth of the api's `geodb-client` worker starts failed with `reason="timeout"` over 10m, for 30m (warning; back-test 12-03 to 12-08 fired 5 times, including the 12-04 restart storm); a short burst after an HPA scale-up is expected and does not page | `sum by (reason) (rate(gaia_api_geodb_worker_start_failed_total[10m]))`, then geodb-0 load (`GeoDbWorkerPoolSaturated`, `GeoDbParkWaitSustained`) and `$K logs geodb-0 --tail=100`. geodb-0 is not answering new workers, so do not add api replicas and do not restart `geodb-0` |
| `ApiEventLoopLagHigh` | an api pod's event-loop lag p99 (`gaia_api_event_loop_lag_seconds`, 100 ms timer) exceeded 250 ms over 5m, for 10m (warning, per pod, `monitoring/k8s/v2/api-capacity-alerts.yaml`) | `$K top pod <pod>` and `$K logs <pod> --tail=200` for CPU throttling, GC/heap pressure, or expensive GraphQL queries (`High GraphQL query cost`, `first: 1000`); compare `histogram_quantile(0.99, sum by (pod, le) (rate(gaia_api_event_loop_lag_seconds_bucket{namespace="gaia", job="api"}[5m])))` across pods to see whether one pod or the whole fleet is stalled |
| `ApiGeoDbRowSkippedJump` | `gaia_api_geodb_row_skipped_total` for a `reason` (`statement_referrer`, `statement_entity`, `statement_hit`) jumped to more than 3x its 6h baseline with at least 50 skipped rows in 15m, for 10m (info, `monitoring/k8s/v2/geodb-card-alerts.yaml`): a skipped row is a `statement:<hex>` cell returned where a Postgres-shaped caller needs an entity id | `sum by (reason) (rate(gaia_api_geodb_row_skipped_total[15m]))` and the "Skip counters" row on `geodb-gateway-shadow-dashboard`; inspect recent feeder writes or schema changes that introduced statement-targeted relations or search hits. Do not flip read sources or restart `geodb-0` on an info jump alone |
| `GatewaySearchComparedLow` | the search shadow's compared share (`gaia_api_gateway_shadow_search_total{outcome="compared"}` over all search outcomes except `probe_no_hit`, plus non-compared `gaia_api_gateway_shadow_total`) under 0.95 for 30m with at least 100 shadow reads (warning); the Friday search bar | `sum by (outcome) (increase(gaia_api_gateway_shadow_search_total{field="search"}[30m]))` and `sum by (result) (increase(gaia_api_gateway_shadow_total{field="search"}[30m]))` for the non-compared cause (failed, refused_busy, unsupported_selection). `probe_no_hit` is the in-pod probe's deliberate no-hit query, empty on both sides; it is a liveness check and is left out of the denominator (organic `both_empty` stays counted; `gaia:search_compared_ratio_with_probe_no_hit:rate1h` keeps it in). A single roll can dip it, which the 30m hold absorbs. Do not change the search serve mode or the bar to quiet it |
| `GatewayShadowComparedStalled` | at least 200 shadow requests for a field in 1h and none compared (no match, mismatch, both_empty, postgres_empty; search and searchConnection count in `gaia_api_gateway_shadow_search_total{outcome=~"compared|both_empty|postgres_empty"}`), for 15m (warning); only fields with a shadow mounted | `sum by (result) (increase(gaia_api_gateway_shadow_total{field="<field>"}[1h]))` to see whether every sample was skipped, shed, failed or unsupported (section 7). Do not flip the field's read source to compensate |
| `GatewayServeTruncatedHigh` | more than 5% of a served field's operations over 15m declined as truncated (the page hit its default cap, so geo-db handed the operation to Postgres), at least 20 served, for 15m (warning); a by-design decline that `GatewayServeFallbackHigh` does not count | find the page shape with `sum by (shape) (increase(gaia_api_gateway_serve_truncated_total{field="<field>"}[15m]))`; see §13 |
| `SearchTieKeysTimeoutShareHigh` | more than 10% of ranked searches' `tie_keys` reads passed their deadline over 1h, at least 100 reads, for 30m (warning); ties are then broken in geo-db's order, which depresses search top1 | split serve from shadow with `sum by (path) (increase(gaia_api_search_tie_keys_timeout_total[1h]))`; see §7 |
| `GeoDbAdmissionCeiling` | `geodb_claims_refused_by_cause_total{cause="ceiling"}` rose in 15m (warning): a class hit its admission ceiling and geo-db refused requests at admission. This is load, not a bug, and is separate from `geodb_claims_refused_total` (the pool) and `geodb_claims_short_total` (mid-flight) | `sum by (class) (increase(geodb_requests_refused_total[15m]))` to find the class, then `geodb_claims_in_use` against `geodb_claims_in_use_max` for that class (PromQL via the apiserver proxy); `$K logs geodb-0 --tail=100` for who is sending the load. Do not raise a class ceiling to quiet it (see the api load-shedding note: the ceiling is deliberate) and do not restart `geodb-0` |
| `GeoDbAdmissionClaimOverClamp` | `geodb_claims_refused_by_cause_total{cause="claim_over_clamp"}` rose in 15m (info): a read priced above the service's claim was refused by design, so one oversized query makes this nonzero legitimately. Info until a week of scrapes gives a baseline, then tighten to warning | `sum(increase(geodb_claims_refused_by_cause_total{cause="claim_over_clamp"}[15m]))` and whether it repeats across several 15m windows; one blip is one oversized query. A steady rate means a caller keeps sending reads too big for the claim: find it in the `api` logs (`$K logs deploy/api --tail=200`). Do not raise the service claim or the clamp to silence it |
| `ProposalDiffShadowFailedRatioHigh` | More than 5% of attempted proposal-diff shadow reads (`gaia_api_proposal_diff_shadow_total{result=~"match\|mismatch\|failed"}`, excluding `unsupported`) failed over 1h (`>= 20` attempted, `for: 30m`, warning); silent while `GEODB_PROPOSAL_DIFF_SHADOW` is off | `sum by (why) (increase(gaia_api_proposal_diff_shadow_failed_total{namespace="gaia", job="api"}[1h]))` (`timeout`, `client_failed`, `bad_request`, `non_geodb`) and `sum by (result) (increase(gaia_api_proposal_diff_shadow_total{namespace="gaia", job="api"}[1h]))`; check `geodb-0` health and `$K logs deploy/api --tail=200` for `proposal diff shadow failed`. The shadow never changes or delays responses; do not restart `geodb-0` to clear it |
| `ProposalDiffShadowMismatchRatioHigh` | More than 5% of compared proposal-diff shadow reads (`gaia_api_proposal_diff_shadow_total{result=~"match\|mismatch"}`, excluding `failed` and `unsupported`) had at least one base-side statement missing from geo-db over 1h (`>= 20` compared, `for: 30m`, warning); silent while `GEODB_PROPOSAL_DIFF_SHADOW` is off | `sum by (field) (increase(gaia_api_proposal_diff_shadow_mismatch_total{namespace="gaia", job="api"}[1h]))`, `sum by (outcome) (increase(gaia_api_proposal_diff_shadow_statements_total{namespace="gaia", job="api"}[1h]))`, `sum by (resolved) (increase(gaia_api_proposal_diff_shadow_base_total{namespace="gaia", job="api"}[1h]))`, and `$K logs deploy/api --tail=200` for `proposal diff shadow mismatch`; check `geodb:feeder_behind_seconds` and whether historical diffs fell back from `edit_id` to `timestamp` (whole-second vs nanosecond boundary). The shadow is read-only; do not flip any serve flag or restart `geodb-0` |
| `RelationLookupShadowFailedRateHigh` | More than 5% of compared relation-lookup shadow reads (`gaia_api_relation_lookup_shadow_total{result=~"match\|mismatch\|failed"}`, excluding `unsupported`) failed over 1h (`>= 20` compared, `for: 30m`, warning, `monitoring/k8s/v2/relation-lookup-shadow-alerts.yaml`). Shadow is fire-and-forget and never changes a response, but failing comparisons blind `GEODB_VERSIONS_SERVE`'s match ledger | `sum by (reason) (increase(gaia_api_relation_lookup_shadow_failed_total{namespace="gaia", job="api"}[1h]))` (`timeout`, `client_failed`, `cooling_down`, `revision_skew`, `other`) and `sum by (result) (increase(gaia_api_relation_lookup_shadow_total{namespace="gaia", job="api"}[1h]))`; check `$K logs geodb-0 --tail=100` and `api` logs. Do not flip `GEODB_VERSIONS_SERVE` to on while this fires |
| `RelationLookupShadowMismatchRateHigh` | More than 5% of compared relation-lookup shadow reads (`gaia_api_relation_lookup_shadow_total{result=~"match\|mismatch\|failed"}`, excluding `unsupported`) mismatched Postgres over 6h (`>= 20` compared, `for: 30m`, warning, `monitoring/k8s/v2/relation-lookup-shadow-alerts.yaml`) | `sum by (field) (increase(gaia_api_relation_lookup_shadow_mismatch_total{namespace="gaia", job="api"}[6h]))` (`from_entity`, `missing_in_geodb`, `extra_in_geodb`) and `sum by (outcome) (increase(gaia_api_relation_lookup_shadow_relations_total{namespace="gaia", job="api"}[6h]))`; check `api` logs for `"relation lookup shadow mismatch"` and feeder freshness (`GeoDbFeederAppliedAgeHigh`). Hold `GEODB_VERSIONS_SERVE` until the mismatch cause is resolved |
| `GeoDbSnapshot4hStale` | `time() - kube_cronjob_status_last_successful_time{namespace="gaia", cronjob="geodb-snapshot-4h"} > 6 * 3600`, or `absent(kube_cronjob_status_last_successful_time{namespace="gaia", cronjob="geodb-snapshot-4h"})` while `kube_cronjob_info{namespace="gaia", cronjob="geodb-snapshot-4h"}` is present, for 10m (warning, `monitoring/k8s/v2/geodb-snapshot-alerts.yaml`, series from `kube-state-metrics`): the 4-hourly `geodb-snapshot-4h` CronJob (`47 */4 * * *` UTC) has not succeeded in over 6h (or has never succeeded), independent of the daily `geodb-snapshot` run so a daily success cannot mask a broken 4-hourly CronJob | `$K get cronjob,job -l app=geodb-snapshot`, `$K get volumesnapshot -l app=geodb-snapshot --sort-by=.metadata.creationTimestamp`, and `time() - kube_cronjob_status_last_successful_time{namespace="gaia", cronjob="geodb-snapshot-4h"}`; inspect `$K logs job/<failed-job>` for `readyToUse` timeouts or `CAP HIT` against DigitalOcean's 25-per-volume snapshot cap on `geodb-feeder-state` or `data-geodb-0` (§9a), and take a manual pair (§9b) if needed. Do not delete older snapshot pairs blindly without verifying intact pairs, do not snapshot or restore only one PVC of a pair (or reverse the state-then-data order), and do not restart `geodb-0` or `deploy/geodb-feeder` |
| `EntityDiffShadowFailedRatioHigh` | More than 5% of compared+failed entity-diff shadow reads (`gaia_api_entity_diff_shadow_total{result=~"match\|mismatch\|failed"}`, excluding `unsupported`) failed over 1h (`>= 20` comparisons, `for: 30m`, per `route`: `entity_diff`, `review`, warning, `monitoring/k8s/v2/geodb-versioned-shadow-alerts.yaml`). Silent while `GEODB_ENTITY_DIFF_SHADOW` is off | `sum by (reason) (increase(gaia_api_entity_diff_shadow_failed_total{route="<route>"}[1h]))` and `sum by (result) (increase(gaia_api_entity_diff_shadow_total{route="<route>"}[1h]))`; check `geodb-0` health and `api` logs. The shadow never changes a response; do not restart `geodb-0` to quiet it |
| `EntityDiffShadowMismatchRatioHigh` | More than 2% of compared+failed entity-diff shadow reads (`gaia_api_entity_diff_shadow_total{result=~"match\|mismatch\|failed"}`, excluding `unsupported`) mismatched Postgres over 1h (`>= 20` comparisons, `for: 30m`, per `route`: `entity_diff`, `review`, warning, `monitoring/k8s/v2/geodb-versioned-shadow-alerts.yaml`). Silent while `GEODB_ENTITY_DIFF_SHADOW` is off | `sum by (field) (increase(gaia_api_entity_diff_shadow_mismatch_total{route="<route>"}[1h]))` (`after_missing`, `base_missing`, `removed_open`) and `geodb:feeder_behind_seconds` (feeder lag shows up as missing head statements); check `"entity diff shadow mismatch"` warn logs on `deploy/api` |
| `GeodbConsumerPositionWriteErrors` | `geodb_consumer_position_write_errors_total` increased over 5m while `geodb_consumer_position_writes_total` did not, held 15m, per `consumer` (warning, `monitoring/k8s/v2/geodb-consumer-position-alerts.yaml`). The error series only exists after the first error | Read the indexer's log (ranking-indexer, vote-indexer or notification-indexer, the `job` label) for `geodb_consumer_position.write_failed` (the error text is in the line); chart it on the gateway shadow dashboard row "Consumer position shadow". The indexer's own commits are unaffected; the position is only the stage-5 resume input. Do not flip any read source from it |
| `EntityAtVersionShadowFailedRatioHigh` | More than 5% of compared+failed entity-at-version shadow reads (`gaia_api_entity_at_version_shadow_total{result=~"match\|mismatch\|failed"}`, excluding `unsupported` and `absent_ok`) failed over 1h (`>= 20` comparisons, `for: 30m`, per `route`: `snapshot`, `enrich_names`, warning, `monitoring/k8s/v2/geodb-versioned-shadow-alerts.yaml`). Silent while `GEODB_ENTITY_AT_VERSION_SHADOW` is off | `sum by (reason) (increase(gaia_api_entity_at_version_shadow_failed_total{route="<route>"}[1h]))` and `sum by (result) (increase(gaia_api_entity_at_version_shadow_total{route="<route>"}[1h]))`; check `geodb-0` health, wire revision compatibility (`revision_skew`), and `api` logs. The shadow never changes a response; do not restart `geodb-0` to quiet it |
| `EntityAtVersionShadowMismatchRatioHigh` | More than 2% of compared+failed entity-at-version shadow reads (`gaia_api_entity_at_version_shadow_total{result=~"match\|mismatch\|failed"}`, excluding `unsupported` and `absent_ok`) mismatched Postgres over 1h (`>= 20` comparisons, `for: 30m`, per `route`: `snapshot`, `enrich_names`, warning, `monitoring/k8s/v2/geodb-versioned-shadow-alerts.yaml`). Silent while `GEODB_ENTITY_AT_VERSION_SHADOW` is off | `sum by (field) (increase(gaia_api_entity_at_version_shadow_mismatch_total{route="<route>"}[1h]))` (`only_postgres`, `only_geo_db`, `name`) and `geodb:feeder_behind_seconds`; check `"entity-at-version shadow mismatch"` warn logs on `deploy/api` (first 20 carry request identity) |
| `ApiProfileShadowFailedHigh` | `sum by (surface) (increase(gaia_api_profile_shadow_failed_total{namespace="gaia", job="api"}[30m])) / sum by (surface) (increase(gaia_api_profile_shadow_total{namespace="gaia", job="api", result=~"match\|mismatch\|failed"}[30m])) > 0.1` with at least 20 attempted comparisons (`match\|mismatch\|failed`, excluding `unsupported`) in 30m, for 15m (warning, `monitoring/k8s/v2/profile-shadow-alerts.yaml`): geo-db reads for the background profile shadow (`GEODB_PROFILE_SHADOW`) are failing on `surface` (`address`, `space`, or `batch`); Postgres answers are unaffected, but shadow comparison is blind | `sum by (surface, reason) (increase(gaia_api_profile_shadow_failed_total[30m]))` (`timeout`, `client_failed`, `cooling_down`, `revision_skew`, `other`), `$K logs deploy/api --tail=200 \| grep "profile shadow failed"`, and `$K get pod geodb-0` / `GeoDbWorkerPoolSaturated`; `revision_skew` indicates an api/geodb wire-version mismatch during a roll; do not restart `geodb-0` to quiet a shadow alert |

### GeoDbStoreFenced (geodb-serve-alerts.yaml)

The fence is held in serve's memory, so a new serve process clears it, and reopening the store settles the write that was
in doubt.

1. Leave the feeder running. It retries a write refused `StoreFenced` (backing off to 30 s) without moving its offsets,
   so it resumes on its own after step 4. Check that this is what its log says:

   ```bash
   $K logs deploy/geodb-feeder --since=5m | grep StoreFenced
   ```

   `apply failed, retrying` is right. `intent refused by geo-db, skipped` means the running image is older than that
   behavior (check this after a rollback too): each intent sent to a fenced serve is written to `errors.jsonl` and
   skipped, so stop the feeder now (`$K scale deploy/geodb-feeder --replicas=0`), start it again after step 4, and replay
   the lines with `StoreFenced` (§2b-quater, and read the chunk warning in §2b-quater-replay).

2. Read the cause (a restarted pod keeps the older lines in `/data/run/serve.log.1` to `.5`), and look at the volume:

   ```bash
   $K logs geodb-0 | grep 'store fenced:'
   $K exec geodb-0 -- df -h /data
   $K describe pod geodb-0          # volume attach or mount errors in Events
   ```

3. Decide.
   - A failed write or barrier, space free, no volume errors: restart (step 4).
   - Volume full: grow the PVC first (see "geo-db data volume" below). A serve restarted on a full volume may not open,
     which takes reads down too. Do not delete files under the live store.
   - Volume errors: do not restart while they continue, since reads work now. Take a snapshot (§9b) and get the infra
     owner.
   - The cause names corruption (`Corruption`): do not restart. Take a snapshot
     (§9b), keep the store as it is, and get the geo-db owner. Restoring is §9c.

4. Restart. There is one replica, so reads are down until serve has reopened.

   ```bash
   $K rollout restart statefulset/geodb && $K rollout status statefulset/geodb
   ```

   Check that `geodb_store_fenced` is 0. If it fences again, stop restarting and treat the volume or the store as bad.

5. Check that the feeder's consumer lag is falling (`geodb_feeder_consumer_lag`), or start it if it was stopped in
   step 1.

6. Writes that other services and Jobs sent during the fence were refused too:

   - A feeder-image backfill or replay Job waits and resumes like the feeder. `retract-statements`, `failover-repair` and
     the dead-letter replay stop after a few attempts and fail; run them again.
   - Cursor and derived-row mirrors and the scoring cronjobs drop a refused write and only count it
     (`geodb_cursor_mirror_errors_total`, `geodb_derived_mirror_*`). A later write of the same cursor or row replaces it;
     a row nothing writes again stays stale until its snapshot or backfill Job runs.
   - The notification outbox mirror drops a unit refused for 120 s or 30 attempts
     (`geodb_outbox_mirror_backlog_expired_total`). Delivery claims from Postgres, so no webhook is lost unless
     `DELIVERY_WORKER_CLAIM_SOURCE=geodb`.

### geo-db data volume (monitoring/k8s/v2/geodb-data-volume-alerts.yaml)

`GeoDbDataVolumeUsedHigh` (PVC `data-geodb-0` over 75% used for 15m, warning) and `GeoDbDataVolumeUsedCritical` (over 90%
for 10m, critical). At the rev-10 roll (11-26) the volume was 100Gi (105.36 GB) with 50.40 GB used (47.8%): the live
rev-10 store plus the kept `store-rev9`. First look: `K="kubectl --context do-nyc2-geo-testnet-k8s -n gaia"`, then a read
of `kubelet_volume_stats_used_bytes{persistentvolumeclaim="data-geodb-0"}` and, in a one-shot pod on the volume, `du -sh`
of each `store*` directory. Free space by deleting a kept rollback store only after its rollback window is over (the
migrate sections above name it), or grow the PVC (DigitalOcean volumes grow online, never shrink). Do not restart `geodb-0`.

### Feeder memory headroom (GeoDbFeederMemoryHeadroom)

The rule is `container_memory_working_set_bytes` (cAdvisor) divided by `kube_pod_container_resource_limits{resource="memory"}`
(kube-state-metrics) for container `feeder` in pods `geodb-feeder-*`, above 0.9 for 15m. Severity is warning and the rule has no
page route.

- What to read: the ratio and the two series in Prometheus; `$K top pod -l app=geodb-feeder --containers`; the restart count and
  last state (`OOMKilled`) from `$K get pod -l app=geodb-feeder -o wide` and `$K describe pod -l app=geodb-feeder`; the feeder log
  for what it was doing (a relation seed, a large replay) and the dead-letter counter. The working set includes the Node heap, the
  `geodb-client` child and page cache, so it can sit above the heap size.
- Sizing history: #1551 set a 3584 MB heap (`--max-old-space-size=3584`) in a 4Gi limit; #1557 raised it to a 6144 MB heap in a
  7Gi limit (request 3Gi) for the relation-seed journals, which is what `geodb/k8s/v2/geodb-feeder.yaml` and the live Deployment hold. Keep the
  heap below the limit with room for the child process. The 90% line is therefore about 6.3 GiB against 7Gi.
- What raising the limit touches: `resources.limits.memory` on the `feeder` container in `geodb/k8s/v2/geodb-feeder.yaml`, and the heap in
  `NODE_OPTIONS` beside it (raise both together; the heap alone does not help). Applying it rolls the Deployment (strategy
  `Recreate`: the feeder is down for the restart and resumes from `/data/feeder/offsets.json`), and the pod must still fit on its
  node, so check the node's allocatable memory first. It does not touch serve (`geodb-0`) or the volume.
- Never restart serve (`statefulset/geodb`, pod `geodb-0`) during a seed: the seed and replays write through it, and a restart
  mid-seed drops the connection the feeder retries against and can leave the seed to be re-run. Restart or resize only the feeder, and
  wait for a seed to finish first.

### serve's own metrics and the outbox mirror (geodb-serve-alerts.yaml)

serve prints `GET /metrics` only on an HTTP listener. The supervisor opens one (`listen = http:0.0.0.0:9091 admits=anonymous routes=metrics,version`,
no grant; `routes=` (geo-db 5fbf4ad5ee) refuses every route but /metrics and /version before a session opens, and
NetworkPolicy `geodb-ingress` also limits 9091 to the `monitoring` namespace) when `GEODB_METRICS_PORT` is set; geodb.yaml sets it and exposes port `metrics` on Service `geodb`, which the
hermes-metrics ServiceMonitor scrapes (job `geodb`). The supervisor is baked into the image, so the series appear only once a
geodb image built from this `supervisor.sh` is pinned and serve is rolled (an older image ignores the variable and the target
reads down). Series: `geodb_derived_rows`, `geodb_derived_rows_max`, `geodb_derived_collection_rows{collection}`,
`geodb_derived_refused_cap_total`. Since 5fbf4ad5ee serve also prints `geodb_work_rows`, `geodb_work_rows_max` and the rest of `geodb_work_*` while the work class is on. Alerts:
`GeoDbWorkRowsHigh` (work rows above 80% of the cap),
`GeoDbDerivedRowsHigh` (rows above 80% of the cap), `GeoDbOutboxMirrorErrors` and `GeoDbOutboxMirrorDropped`
(notification-indexer, port 9464, already scraped). With the mirror backlog on (gaia#1491) there are two more:
`GeoDbOutboxMirrorBacklog` (`geodb_outbox_mirror_backlog` above 0 for 10 m) and `GeoDbOutboxMirrorBacklogDropped`
(`geodb_outbox_mirror_backlog_dropped_total` or `geodb_outbox_mirror_backlog_expired_total` rose in 15 m).

#### GeoDbVotesCountMirrorLag (geodb-serve-alerts.yaml, gaia#1555)

Expression: `max(vote_indexer_votes_count_mirror_lag_seconds{namespace="gaia"}) > 600` for 15 m (warning, service `vote-indexer`).
The gauge is the newest `votes_count.updated_at` the vote-indexer's mirror was asked to send, minus the newest one whose rows
(collection 26 and its collection 33 pair) geo-db fully acknowledged, set after every mirror call. It is 0 while
`GEODB_DERIVED_MIRROR` is off, and it holds its last value through a quiet spell: a stall that starts with no vote after it shows up
as the next vote's lag, not as a rising line. Firing means geo-db's collections 26 and 33 trail Postgres (the notification poller and
any vote-tally read from geo-db are stale). Postgres is unaffected. Source: `scoring-service/vote-indexer/src/votes_count_mirror.rs`.

Read-only checks, in order of likelihood (`$K` = `kubectl --context do-nyc2-geo-testnet-k8s -n gaia`; kubectl is flaky, retry two or
three times; Prometheus through the apiserver proxy as in section 12). Never read Secret contents.

1. The mirror workload is stalled or restarting (the vote-indexer Deployment, metrics port 9464).
   - `$K get pod -l app=vote-indexer -o wide`: restart count, age, `Ready`. A restart re-copies the whole table (the start-up
     snapshot), so the lag spikes while it runs and falls when it ends; give it time before acting.
   - `$K logs deploy/vote-indexer --tail=200` for mirror errors. `increase(vote_indexer_votes_count_mirror_rows_total{collection=~"26|33"}[10m])`
     should be above 0 while votes arrive; flat while `vote_indexer_votes_count_mirror_source_newest_updated_us` is moving means the
     mirror is not delivering.
   - `kube_pod_container_status_last_terminated_reason{namespace="gaia",pod=~"vote-indexer.*"}` for OOMKilled.
2. geo-db serve is down or its pipe is refused.
   - `$K get pod geodb-0` and `$K logs geodb-0 --tail=100`; `up{job="geodb"}`.
   - `geodb_derived_mirror_errors_total`, `_unacknowledged_total` and `_dropped_total` with `{table="votes_count"}`: a rising
     `errors` or `unacknowledged` with serve up points at a refused put (collection 33 needs a geodb client at or after 19b75f0596;
     an older node refuses it and the rest of the call is dropped and counted).
   - `GeoDbFeederDown` or `GeoDbFeederStalled` firing at the same time confirms serve, not the vote-indexer.
3. The source table is not advancing (no new votes). This is the benign case:
   `vote_indexer_votes_count_mirror_source_newest_updated_us` is flat and `..._last_applied_updated_us` is equal or close to it.
   Because the gauge holds its last value, a high reading after a quiet spell is only real until the next vote. Check the
   vote-indexer's Kafka consumer lag (`sum(kafka_consumergroup_lag{consumergroup=~".*vote-indexer.*"})`) and whether votes are being
   produced at all.

What not to do:
- Never restart serve (`statefulset/geodb`, `geodb-0`) during a seed or replay: it drops the connection the feeder retries against
  and can leave the seed to be re-run. Wait for the seed to finish first.
- Do not restart the vote-indexer to clear the lag unless cause 1 is shown: the restart re-copies the whole table and adds load.
- Do not flip `GEODB_DERIVED_MIRROR` or any serve, claim-source or read flag to silence the alert.

#### GeoDbQueryPoolRetriesHigh (geodb-serve-alerts.yaml)

Expression: `sum(increase(geodb_query_pool_retries_total{namespace="gaia", job="geodb"}[30m])) / sum(increase(geodb_requests_finished_total{namespace="gaia", job="geodb", class=~"live|pinned", session=""}[30m])) > 0.05` with at least 100 finished `live|pinned` reads over 30m, held for 15m (`severity: warning`, `service: geodb`, no paging).

Every-Space entity point reads first try a small sub-run source pool (`Service.point_pool_sources`, default 528 sources against the 5,096 cap) to avoid carving a 40.7 MB claim for a few chains. When that small pool returns `ResourceExhausted`, serve resets the request and admits it once more at the full price, incrementing `geodb_query_pool_retries_total`. A sustained retry ratio above 5% means the small pool is too tight for the live chain count and point reads are paying double admission overhead.

Read-only checks:
1. Check retry volume and ratio in Prometheus:
   - `sum(increase(geodb_query_pool_retries_total{namespace="gaia", job="geodb"}[30m]))`
   - `sum(increase(geodb_requests_finished_total{namespace="gaia", job="geodb", class=~"live|pinned", session=""}[30m]))`
2. Check whether retries correlate with Space/chain growth, query-region pressure, or latency tail:
   - `geodb_spaces_in_use`, `geodb_requests_parked_by_cause_total{namespace="gaia", job="geodb", session=""}`, and `geodb_query_region_free_bytes`.
   - `$K logs geodb-0 --tail=200` for slow-request lines on `execute_query`.
3. Mitigation (only after confirming sustained retries): raise `point_pool_sources` in serve configuration (or set `point_pool_sources = 0` to restore full-price first-try admission).

### Gateway serve and shadow alerts (monitoring/k8s/v2/geodb-gateway-serve-alerts.yaml)

All 9 rules are `severity: warning`, `service: api`, `namespace: gaia`. The serve rules (`GatewayServeFallbackHigh`, `GatewayServeLatencyHigh`, `GatewayReadSourceAutoReverted`, `GatewayOnWithoutResolver`) stay silent while every field is `"off"` or `"shadow"`. Reverts use ConfigMap `geodb-read-source` (`read-source.json`) with a fresh `lastFlipAt` timestamp — no pod restart (§13.2 / §13.4).

| alert | means | first check | action |
| --- | --- | --- | --- |
| `GatewayServeFallbackHigh` | Failure-class fallbacks (`timeout\|overloaded\|client_failed\|bad_request\|error\|id_map`) > 10% of `gaia_api_gateway_served_total` over 15m (`>= 20` ops, `for: 8m`) for a field in mode `"on"`; translator/design declines (`args`, `selection`, `filter`, `definite_refusal`, `refused_busy`, `ranked_read_fallback`) are excluded | `sum by (reason) (increase(gaia_api_gateway_serve_fallback_total{field="<field>"}[15m]))`; check `$K logs geodb-0 --tail=100`, `api` logs, and `gaia_api_gateway_read_source_reverted{field="<field>"}` | Revert `<field>` to `"shadow"` in ConfigMap `geodb-read-source` with a fresh `lastFlipAt` (§13.4), then diagnose the failing reason before re-enabling |
| `GatewayServeLatencyHigh` | Served p99 (`gaia_api_gateway_serve_seconds_bucket{outcome="served"}`) > 250 ms (`GRAPHQL_GATEWAY_SERVE_TIMEOUT_MS`) over 15m (`>= 20` served in `gaia_api_gateway_serve_seconds_count{outcome="served"}`, `for: 8m`) | `histogram_quantile(0.99, sum by (le) (rate(gaia_api_gateway_serve_seconds_bucket{field="<field>", outcome="served"}[15m])))`; check `geodb-0` saturation (`GeoDbWorkerPoolSaturated`, `GeoDbParkWaitSustained`) and `api` HPA | Revert `<field>` to `"shadow"` in ConfigMap `geodb-read-source` with a fresh `lastFlipAt` (§13.4) before timeouts cascade into fallbacks or auto-revert |
| `GatewayReadSourceAutoReverted` | `max by (field) (gaia_api_gateway_read_source_reverted) > 0` (`for: 1m`): a pod latched `<field>` back to Postgres after crossing > 10% failure-class fallbacks or > 250 ms served p99 over 15m (min 100 ops/pod); persists across restarts via `reverted.<field>` | `sum by (reason) (increase(gaia_api_gateway_read_source_auto_revert_total{field="<field>"}[1h]))` and `kubectl -n gaia get cm geodb-read-source -o jsonpath='{.data.read-source\.json}'` | Traffic is already on Postgres. Patch `.fields.<field>` to `"shadow"` with a fresh `lastFlipAt` in ConfigMap `geodb-read-source`; keep `reverted.<field>` while diagnosing and clear it (`del(.reverted[$f])`, §13.2) only once ready to resume |
| `GatewayShadowFailing` | More than 10% of compared shadow reads (`result=~"match\|mismatch\|failed"`, excluding `refused_busy` and `unsupported_selection`) in `gaia_api_gateway_shadow_total` failed or mismatched over 1h (`>= 30` compared, `for: 30m`) | `sum by (result) (increase(gaia_api_gateway_shadow_total{field="<field>"}[1h]))` and `sum by (reason) (increase(gaia_api_gateway_shadow_failed_total{field="<field>"}[1h]))`; check feeder freshness and `geodb-0` health | Do not flip `<field>` to `"on"`. If load from a recently flipped sibling field is saturating `geodb-0`, revert that flipped field to `"shadow"` in ConfigMap `geodb-read-source` (with fresh `lastFlipAt`); if `<field>`'s own shadow is harmful, set `.fields.<field>` to `"off"` |
| `GatewayShadowFailedShareHigh` | More than 1.5% of compared shadow reads (`gaia_api_gateway_shadow_total`) failed (`result="failed"`, excluding mismatches) over 1h (`>= 100` compared and `>= 10` failed, `for: 30m`) — breaches the 1.5% failed bar | `sum by (reason) (increase(gaia_api_gateway_shadow_failed_total{field="<field>"}[1h]))`; check `geodb-0` logs, worker pool saturation, and recent `api` rolls | Hold any planned flip of `<field>` to `"on"`. If triggered after flipping another field to `"on"` (shared `geodb-0` contention), revert the flipped field to `"shadow"` in ConfigMap `geodb-read-source` with a fresh `lastFlipAt` |
| `GatewayShadowTimeoutShareHigh` | More than 50% of failed shadow reads (`gaia_api_gateway_shadow_failed_total`) over both 15m (`>= 10` failed) and 5m (`>= 5` failed, `for: 8m`) had `reason="timeout"` (also catches post-`api`-roll timeout bursts) | `sum by (reason) (increase(gaia_api_gateway_shadow_failed_total{field="<field>"}[15m]))`; check `$K get pods -l app=api` for a recent roll and `geodb-0` pool/queue metrics | If transient from an `api` roll, confirm it clears within about 5m of the burst ending; if sustained or caused by a flipped field saturating `geodb-0`, revert the flipped field to `"shadow"` in ConfigMap `geodb-read-source` with a fresh `lastFlipAt` |
| `GatewayShadowMismatchRateHigh` | More than 0.1% of compared shadow reads (`gaia_api_gateway_shadow_total`) mismatched (`result="mismatch"`) over 6h (`>= 1000` compared and `>= 5` mismatches, `for: 30m`; a `gateway <field> shadow mismatch first id` api log line names the first mismatching entity id per part per 10 minutes, ungated); `top_part` annotation names the leading mismatch part | Read `top_part` in the alert, then `sum by (part) (increase(gaia_api_gateway_shadow_mismatch_total{field="<field>"}[6h]))` and `sum by (result) (increase(gaia_api_gateway_shadow_total{field="<field>"}[6h]))`; check `geodb:feeder_behind_seconds` and dead letters | Block flipping `<field>` to `"on"` until the mismatch cause is fixed. If `<field>` was just reverted from `"on"`, keep `.fields.<field>` at `"shadow"` in ConfigMap `geodb-read-source` while investigating |
| `GatewayShadowSlowerThanPostgres` | geo-db shadow p99 (`gaia_api_gateway_shadow_geodb_seconds_bucket`) > 2x Postgres shadow p99 (`gaia_api_gateway_shadow_postgres_seconds_bucket`) for `field=~"search\|spaces"` over 1h (`>= 100` compared in `gaia_api_gateway_shadow_total`, `>= 20` for `search` and `searchConnection`, `for: 30m`); 5 s is the top bucket (lower bound) | Compare `histogram_quantile(0.99, sum by (le) (rate(gaia_api_gateway_shadow_geodb_seconds_bucket{field="<field>"}[1h])))` vs `..._postgres_seconds_bucket`; check `GeoDbWorkerPoolSaturated`, `GeoDbLexicalTypeaheadShareRefusalsHigh`, and recent rolls | Hold flipping `search` or `spaces` to `"on"`. If a flipped sibling field is contending on `geodb-0`, revert that flipped field to `"shadow"` in ConfigMap `geodb-read-source` with a fresh `lastFlipAt` |
| `GatewayReadSourceReloadFailing` | `sum by (reason) (increase(gaia_api_gateway_read_source_reload_failed_total[10m])) > 0` (`for: 10m`): the api cannot reload the `geodb-read-source` ConfigMap file for `<reason>` and silently keeps its last known good modes, so a flip or revert in the ConfigMap is not taking effect | `sum by (reason) (increase(gaia_api_gateway_read_source_reload_failed_total{reason="<reason>"}[10m]))`, the api logs for the reload warning, and `kubectl -n gaia get cm geodb-read-source -o jsonpath='{.data.read-source\.json}'` | Fix the ConfigMap content (valid JSON, known modes) or the mount; do not flip any field to silence the alert (§13) |
| `GatewayOnWithoutResolver` | `sum by (field) (increase(gaia_api_gateway_on_without_resolver_total[10m])) > 0` (`for: 1m`): `<field>` is `"on"` without a registered serve resolver, so the gateway answered from Postgres and kept shadowing | `sum by (field) (increase(gaia_api_gateway_on_without_resolver_total{field="<field>"}[10m]))` and inspect ConfigMap `geodb-read-source` (`read-source.json`) and `GRAPHQL_GATEWAY_FIELDS` on `deploy/api` | Immediately patch `.fields.<field>` back to `"shadow"` (or `"off"`) with a fresh `lastFlipAt` in ConfigMap `geodb-read-source` (§13.4) — or fix `GRAPHQL_GATEWAY_FIELDS` if set via env — until a serve resolver is deployed |

### Roll-excluded windows: scorecard, recording rules, and alert muting

An `api` Deployment rollout, a `geodb-0` pin roll or restart, or a `geodb-feeder` restart/scale-to-0 produces a short
burst of reconnects, cold client pipes, and shadow `failed` or tail-latency (`timeout` / `client_failed`) samples. A roll
window is recorded as a UTC `[start, end]` interval (`start` = ReplicaSet creation or workload stop, `end` = last new pod
ready + 120 s grace). How those windows are handled differs intentionally between the offline scorecard, Prometheus
recording rules/dashboards, and alert rules:

#### 1. Scorecard vs. recording rules and dashboards

- **Offline scorecard (minute-bucket exclusion, always paired with raw).** The read-only scorecard evaluates Prometheus
  `query_range` at `step=60s` (`increase(...[60s])`) over the evaluation window for `gaia_api_gateway_shadow_total`,
  `gaia_api_gateway_shadow_{geodb,postgres}_seconds_bucket`, `gaia_api_geodb_card_shadow_total`,
  `gaia_api_{geodb,postgres}_card_read_seconds_bucket`, and `gaia_api_gateway_shadow_search_*`. Each 60 s step `t` covers
  `(t-60, t]` and is excluded if it overlaps any listed roll window (`t > start` and `t - 60 < end`). The scorecard
  always prints **RAW (all minutes)** and **EXCL (roll-excluded minutes)** side by side, together with total/excluded/clean
  minute counts and raw vs. excluded failure counts, so exclusion never hides a sustained regression.
- **Prometheus recording rules and Grafana dashboards stay raw.** Recording rules (`monitoring/k8s/v2/gateway-metrics.yaml`,
  `geodb-freshness-alerts.yaml`, `geodb-serve-alerts.yaml`, `governance-shadow-alerts.yaml`) and the live scorecard
  dashboard (`monitoring/k8s/v2/geodb-gateway-scorecard-dashboard.yaml`) aggregate unfiltered Prometheus series over
  their lookback windows. Do **not** add roll-exclusion filters to recording rules:
  1. Prometheus cannot distinguish a planned rollout from an unplanned crash loop or a bad deploy; filtering out pod churn
     would silently erase the exact incident the series exists to measure.
  2. Keeping recorded series raw preserves a single auditable TSDB ground truth; roll exclusion belongs at scorecard read
     time where raw and excluded figures are inspected together.

#### 2. Should alert rules mute during rolls?

**No — do not add automatic roll-muting clauses to Prometheus alert rules.** A broken deploy or a serve crash loop looks
the same in `kube-state-metrics` (unavailable replicas, new ReplicaSets, restarts) as a planned rollout, so muting rules
on rollout state would blind on-call to regressions introduced by the roll itself.

Instead, normal single rolls are absorbed by rule design, and longer planned maintenance uses explicit time-bounded
Alertmanager silences:

- **Absorbed by window and `for:` holds (no silence needed for a normal single roll):**
  - Shadow quality and latency alerts (`monitoring/k8s/v2/geodb-gateway-serve-alerts.yaml`): `GatewayShadowFailing`,
    `GatewayShadowFailedShareHigh`, `GatewayShadowMismatchRateHigh`, and `GatewayShadowSlowerThanPostgres` use 1 h or 6 h
    windows with `for: 30m` (and minimum compared floors), which absorb a single ~5 min API roll without excluding roll
    minutes. `GatewayShadowTimeoutShareHigh` (`15m` and `5m` windows, `for: 8m`) intentionally does not hide a prolonged post-roll
    timeout burst, and resolves about 5 minutes after it ends.
  - Serve health and reconnect alerts (`monitoring/k8s/v2/geodb-serve-alerts.yaml`): `GeoDbServeNotReady` (`for: 20m`,
    and silent by construction while `sts/geodb` has `replicas == 0` during a migrate), `GeoDbSessionsAllGone` (`for: 30m`),
    `GeoDbOutboxMirrorBacklog` (`for: 10m`), `GeoDbServeCrashLoop` (>= 2 restarts in 10 m; a single planned restart is 1),
    `GeoDbServeRestarting` (>= 3 restarts in 30 m), and `GeoDbWireRefusedOther` (excludes `handshake_timeout|magic|header_crc`,
    which are covered as `info` by `GeoDbWireRefusedProbeSustained`, `for: 30m`).
  - Feeder and API capacity alerts (`monitoring/k8s/v2/geodb-feeder-alerts.yaml`, `api-capacity-alerts.yaml`):
    `GeoDbFeederDown` (`for: 10m`), `GeoDbFeederStalled` / `GeoDbFeederStalledBehindReadyServe` (`for: 15m`),
    `ApiReadinessFlapping` (>= 4 transitions in 30 m), and `ApiRestartingRepeatedly` (>= 3 restarts in 1 h).
- **Never mute served-field or critical store alerts during rolls:** once a field is `"on"`, `GatewayServeFallbackHigh`,
  `GatewayServeLatencyHigh`, `GatewayReadSourceAutoReverted`, `ApiGeoDbCardFallbackRateHigh`, `ApiGeoDbCardReadLatencyHigh`,
  `GeoDbStoreFenced`, and `GeoDbServeCrashLoop` reflect live user impact or store health and must continue to fire (and
  auto-revert if thresholds are crossed).
- **Use a time-bounded Alertmanager silence only for planned maintenance longer than the `for:` hold:**
  - Store persistent-revision migrations (§8a step 2, §8e): silence `GeoDbFeederDown`, `GeoDbFeederStalled`,
    `GeoDbFeederLagHigh`, `ApiGeoDbCardShadowFailing`, and `GeoDbOutbox.*` for the planned window (`GeoDbServeNotReady`
    stays silent automatically at 0 replicas).
  - Backfills or repairs that scale `geodb-feeder` to 0 to free its RWO PVC (§2b, §2b-ter): silence `GeoDbFeederDown`,
    `GeoDbFeederLagHigh`, and `GeoDbBehindPostgres` / `GeoDbBehindPostgresCritical` for the Job duration.
  - Planned serve rolls that reopen a large store slower than 20 m: silence `GeoDbServeNotReady` by `alertname` for the
    reopen window. Expire silences as soon as the maintenance window closes.

## 7. Operating notes

- Crash recovery: the feeder resumes from its stored offset (`/data/feeder/offsets.json`), and an
  interrupted message is replayed from the intent it stopped at. Applies are idempotent, so a replay is
  safe. Kafka's own group offset is only used to report lag.
- Replaying from scratch: scale both workloads to 0, delete PVCs `data-geodb-0` and `geodb-feeder-state`, scale both to 1. Space ids come out the same
  because the store secret and the founding nonces are deterministic.
- New Spaces become readable to the api within the grant lifetime (`GEODB_GRANT_TTL_S`, 300 s) and the
  space-map refresh (10 s).
- Founding is online: no serve restart. If serve is restarted by hand, the feeder retries its connection.
- Capacity: `spaces = 256` in `geodb-serve-config` is geo-db's Space capacity. Testnet maps 99 gaia Spaces
  (2026-11-03); a backfill with `all` founds more, up to `BACKFILL_SPACE_CAP` (192).
  Serve's memory is at its 4Gi limit at the medium profile before any backfill: watch it through §2b. If the feeder log shows founding refused
  for capacity, `GeoDbFeederStalled` fires; raise `spaces`, redeploy, and the feeder resumes.
  A founding refused as `ResourceExhausted` does not stall the feeder: the edit or membership event is dead-lettered
  to `errors.jsonl` with `"kind":"space_cap"` (and counted in `geodb_feeder_dead_letters_total{kind="space_cap"}`),
  the gaia Space is logged once ("space not founded: geo-db is at its space cap"), and the partition moves on. Such a
  Space is not retried until the feeder restarts. A `space_cap` line means geo-db never saw that edit or role event,
  so the Space is missing data until the cap is raised and it is replayed. Raising the cap is a geo-db store
  configuration question (`spaces` in `geodb-serve-config`, and serve's memory), not a feeder setting.
  The space-map ConfigMap (1 MiB limit) holds roughly 15,000 Spaces, so it is not the constraint.
- Applied-block holds (`GEODB_APPLIED_BLOCK`): a dead letter of the edits consumer (a refused intent, an undecodable
  message, a `space_cap` edit) holds its partition in the `geodb-feeder-applied` row one block below the dead-lettered
  edit's, so the row never claims rows the store lacks (log line "applied block held below a dead-lettered edit").
  Holds persist in `/data/feeder/applied-holds.json` as `{"<partition>": <highest claimable block>}` and are never
  released automatically: after a replay applies every dead-lettered edit of a partition, scale the feeder to 0,
  remove that partition's key (or the file), and scale back to 1. A hold freezes the row's block, not the feeder.
  Dead letters from before this existed are not held: edit 742e60d9 (partition 0, block 120865, 2026-11-12) needs
  `{"0": 120864}` written into the file (`kubectl exec`) before the image with holds rolls out, or the row stays past it.
- Gateway shadow `result="refused_busy"` (`gaia_api_gateway_shadow_total{field="search"}`): a geo-db that carries
  `e163cb72a9` bounds every-Space typeahead to half its worker pool and refuses the excess `ResourceExhausted` at once,
  before any read; `geodb-client search` prints `refused: ResourceExhausted ResourceExhausted`. The search shadow counts
  exactly that line as `refused_busy`, not `failed`, so `failed` stays the health signal of the read itself. It is a
  load signal (how often the share is taken), not a read failure; the warn line "refused by geo-db: its every-Space
  typeahead share is taken" carries it. Any other `ResourceExhausted` (one that names `opening` or a `claim`, or a
  bound's figures) and any other `client_failed` still count `failed`. Only the search shadow emits the label today.
- Gateway shadow mismatch parts (`gaia_api_gateway_shadow_mismatch_total{field,part}`; the alert's `top_part`
  annotation names the leading one over 6h). One operation counts each part once, so the parts can sum to more than
  `mismatch`. The closed set is `MISMATCH_PARTS` in `api/src/gateway/metrics.ts`; a test fails when a part is missing
  from this table. Look at feeder lag and dead letters before treating any part as a defect: most parts are transient
  while the feeder is behind.

  | part | meaning | first thing to check |
  | --- | --- | --- |
  | `statements_missing` | Postgres has a statement (value or relation) geo-db's card lacks. | Feeder lag (`geodb_feeder_consumer_lag`), then whether the edit sits in the dead letters (`errors.jsonl`) or the replay list; a recurring id means a lost edit, a transient one means lag. |
  | `statements_extra` | geo-db holds a statement Postgres does not. | An edit applied to geo-db but reverted or never written in Postgres (geo-db-only deletes); check the entity's Space and the edit's block. |
  | `name` | The entity name differs. | Whether the name's value claim is the latest on both sides; feeder lag first, then a name edit in a Space the read does not cover. |
  | `description` | The entity description differs. | As for `name`: latest description claim on both sides and feeder lag. |
  | `types` | The entity's type ids differ. | The Types relations of the entity in both stores; a type added or removed in the last minutes is lag. |
  | `types_names` | The names resolved for the entity's types differ. | The type entities' own names (a `name` mismatch on the type), then the Space the name is read from. |
  | `space_ids` | The set of Spaces holding the entity differs. | Whether the entity has statements in a Space the feeder has not founded or has dead-lettered (`space_cap`). |
  | `updated_at` | The entity's updatedAt differs. | The newest edit time on both sides; a lagging feeder shows an older geo-db value. |
  | `created_at` | The entity's createdAt differs. | The oldest edit time on both sides; edits from before the backfill floor read differently. |
  | `all_values_list` | The `allValuesList` derived list differs. | The statement lists first (`statements_missing` / `statements_extra`); this part usually follows them. |
  | `property_names` | Resolved property names differ. | The property entities' names, then feeder lag on the property's Space. |
  | `type_names` | Resolved type names differ. | The type entities' names, then feeder lag. |
  | `to_entity_names` | Resolved names of relation target entities differ. | The target entities' names and their Spaces. |
  | `from_entity_names` | Resolved names of relation source entities differ. | The source entities' names and their Spaces. |
  | `nested_entity` | A nested entity inside the answer differs. | Read the detail's `nestedMismatches` keys: each names the nested entity and the part that differed. |
  | `property_info` | A property's data type or info differs. | The property entity's data type claim on both sides. |
  | `relations_membership` | The set of relations on an entity differs. | Relation ids in the detail; check the relation edits against feeder lag and dead letters. |
  | `relation_count` | A relation count differs (per root or per entity). | The detail's differing roots; compare the relation lists of one of them. |
  | `relation_facets` | Grouped relation facets (counts per type or property) differ. | The differing roots in the detail; then as for `relation_count`. |
  | `relation_edge` | A single relation's edge fields (from, to, type, position) differ. | The one relation by id in both stores; positions are backfilled separately (relation-seed). |
  | `relation_from_entity` | The from-entity attached to a relation differs. | The relation's from entity and its Space in both stores. |
  | `backlink_rows` | The backlink row set differs. | The relation rows pointing at the entity: onlyPostgres versus onlyGeoDb in the detail, then feeder lag. |
  | `unmet_filter` | A returned row does not satisfy the request's filter. | The filter in the request against the row's claims; a row from the wrong Space shows here. |
  | `not_in_space` | An entity the answer returns is not in the Space the request names. | Whether the entity has statements in that Space on each side. |
  | `filter_breach` | A filtered request returned a row outside its filter. | The filter, and whether the breach is on the geo-db or the Postgres side. |
  | `ordered_page` | An ordered page differs in order or membership. | The order key and the page window; ties and the cursor first, then lag. |
  | `type_scan` | A type-scan page differs. | The type id's membership list on both sides; lag on the type's Spaces. |
  | `property_order` | Order by a property differs. | The ordering property's claims on the differing rows; null versus missing ordering. |
  | `absent_in_postgres` | geo-db holds the entity or Space, Postgres does not. | The entity in Postgres through the api; a deleted-in-Postgres or geo-db-only entity. |
  | `space_type` | A Space's type differs. | The Space row's type in Postgres and the Space entity's claim in geo-db. |
  | `space_address` | A Space's address differs. | The Space's address records on both sides (the keyed space-addresses mirror). |
  | `space_topic_id` | A Space's topic id differs. | The Space topics mirror (`GEODB_SPACE_TOPICS`) and its feeder lag. |
  | `space_members` | A Space's member list differs. | Feeder lag on the membership consumer first, then the Space's governance entity: it holds one role per account, so an account that is both member and editor shows in only one list. |
  | `space_editors` | A Space's editor list differs. | As for `space_members`: membership consumer lag, then the governance entity. |
  | `space_voting` | A Space's voting settings differ. | The keyed space-voting-settings record (`GEODB_SPACE_VOTING_SETTINGS`); a DAO with no record yet reads as differing. |
  | `page_info` | `pageInfo.hasNextPage` differs on a createdAt page. | The page size and total on both sides; a one-row difference at the boundary is usually lag. |
  | `page_cursor` | `pageInfo.endCursor` differs on a createdAt page. | The last row of each page; if the rows differ see `ordered_page`. |
  | `datatype` | A value renders as a different datatype (text, boolean, reference). | The property's data type on both sides and the raw value. |
  | `count_total` | A totalCount-only entitiesConnection differs. | The root's count on both sides; the topic page counters are the usual caller. |
  | `other` | A mismatch no named part explains. | Read the full detail line in the api log; a new detail key without a part lands here, so add the part. |
- Upgrading geo-db: build a new image tag, change the pinned tag in `geodb/k8s/v2/geodb.yaml` and
  `api/k8s/v2/api.yaml` together, and redeploy. Read the geo-db release notes for store-format changes first. A change of the store's persistent revision needs §8 first.

### Reading the geo-db latency tail: slow-request lines, parking, worker queue wait, and search stages

When gateway read latency spikes or `GeoDbParkWaitSustained`, `GeoDbWorkerQueueGrowing`, `GeoDbWorkerPoolSaturated`, `GeoDbWorkerPoolSaturatedQueueDeep`, or `GatewayShadowSlowerThanPostgres` fires, read the signals in order so you do not attribute one caller's work to another or confuse load-burst correlation with causality.

#### 1. Isolate the caller before blaming `geodb-0`

- **Do not read `gaia_api_geodb_read_stage_seconds` `shape="several"` as a single field's tail.** That histogram pools every multi-Space / unscoped caller (`search`, `searchConnection`, `relation`, `entity`, `entities`, `entitiesConnection`). Compare `stage="wait"` against `stage="first_byte"` only to separate `api` client-pool queueing from time inside `geodb-0` (`wait` p99 ~1 ms with high `first_byte` means the time is inside `geodb-0`).
- **Isolate per field and per caller:**
  ```promql
  # Per-field geo-db shadow p99 (dashboard: geodb-gateway-shadow-dashboard)
  histogram_quantile(0.99, sum by (field, le) (rate(gaia_api_gateway_shadow_geodb_seconds_bucket{namespace="gaia", job="api"}[1h])))

  # Mean latency and share of reads per caller within shape="several"
  sum by (caller) (increase(gaia_api_geodb_reads_by_caller_seconds_total{namespace="gaia", job="api", shape="several"}[6h]))
    / sum by (caller) (increase(gaia_api_geodb_reads_by_caller_total{namespace="gaia", job="api", shape="several"}[6h]))
  ```

#### 2. Slow-request log lines (`$K logs geodb-0`)

`geodb-0` writes a slow-request line to stderr (`src/server/request_log.zig`) even with `request_log` off whenever a request's `duration_us` or `park_wait_us` exceeds `100_000` us (100 ms). Output is capped at 5 lines/s; dropped lines are counted into `suppressed=<N>` on the next line. Lines carry no timestamp of their own — pass `--timestamps` to `kubectl logs`.

| field(s) | meaning and caveats |
| --- | --- |
| `class=`, `session=`, `reading=`, `document=` | Request class (`pinned`, `live`, `write`, `bulk`), session id, and 16-hex hashes of `db_ref` and request payload. |
| `claim=`, `taken=`, `outcome=` | Lent claim front in bytes, bytes actually taken, and `ok`, `refused:<code>`, or `cut:<code>`. |
| `duration_us=`, `park_wait_us=`, `slow=1`, `suppressed=` | Total duration in microseconds; `park_wait_us=` prints only when `> 0`; `suppressed=` prints only when lines were dropped by the 5/s quota since the previous line. |
| `op=` | Wire opcode name (`lexical_search`, `execute_query`, `read_blob`, `derived_scan`, `apply_edit`, `derived_get`, etc.). |
| `query_fp=`, `plan=`, `plan_shape=`, `root=`, `first=` | For `execute_query`: normalized 16-hex query fingerprint (no literals), query kind (`geoql`, `gql`, `plan`), `count_only` or `page`, root field name (`entity`, `entities`), and page size. Note: relation lookups print `root=entity` (never `root=relation`). |
| `search_mode=`, `search_scope=`, `search_pins=`, `search_words=`, `search_k=`, `search_first=` | For `lexical_search`: `bm25` or `typeahead`, scope kind (`every_space`, `source_vector`, etc.), explicit Space pin count, word count, `k`, and page size. Query text is never logged. |
| `wait_us=`, `wait_cause=`, `wait_holder=` | Lock wait details when `wait_us > 0`. |
| `every_space=1`, `blob_pieces=`, `blob_hold_memo_*` | For `read_blob`: whether the read scanned every Space, piece count, and `BlobHoldMemo` hit/miss/invalidation counters. |
| `derived_kind=`, `derived_collection=`, `derived_topic=`, `derived_rows=` | For `derived_scan` / derived reads: `page` or `count`, collection id, 32-hex topic/group id, and row count. |

**Park cause and worker queue wait on the slow line:** on serve images that carry the slow-log field the line prints `park_cause=` (see step 5 of "geodb p99 spike triage"); `worker_queue_wait_us=` prints only on images that carry it. On older images neither is present, so read both from Prometheus below. Both were present on `geodb:31494e0070` for W-ZCGQ at 21:15Z 12-08 (park cause yes; per-lane queue wait `aabcb1d202` not live then).

#### 3. Park counters and deployed admission caps (`job="geodb"`)

Always include `session=""` on per-class `geodb_requests_*` selectors. Per-session rows are off by default (`metrics_session_rows = false`); if enabled for debugging, `session=""` keeps only the node-level fold and avoids double-counting live rooms.

- **Parks and park wait (live on `geodb:73e7093303` and `final`):**
  ```promql
  # Total parks vs. claim-region parks by class
  increase(geodb_requests_parked_total{namespace="gaia", job="geodb", session=""}[1h])
  increase(geodb_requests_claim_parked_total{namespace="gaia", job="geodb", session=""}[1h])

  # Mean park wait (us) and peak park wait (us); alert GeoDbParkWaitSustained fires > 100000 us for 10m
  sum by (class) (rate(geodb_requests_park_wait_us_sum{namespace="gaia", job="geodb", session=""}[5m]))
    / sum by (class) (rate(geodb_requests_park_wait_us_count{namespace="gaia", job="geodb", session=""}[5m]))
  geodb_requests_park_wait_us_max{namespace="gaia", job="geodb", session=""}
  geodb_requests_parked_now{namespace="gaia", job="geodb", session=""}
  ```
- **Client-visible failures vs. request ends:** clients observe a failure on `geodb_requests_refused_total + geodb_requests_cut_total + geodb_requests_reply_cut_total`. A `reply_cut` was already counted in `geodb_requests_finished_total`, so never add `reply_cut` to `finished + refused + cut` when counting total ended requests.
- **Deployed caps (`geodb/k8s/v2/geodb.yaml`, ConfigMap `geodb-serve-config`):** `session_requests_in_flight = 8`, `request_deadline_ms = 30000`, `spaces = 2048`, `server_rooms_carving = 67108864`, and no `live_requests_in_flight` key. With `live_requests_in_flight` unset, `Caps.capOf(.live)` defaults to `2 * pinned`, giving per-session caps of **live = 16**, **pinned = 8**, and **bulk = 1**.
  - **Reading trap:** `geodb_requests_in_flight{class="live", session=""}` is the **node-wide** sum across all open sessions (`geodb_sessions_open`), not a single session's count. Seeing a peak of 16 across ~175 open sessions does not prove one session hit its per-session cap of 16.
- **Park-by-cause breakdown (post-roll, once the park-by-cause counter is in the pinned serve image):**
  ```promql
  sum by (class, cause) (increase(geodb_requests_parked_by_cause_total{namespace="gaia", job="geodb", session=""}[24h]))
  ```
  `cause` is `session_cap`, `claim_queue_cap`, `claim_short`, `no_free_context`, or `value_sink` (a value frame waiting on its write sink; `ParkCause` on geo-db `final`, which counts every park under exactly one cause). `value_sink` is not on the live image yet: `geodb:31494e0070` emitted four causes per class on 12-08 (checked with the query above), so there `value_sink` parks are in no cause and the causes sum to `<= geodb_requests_parked_total`. If `cause="session_cap"` dominates `class="live"` parks after the roll, tune `live_requests_in_flight` in `geodb-serve-config` (or client pooling in `api`) rather than changing engine code.

#### 4. Worker queue wait and busy time by `op`

Both `geodb_worker_queue_wait_seconds_total{op}` and `geodb_worker_busy_seconds_total{op}` use the same 15 bounded `op` labels (`execute_query`, `fetch_next_page`, `entity_versions`, `lexical_search`, `read_blob`, `list_spaces`, `list_versions`, `diff_range`, `derived_read`, `apply_edit`, `mutate_other`, `subscription`, `federation`, `http`, `control`). Compare them alongside `geodb_workers_busy_max` (60 s peak vs. `geodb_workers_pool_size`), `geodb_worker_queue_depth_max`, and the `geodb:workers_busy_max:max5m` / `geodb:worker_queue_depth_max:max5m` recording rules. The `_max` rows are 60 s peaks and reach the pool size on any short burst; for how busy the pool is, read `sum(rate(geodb_worker_busy_seconds_total[5m]))` (average busy workers):

```promql
# Average queue depth and average busy workers contributed by each op
rate(geodb_worker_queue_wait_seconds_total{namespace="gaia", job="geodb"}[5m])
rate(geodb_worker_busy_seconds_total{namespace="gaia", job="geodb"}[5m])

# Queue wait per busy second by op (separates lane-queue waiting from execution cost)
increase(geodb_worker_queue_wait_seconds_total{namespace="gaia", job="geodb"}[1h])
  / increase(geodb_worker_busy_seconds_total{namespace="gaia", job="geodb"}[1h])

# Node lock contention (holds >= 1 s also log "node lock held N ms")
rate(geodb_node_lock_hold_seconds_total{namespace="gaia", job="geodb"}[5m])
```

`control` (handshakes) runs on a handshake lane capped at half the worker pool (`>= 1` worker) so handshake bursts on `node_mutex` leave workers for read lanes; high `control` queue wait with low `control` busy time is expected under connection churn.

Alert rows for the pool (`monitoring/k8s/v2/geodb-serve-alerts.yaml`, all `severity: warning`, no paging):

| alert | means | first check | action |
| --- | --- | --- | --- |
| `GeoDbWorkerPoolSaturated` | `avg_over_time(geodb_workers_busy[15m])` at least 75% of `geodb_workers_pool_size` and `avg_over_time(geodb_worker_queue_depth[15m])` at least 1, `for: 10m` | `sum(rate(geodb_worker_busy_seconds_total[15m]))` (average busy workers), then the queries above. `geodb_workers_busy_max` and `geodb_worker_queue_depth_max` are 60 s peaks: a single short burst puts them at the pool size, so they do not show load on their own | Find a slow or stuck job; raise the reactor worker count only if the load is real |
| `GeoDbWorkerPoolSaturatedQueueDeep` | `min_over_time(geodb_workers_busy_max[10m]) >= geodb_workers_pool_size` and `quantile_over_time(0.95, geodb_worker_queue_depth_max[10m]) > 30`, `for: 10m`: the pool is pinned and the queue is deep (baseline median 23), the load profile of the relation and entity p99 spikes of 12-02..12-04 | `rate(geodb_worker_queue_wait_seconds_total[5m])` and `rate(geodb_worker_busy_seconds_total[5m])` by `op` (every_space `lexical_search` and `execute_query` first=4096 dominated), `sum by (cause) (rate(geodb_requests_parked_by_cause_total[10m]))`, and the api callers (step 1: `*_shadow` callers were 87% of calls) | Shed or cap the heavy lane (shadow-class reads, every_space search) before adding workers; do not restart `geodb-0` |

Threshold backtest for `> 30` (geodb-0 pod up 12-02 23:00Z to 12-04 21:05Z, 1 m samples of `geodb_workers_busy_max` and `geodb_worker_queue_depth_max`, pool size 8, 8 episodes of 30 m relation shadow p99 above 0.5 s; "quiet" is no such window within 60 m):

| queue p95 threshold | active alert minutes | quiet-hour firings | episodes caught |
| --- | --- | --- | --- |
| 20 | 209 | 4 | 7 of 8 |
| 25 | 112 | 2 | 6 of 8 |
| 30 (chosen) | 97 | 1 (12-03 00:12Z, one minute) | 5 of 8; the 3 misses peaked at 0.55 to 0.60 s relation p99 |
| 40 | 15 | 1 | 5 of 8 |
| 50 | 3 | 1 | 2 of 8 |

#### 5. Per-stage search timing (`geodb_search_stage_duration_us*`)

Added in geo-db `0ccc3c4f0d` (ISS-863-418; visible on `/metrics` once a serve image containing it is rolled). Fixed `stage` values: `bm25`, `typeahead`, `typeahead_fallback`, `scope_fanout`, `name_reads`, `fuse`.

```promql
# Per-stage p50 and p99 (microseconds, upper bound of the 18-bucket histogram)
geodb_search_stage_duration_us{namespace="gaia", job="geodb", quantile="0.500"}
geodb_search_stage_duration_us{namespace="gaia", job="geodb", quantile="0.990"}

# Per-stage mean (microseconds) and stage entry rate over a window
increase(geodb_search_stage_duration_us_sum{namespace="gaia", job="geodb"}[15m])
  / increase(geodb_search_stage_duration_us_count{namespace="gaia", job="geodb"}[15m])
```

Use these together with `GeoDbLexicalTypeaheadShareRefusalsHigh` (every-Space typeahead capped at half the worker pool) to see which stage dominates slow every-Space searches.

#### 6. Testnet baseline and what was ruled out (2026-12-03/04 on `geodb:73e7093303`)

A 24 h Prometheus and 26 h `geodb-0` slow-log investigation established the following baseline and eliminated several common false leads:

- **Pooled `shape="several"` p99 (~0.93 s) was search, not `relation`:** over 6 h, `search` (20.9k) + `searchConnection` (17.4k) made up ~83% of `shape="several"` at 0.26–0.27 s mean, whereas `relation` (3.9k) averaged ~60 ms. Isolated `gaia_api_gateway_shadow_geodb_seconds{field="relation"}` (12,286 reads / 24 h) had p50 50 ms, p99 225 ms, 21 reads > 0.5 s, and 5 reads > 1 s (~p99.9).
- **The ~50 ms `relation` body vs. the 0.7–1.7 s tail:** on `geodb:73e7093303`, unscoped `relation(id)` still walked every Space (~32 us × ~1,582 Spaces ≈ 50 ms), explaining the p50 body (fixed in geo-db `38517a7856` / ISS-864-317, ~2.4 ms for `*`, awaiting roll), not the 0.7–1.7 s tail.
- **Ruled out — request parking as the cause of the 0.7–1.7 s tail:** 15-minute slow-relation counts correlated (`r = 0.72`) with `geodb_requests_parked_total{class="live"}` (117k live parks / 24 h, only 6% claim parks, `parked_now` max 95). However, in 26 h of `geodb-0` slow logs (8,061 printed slow lines + 4,091 suppressed), only **8 of 8,061 slow lines (0.1%)** carried `park_wait_us > 0` (median 9 ms, max 85 ms), and only **2 of 362 lines in the 0.7–1.7 s band** parked (85 ms and 78 ms). Meanwhile **280 of the 362** were `lexical_search` with `search_scope=every_space` (218 `typeahead`, 62 `bm25`). The `r = 0.72` correlation was a shared load-burst artifact; the 0.7–1.7 s tail was search's own execution time, not parking.
- **Ruled out — search head-of-line blocking as the dominant cause of point-read wait:** 24 h `geodb_worker_queue_wait_seconds_total` vs. `geodb_worker_busy_seconds_total` showed `lexical_search` at 815 s wait / 25,206 s busy (0.03 s wait per busy s) vs. `execute_query` at 5,412 s wait / 48,509 s busy (0.11 s wait per busy s — 3.6× higher per unit of work), `derived_read` at 3,592 s / 636 s (5.6×), and `control` at 12,167 s / 805 s (15.1×, handshake lane). Search rarely queued behind itself or others; point reads lost time in the **lane queue**, not behind search head-of-line blocking.
- **Also ruled out:** feeder applies, commit rounds, compaction/flush bursts (`r ≈ 0` or negative), page-cache misses (`r = 0.00`), `every_pin` misses (`0`), gateway client pool wait (`stage="wait"` p99 ~1 ms), and a single session hitting its in-flight cap in slow logs (busiest session had 23 slow lines across 4,283 sessions; the 8 parked slow lines came from 8 different sessions).

### Reading a shadow timeout: parked or slow?

Use this when shadow reads fail with `reason="timeout"` (`GatewayShadowTimeoutShareHigh`, `GeodbLiveClaimQueueParking`, or a scorecard field with a timeout share). The gateway abandons a shadow read at its own deadline, so a timeout says only that geo-db did not answer in time. It does not say geo-db was executing the whole time. Work the four steps in order; stop at the first that explains the timeouts. Method from W-ZCGQ (12-08 21:15Z); every query below was run read-only against Prometheus through the apiserver proxy on 12-08 and returned a series, except where marked.

**Step 1. Which deadline, which fields (gateway side).**

```promql
sum by (field, reason) (increase(gaia_api_gateway_shadow_failed_total{namespace="gaia", job="api"}[6h]))
sum by (field) (increase(gaia_api_gateway_shadow_total{namespace="gaia", job="api"}[6h]))
```

If `reason="timeout"` is nearly all of the failures, go on. The deadline is the api's, not geo-db's: shadow reads use `GEODB_EVERY_SPACE_TIMEOUT_MS` and `GEODB_SHADOW_POINT_READ_TIMEOUT_MS` (both 1500 ms in the live api env on 12-08; `GEODB_SEARCH_TIMEOUT_MS` 6000 for search shadow; the unset pool default `GEODB_TIMEOUT_MS` is 500 ms, `api/src/geodb/config.ts`). Re-read the live env before quoting these. The 6 h ratio is indicative only, since `shadow_total` may not count the same way as the scorecard's compared reads.

**Step 2. Did the requests park? (geo-db park counters.)**

```promql
sum by (class, cause) (increase(geodb_requests_parked_by_cause_total{namespace="gaia", job="geodb", session=""}[6h]))
increase(geodb_requests_parked_total{namespace="gaia", job="geodb", session=""}[6h])
sum by (class) (rate(geodb_requests_park_wait_us_sum{namespace="gaia", job="geodb", session=""}[5m])) / sum by (class) (rate(geodb_requests_park_wait_us_count{namespace="gaia", job="geodb", session=""}[5m]))
geodb_requests_park_wait_us_max{namespace="gaia", job="geodb", session=""}
```

If one cause dominates live parks (on 12-08, `claim_queue_cap` was 99.99% of ~439k parks in 6 h), the timeouts are most likely requests that waited in the park, not slow execution.

**Step 3. Is the pool saturated, or idle between bursts? (worker queue wait and busy time.)**

```promql
sum by (op) (rate(geodb_worker_queue_wait_seconds_total{namespace="gaia", job="geodb"}[5m]))
geodb_workers_busy_max{namespace="gaia", job="geodb"}
```

Compare busy workers with `geodb_workers_pool_size`. On 12-08 the pool averaged about 2.3 busy of 8 and hit 8 only in bursts: each burst parks hundreds of reads at once. `geodb_worker_lane_queue_wait_seconds_total{lane=...}` (per-lane wait, `aabcb1d202`) returned no series on `geodb:31494e0070`; it needs a newer image.

**Step 4. Split the slow-log lines by park state.**

```sh
$K logs geodb-0 --timestamps --since=1h | grep 'slow=1'
```

Group lines by `park_cause=` present or absent, and by `outcome=` (`ok`, `cut:Cancelled`). Compare `duration_us` with `park_wait_us` (and `worker_queue_wait_us` if printed): `exec_ms = (duration_us - park_wait_us - worker_queue_wait_us) / 1000`. Caveats: lines are rate-limited to 5/s (`suppressed=N`), so the table is a sample; `kubectl logs` kept only 43 min of a 6 h window on 12-08; and no request id joins a gateway timeout to a geo-db line, so the split is by population, not per request.

**Decision tree**

| What you see | Reading | Next |
| --- | --- | --- |
| Step 1: timeouts are most failures, step 2: `claim_queue_cap` dominates, step 3: pool mostly idle with burst peaks, step 4: unparked lines rarely exceed the deadline and the over-deadline ones have large `park_wait_us` | Parked, not slow (the 12-08 finding): geo-db had not started the request, or started it late | Report to the lead. The levers are lowering the shadow burst or a geo-db shadow lane; see the rule below |
| Step 2 shows little parking, step 4 shows unparked lines with large `exec_ms` over the deadline | Slow execution | Read by `op`, `plan`/`root`/`first`, `search_scope` (see "geodb p99 spike triage" and the search stage timing above) |
| `session_cap` dominates live parks | One session pool is at its in-flight cap | `api` pooling or `live_requests_in_flight` |
| `claim_short` rising (`GeoDbClaimsShort`) | The query-eval claim region ran short | Find the mispriced query; do not raise caps blindly |
| Gateway timeouts but geo-db slow lines and parks are both quiet | Not geo-db: gateway pool, network or the api itself | Compare `stage="wait"` against `stage="first_byte"` in step 1 of the latency-tail section |

**What a park is and is not (from reading geo-db code at `final` 5090ac4d35, not tested on a live node).**

- A record parked at `claim_queue_cap` holds no claim slot (`mayProceed` returns the cause when `tryReserveClaimSlot` fails; the slot is taken only after a successful reserve). Parked reads do not keep other parked reads parked by holding a slot.
- geo-db does not know a parked request's own deadline. `deadline_ms` is in the request payload, which a parked record has not read; the reactor knows only the class default. The deadline is learned in `Reader.admitDeadline` when a worker runs the job, which refuses `DeadlineExceeded` if `arrival + ms` has already passed. A request that reserved a slot and sits in the worker queue holds that slot until a worker pops it.
- A client cancel is not seen while the request is parked. The `CancelStream` frame follows the request's payload in the byte stream and a record reads one frame at a time (inferred from the record state machine; the parked-read-past-cancel behaviour was not run). So `outcome=cut:Cancelled` on a parked line means the gateway gave up and geo-db saw the cancel only after the park ended. On 12-08, 207 of 209 `execute_query` cancellations were parked at `claim_queue_cap`, and unparked `execute_query` exceeded 1500 ms in 2 of 1827 lines.
- Pending on geo-db: a `background`-listener cap on the claim queue (`backgroundClaimCapFor`, commit `c7e5786951`, not on `final` when this was written) so shadow bursts park themselves rather than live reads. Until it lands and rolls, that cap does not exist.

**Rule: no knob is changed from this reading without the lead.** Do not change `GATEWAY_SHADOW_*` rates or `GRAPHQL_GATEWAY_SHADOW_SAMPLE_BY_FIELD`, the timeouts above, `claim_queue_cap`, or `workers`, and do not restart `geodb-0`, on the strength of these four steps alone. Record the numbers and hand them to the lead; `claim_queue_cap` is already at its ceiling (the worker count), so raising it alone cannot help.

### geodb p99 spike triage

Use this procedure when gateway `geo-db` shadow or serve p99 spikes (for example, `relation` and `entity` 30 m p99 rising above 0.5 s together) and you need to separate shared worker-pool contention on `geodb-0` from background writes, memory pressure, or gateway/caller overhead.

#### 1. Prometheus series to read

Read these six groups over the spike window and a 24–48 h baseline (5 m step):

| group | Prometheus series | what to read |
| --- | --- | --- |
| Worker pool busy | `geodb_workers_busy`, `geodb_workers_busy_max`, `geodb_workers_pool_size`, `geodb_worker_busy_seconds_total{op}` | Mean pool load (`rate(..._busy_seconds_total[10m])`) can look modest (~11% of an 8-worker pool) while `geodb_workers_busy_max` hits `geodb_workers_pool_size` in every 10 m window, indicating burst saturation. Break busy time down by `op` (`lexical_search`, `execute_query`, `apply_edit`, `mutate_other`, etc.). |
| Worker queue depth & op wait | `geodb_worker_queue_depth`, `geodb_worker_queue_depth_max`, `geodb_worker_queue_wait_seconds_total{op}` | Instant and 60 s peak queue depth plus per-op queue wait (`rate(...[10m])`). Rising queue depth and wait alongside `workers_busy_max == pool_size` confirms queueing behind bursts. |
| Per-lane queue wait | `geodb_worker_lane_queue_wait_seconds_total{lane}` | Queue wait split by reactor `lane` (`control`, `pinned`, `live`, `write`, `bulk`, `handshake`). Sums across all `lane` values equal sums across all `op` values in `geodb_worker_queue_wait_seconds_total`. Available once a serve image carrying the per-lane counter is rolled. |
| Parks by cause | `geodb_requests_parked_by_cause_total{cause,class}` (always select `session=""`) | Node-level park breakdown across `claim_short`, `claim_queue_cap`, `session_cap`, and `no_free_context`. On older images where this counter is empty, compare `geodb_requests_parked_total` against `geodb_requests_claim_parked_total` (`session=""`). |
| Per-field shadow p99 | `gaia_api_gateway_shadow_geodb_seconds_bucket{field}`, `gaia_api_gateway_shadow_postgres_seconds_bucket{field}` | Compute `histogram_quantile(0.99, sum by (field, le) (rate(...[30m])))` for both `geo-db` and `Postgres` (e.g., `field="relation"`, `field="entity"`). If Postgres p99 rises on the same field at the same time, part of the spike is shared `api`/gateway overhead or traffic shape rather than `geodb-0` alone. |
| `api -> geodb` caller read-seconds | `gaia_api_geodb_reads_by_caller_seconds_total{caller,shape}`, `gaia_api_geodb_reads_by_caller_total{caller,shape}` | Shows which gateway callers drive call volume vs. read-seconds (also recorded as `caller:geodb_reads_seconds:rate5m`). |

Also check the standard control series to rule out non-pool causes: `geodb_store_edits_committed_total`, `geodb_store_checkpoint_bytes_written_total`, `geodb_store_sync_nanos_total`, `geodb_store_page_cache_misses_total`, and `container_memory_working_set_bytes` (Zig has no GC; flat RSS across spikes rules out memory pressure, though RSS headroom against the 7 GiB limit still matters for OOM risk).

#### 2. Quartile check (dose-response)

Point-by-point Pearson correlation (`r`) against a 30 m p99 series is noisy (often `r <= 0.55` even for a real driver) because 30 m tail quantiles have high variance on low-volume fields. Instead, pull 24–48 h of 30 m p99 points (5 m step) alongside 10 m rates of each candidate feature, sort the points into quartiles (**Q1** lowest load through **Q4** highest load), and compare **Q4 vs. Q1 median p99** and the **share of windows exceeding the spike bar** (e.g., `> 0.5 s`):

- **Pool contention signature (monotone Q1 → Q4):** on testnet (46 h pre-roll), sorting by `geodb_worker_busy_seconds_total` moved median p99 monotonically from Q1 to Q4 (`relation` 0.10 s → 0.26 s, **2.6×**; `entity` 0.24 s → 0.49 s, **2.0×**; share of windows with `relation` p99 > 0.5 s: **0% → 32%**). Sorting by `geodb_worker_queue_wait_seconds_total` (`relation` 0.10 s → 0.31 s, **3.1×**; `entity` 0.25 s → 0.61 s, **2.4×**; **1% → 36%**) and `geodb_worker_queue_depth_max` (`relation` 0.10 s → 0.35 s, **3.5×**; `entity` 0.24 s → 0.74 s, **3.1×**; **0% → 37%**) showed the same monotone step-up.
- **Non-cause signature (flat Q1 → Q4):** `apply_edit` busy time (`relation` 0.19 s → 0.23 s; spike share 7% → 17%) and `container_memory_working_set_bytes` (`relation` 0.22 s → 0.22 s; spike share 12% → 16%) stayed flat across quartiles, confirming that write bursts and memory pressure were not the shared driver.

When Q4/Q1 median p99 is 2–3.5× higher on worker busy, queue wait, and queue depth while edit load and RSS are flat, treat the spike as shared worker-pool contention rather than a write or background-job regression.

#### 3. Interpreting parks by cause

Query the node-level fold (`session=""`) so per-session rows are never double-counted:

```promql
sum by (class, cause) (increase(geodb_requests_parked_by_cause_total{namespace="gaia", job="geodb", session=""}[1h]))
```

On geo-db `final` every park is counted under one of five causes (`ParkCause` in `src/server/stats.zig`: `session_cap`, `claim_queue_cap`, `claim_short`, `no_free_context`, `value_sink`). The live image `geodb:31494e0070` has no `value_sink` series (four per class, checked 12-08), and on it value-frame parks are in no cause, so its four causes sum to `<= geodb_requests_parked_total`. Read each `cause` as follows:

| `cause` | what it means | triage direction |
| --- | --- | --- |
| `claim_short` | Request parked because the query-eval claim region did not have enough free bytes (`geodb_claims_short_total`). | Heavy concurrent reads (`every_space` `lexical_search`, large `execute_query` pages) are exhausting the claim budget; inspect top slow ops and shadow load. |
| `claim_queue_cap` | The count of claim-holding queued jobs reached `claim_queue_cap` (default and ceiling: the worker count; `claimQueueCapFor` clamps to `1..workers`, so raising it alone changes nothing). The parked record holds no claim slot while it waits. | Bursts of heavy reads are queueing behind each other; see "Reading a shadow timeout" below. Check `geodb_claims_in_use_max`, `geodb_query_region_free_bytes`. |
| `session_cap` | A session hit its per-session in-flight request limit (`live = 16`, `pinned = 8`, `bulk = 1` when `session_requests_in_flight = 8` and `live_requests_in_flight` is unset). | Check `api` client pooling / per-session concurrency and consider tuning `live_requests_in_flight` in `geodb-serve-config` rather than engine internals. |
| `no_free_context` | Reactor request-context slots were exhausted node-wide. | Connection and in-flight fan-out exceeded reactor capacity; check `geodb_sessions_open`, `geodb_requests_in_flight`, and `api` worker churn. |
| `value_sink` | A value frame arrived before its write's sink was registered and waits for it (geo-db `final`; not yet on the live image). | Write-path ordering, not read load; look at the writer (feeder) and the stream's open. |

On serve images that predate `geodb_requests_parked_by_cause_total`, `geodb_requests_parked_total - geodb_requests_claim_parked_total` leaves non-claim parks unlabeled; do not assume unlabeled parks are claim parks.

#### 4. Shadow traffic share (`*_shadow` callers)

Before blaming organic user traffic or engine regressions, measure how much of `geodb-0`'s load comes from `api`'s own shadow callers:

```promql
# Shadow share of api -> geodb read calls
sum(increase(gaia_api_geodb_reads_by_caller_total{namespace="gaia", job="api", caller=~".*_shadow"}[2h]))
  / sum(increase(gaia_api_geodb_reads_by_caller_total{namespace="gaia", job="api"}[2h]))

# Shadow share of api -> geodb read-seconds
sum(increase(gaia_api_geodb_reads_by_caller_seconds_total{namespace="gaia", job="api", caller=~".*_shadow"}[2h]))
  / sum(increase(gaia_api_geodb_reads_by_caller_seconds_total{namespace="gaia", job="api"}[2h]))

# Breakdown by caller (calls and read-seconds)
topk(10, sum by (caller) (increase(gaia_api_geodb_reads_by_caller_seconds_total{namespace="gaia", job="api"}[2h])))
```

On testnet, `*_shadow` callers (`governance_queries_shadow`, `keyed_records_shadow`, `governance_shadow`, `config_shadow`, `versioned_shadow`, etc.) accounted for roughly **87% of `api -> geodb` read calls** and **53% of read-seconds**, while `search` + `searchConnection` (`every_space`) were only **~3% of calls** but **~34% of read-seconds**. High shadow volume means the latency tail measured on shadow histograms can be partly self-inflicted contention on the shared 8-worker pool.

#### 5. Slow-log fields and time decomposition

Always pass `--timestamps` when pulling slow lines (`$K logs geodb-0 --timestamps --since=1h | grep 'slow=1'`); lines have no built-in timestamp and are capped at 5 lines/s (`suppressed=<N>` counts dropped lines). Focus on these fields to attribute a spike:

- **`plan`, `root`, `first`** (on `op=execute_query`): identifies the query shape and page size — for example, `plan=geoql root=entity first=4096` flags 4,096-row entity pages (typically ~325 ms p50 on testnet). Note that `relation` lookups also log `root=entity`. Pair with `op=lexical_search` (`search_scope=every_space`, `search_mode=typeahead|bm25`) and `op=apply_edit` (writes appearing in slow logs alongside reads confirm shared-pool contention rather than a read-only issue).
- **`park_cause`**: prints the boundary park cause (`session_cap`, `claim_queue_cap`, `claim_short`, `no_free_context`, or `value_sink` on `final`) when the request parked at its boundary (present on serve images with the slow-log park-cause field; absent on older images).
- **`worker_queue_wait_us`**: microseconds the request's worker-pool jobs waited in the lane queue before a worker thread started executing them (printed when `> 0` on serve images that carry it).
- **`park_wait_ms` and `exec_ms` decomposition**: convert the raw microsecond fields (`duration_us`, `park_wait_us`, `worker_queue_wait_us`) into milliseconds to see where the slow request actually spent its time:
  - `park_wait_ms = park_wait_us / 1000` (admission/claim parking before dispatch)
  - `queue_wait_ms = worker_queue_wait_us / 1000` (waiting in the worker-pool lane queue)
  - `exec_ms = (duration_us - park_wait_us - worker_queue_wait_us) / 1000` (work on the worker thread itself)

#### 6. Sample-size caveat: what a 30-minute window (~280 samples) can and cannot tell you

On testnet, a 30-minute `relation` shadow window holds roughly **270–285 samples**, making p99 approximately the **3rd-slowest sample**. One slow read or brief burst moves 30 m p99 by tens of percent.

- **What a 30 m window can tell you:**
  - **Median (p50) direction:** a real per-request speedup shows up cleanly in p50 even at ~280 samples.
  - **Immediate post-roll health:** whether queue depth, parks, or `failed` counts jumped abnormally after `Ready`, and whether `Postgres` shadow p99 moved in lockstep on the same field (pointing to shared gateway/traffic effects rather than `geodb-0`).
- **What a 30 m window cannot tell you:**
  - **Whether a roll fixed or regressed a p99 gate:** do not declare a p99 pass or regression from a single 30 m window.
  - **Clean before/after parity across a restart:** the first window after a serve roll starts with a cold page cache and rebuilt `every_pin` state, and a day-before comparison window at the same clock time may have overlapped its own spike episode.
- **Recommended readback cadence:** skip at least 3 minutes after `geodb-0` reaches `Ready` so startup reads are excluded, treat the 30 m check as an early smoke signal only, and wait for a **1 h** readback plus a **+6 h** (or 24 h quartile) readback on the same `gaia_api_gateway_shadow_{geodb,postgres}_seconds` histograms before judging p99.

### DigitalOcean Postgres maintenance and failover

A managed DigitalOcean Postgres maintenance window or primary failover drops active backend connections and stalls upstream indexers briefly while a new primary is promoted. Use this section to separate transient failover noise from permanent geo-db drift, verify recovery, and identify which follow-up actions are lead-only.

#### 1. Incident timeline (2026-12-04 testnet maintenance)

| time (UTC) | event | observed effect |
| --- | --- | --- |
| `15:45:43Z`–`16:21:35Z` | `geodb-feeder` logs `1,357` `"intent refused by geo-db, skipped"` lines (`refused: DefiniteRefusal ConflictingStatementBody`) across 23 edits in 3 Spaces (`52c7ae14`, `4582fbbe`, `41e85161`; partition 0 offsets `103060`–`103085`) | `geodb_feeder_dead_letters_total{kind="intent"}` rose by `+1,338` (`+1,245` in the `16:19Z` half-hour, `+93` in `16:49Z`); `geodb_feeder_offset_gaps_total` stayed `0`. Statements were written to Postgres but skipped in geo-db, leaving geo-db a strict subset of Postgres for those entities. |
| `15:52Z` | DigitalOcean Postgres maintenance starts | Upstream `kg-indexer` stalls (9 batches in the `15:00Z` hour vs. 152 in `16:00Z` while draining the backlog, logging `sqlx` `"server login has been failing"` at `16:02Z`). |
| `16:00:55Z` | Managed Postgres master promotion completes | Active connections to the old primary are severed. |
| `16:02:42Z` | All 14 `api` pods exit with code 1 on `'Connection terminated unexpectedly'` (`pg/lib/client.js:136`) | Simultaneous pod restart across `deploy/api`. Caused by `pg-pool` only attaching `error` listeners to idle clients, leaving checked-out GraphQL/storage clients with an unhandled `error` event. Fixed in `#2378` (`api/src/services/pgClientGuard.ts`, `guardPoolClients`), which attaches a permanent `error` listener to every physical client so a future promotion logs, drops the dead client on release, and reconnects without exiting. |
| `16:03Z`–`16:48Z` | `geodb-feeder` reconnects and drains lag | `geodb-feeder`'s `ReadOnlyPg` (`geodb-feeder/src/pgSource.ts`) attaches an `error` listener to its single `pg.Client`, clears `this.client = null` on disconnect or query error, and opens a fresh client on the next `read()` — `0` feeder restarts. `geodb:feeder_behind_seconds` peaked at `678 s` (`16:03Z`) and `1,529 s` (`16:18Z`), fell to `23 s` (`16:33Z`), and reached `0` by `16:48Z`. |
| `15:58Z` onward | Gateway shadow mismatches persist after lag returns to `0` | `gaia_api_gateway_shadow_mismatch_total` on `entity` (`statements_missing`), `entitiesOrderedByProperty` (`statements_missing`), and `relationsConnection` (`relation_edge`) jumped from `0–1`/h (prior 26 h baseline) to `50–150` per 10 min and stayed elevated (`~256`/h `entity`, `~97`/h `entitiesOrderedByProperty`, `~118`/h `relationsConnection`) because shadow reads kept hitting the missing statements from the 23 dead-lettered edits. Refusals stopped at `16:21:35Z`; no new damage accumulated after the burst. |

#### 2. What to check during and after a Postgres failover (read-only)

Run read-only checks in order before attributing symptoms to an `api` deploy or `geodb-0`:

| check | command or PromQL | what healthy looks like / what to look for |
| --- | --- | --- |
| `api` pod restarts and exit reason | `$K get pods -l app=api`, `$K describe pod <pod>`, `$K logs <pod> --previous --tail=50` | Post-`#2378`: `0` restarts from failover (`PostGraphile checked-out client error` or `PostgreSQL checked-out client error` logged instead). Pre-`#2378` or regression: pods exit code 1 with `'Connection terminated unexpectedly'`. Check `ApiRestartingRepeatedly` and `ApiReadinessFlapping`. |
| `geodb-feeder` restarts and `ReadOnlyPg` reconnect | `$K get pods -l app=geodb-feeder` and `$K logs deploy/geodb-feeder --since=1h \| tail -n 100` | `0` restarts (`ReadOnlyPg` drops the dead connection and reconnects on the next `read()`). Confirm `geodb:feeder_behind_seconds` and `geodb_feeder_consumer_lag` drain back to `0`. |
| Feeder dead letters and offset gaps | `sum by (kind) (increase(geodb_feeder_dead_letters_total{namespace="gaia", job="geodb-feeder"}[1h]))` and `sum(increase(geodb_feeder_offset_gaps_total{namespace="gaia", job="geodb-feeder"}[1h]))` | Both stay `0`. Any rise in `kind="intent"` (fires `GeoDbFeederDeadLetters` / `GeoDbFeederDeadLettersGrowing`) with `offset_gaps == 0` means geo-db refused specific intents (e.g. `ConflictingStatementBody`); grep `$K logs deploy/geodb-feeder --since=2h \| grep "intent refused by geo-db, skipped"` to count lines, edits, and Spaces. |
| Shadow mismatch onset vs. lag | `sum by (field, part) (increase(gaia_api_gateway_shadow_mismatch_total{namespace="gaia", job="api", field=~"entity\|entitiesOrderedByProperty\|relationsConnection", part=~"statements_missing\|relation_edge"}[1h]))` | Compare onset time against the maintenance window and `geodb:feeder_behind_seconds`. Mismatches that clear once `geodb:feeder_behind_seconds == 0` are transient lag; mismatches that persist after lag returns to `0` indicate permanent dead-lettered statements (repeated reads of a fixed missing set once refusals stop, not live write loss). |
| `kg-indexer` backlog drain | `$K get pods -l app=kg-indexer` and `$K logs deploy/kg-indexer --since=1h --tail=50` | `0` restarts; transient `sqlx` reconnect errors during promotion clear and batch processing resumes to drain the failover backlog. |

#### 3. Lead-only actions (do not run without lead approval)

- **Inspecting `/data/feeder/errors.jsonl` on the feeder PVC** (read-only `kubectl exec` or one-shot pod to extract refused statement ids and intent payloads).
- **Restarting or scaling `deploy/geodb-feeder` or `sts/geodb`:** a restart does not recover dead-lettered intents or repair missing statements, and scaling the feeder to 0 disrupts lag and soak windows.
- **Running a backfill or dead-letter repair Job** (e.g., `geodb-replay-deadletters` per §2b-quater-replay or a targeted Space repair Job with dry-run review first).
- **Editing `roll-exclude-windows.txt` or adding Alertmanager silences:** roll-excluding a Postgres failover window does **not** clear persistent mismatches caused by dead-lettered intents (see "Roll-excluded windows" in §6).
- **Flipping any geo-db serve or shadow flag** (`geodb-read-source` ConfigMap or `GEODB_*_SERVE` env vars) while post-failover mismatches remain unresolved.

## 8. Migrating the store across a persistent cut

geo-db's store carries a persistent revision (`/data/store/FORMAT`, line `persistent <n> <fingerprint>`). A serve built at
a different revision refuses to open the store; it does not touch it. The store is moved to the new revision by
`geodb-migrate`, which replays each Space's op log into a fresh root and checks every version's seal against the
recorded one. This applies to any geodb image at or past geo-db `b8211a3fe5` (the apostrophe fold, DR-167-318, revision
3 to 4), so also to gaia#1063, which needs an image at or past `7d32584825`. Images `289618ffbf` to `4d3b31dff4` are
revision 3 and do not need it.

The image carries the migrator since `build-geodb-image.yml` installs it as `/usr/local/bin/geodb-migrate`. Older
tags (`289618ffbf`, `4d3b31dff4`) have only serve and client. Rehearsed 2026-11-04 on a copy of the live store with the
image `geodb:7d32584825` (built from the branch that added the migrator).

Measured (2026-11-04, testnet store of 4.7 GiB: 100 Spaces, 57,857 versions, after the full backfill):

| step | result |
| --- | --- |
| volume snapshot of `data-geodb-0` (50 Gi, live) to ready | under 20 s |
| restore into a new PVC and a pod running | 14 s |
| old serve opens the crash-consistent copy, then SIGTERM | opens in 5 s, `closed: the final checkpoint written` |
| `geodb-migrate`, revision 3 to 4 (single thread, no CPU limit) | **1094 s (18 min 14 s)**, exit 0, `DONE migrate spaces=100 versions=57857`, every seal equal |
| migrator peak memory | 606 MiB (`VmHWM` 620,860 kB) |
| new store size | 4.7 GiB (same as the old) |
| new serve opens the migrated store | 2 s, 551 MiB resident at start; same `node` and `sealer` ids as the live serve, so the api's binding stays valid |
| new serve on an unmigrated store | `DefiniteRefusal: the store is at persistent revision 3 ... migrate it`, exit 1, store unchanged |
| 20 `entity` reads (`geodb-client pipe`, the api's reader key and card query) | the migrated copy answered byte-for-byte what live geodb-0 answered (20 of 20 frames, 13,731 bytes) |

Time scales with versions, about 53 a second here. Expect downtime of the migration plus about 5 minutes (scale-down,
Job start, image pull, serve start): roughly 25 minutes on this store, with the feeder paused the whole time (Kafka keeps
the edits; the feeder replays from its stored offset). The api sees geo-db down: in `shadow` that is `failed` results
only, in `on` every card falls back to Postgres.

A snapshot of a running serve is crash-consistent, and `geodb-migrate` refuses a store whose segment "ends in an
unsealed frame". To migrate (or rehearse on) a copy taken while serve was running, open the copy once with the old
serve under `geodb-supervisor` and stop it with SIGTERM (it writes its final checkpoint), then migrate. The procedure
below quiesces serve first, so it does not need that.

### 8a. Procedure

Order against deploy-v2: the pin PR can merge any time if its merge commit message has `[manual-roll]`
(without it `deploy-v2-on-merge` rolls the new pin on merge). Do steps 1 to 6 before the
`deploy-v2` dispatch in step 7. Deploying the new tag first is not harmful but is an outage: geodb-0 crash-loops on
the refusal above, readiness stays false, and the store is unchanged; scale it to 0 and carry on from step 3.

```bash
K="kubectl --context do-nyc2-geo-testnet-k8s -n gaia"
NEW=<10-char geodb tag, at or past 7d32584825>
# 0. image with serve, client and migrate; the tag must exist and carry the migrator.
gh workflow run build-geodb-image.yml --ref main -f geodb_ref=$NEW        # ~8 min
doctl registry repository list-tags geodb --registry geo | grep $NEW
# 1. PR: change the pin to $NEW in geodb/k8s/v2/geodb.yaml (serve) and geodb/k8s/v2/geodb-feeder.yaml (the feeder's
#    geodb-setup init container) and api/k8s/v2/api.yaml. Merge it; nothing deploys.
# 2. before-picture: 20 entity reads from live (a throwaway pod, §8c), saved as before.out. Silence GeoDbFeederDown,
#    GeoDbFeederStalled, GeoDbFeederLagHigh, ApiGeoDbCardShadowFailing and GeoDbOutbox.* (GeoDbOutboxMirrorErrors,
#    GeoDbOutboxMirrorDropped: serve is down, so the notification-indexer mirror fails) for 1 h.
# 3. quiesce: feeder first, then serve (SIGTERM, the supervisor forwards SIGINT, serve writes its final checkpoint).
$K scale deployment/geodb-feeder --replicas=0 && $K wait --for=delete pod -l app=geodb-feeder --timeout=120s
$K logs -f geodb-0 > /tmp/geodb-0-shutdown.log 2>&1 &
$K scale statefulset/geodb --replicas=0 && $K wait --for=delete pod/geodb-0 --timeout=330s
grep 'closed: the final checkpoint written' /tmp/geodb-0-shutdown.log      # must print; if not, stop and look
# 4. rollback point: snapshots of both volumes while nothing writes. Keep them until step 9.
for pvc in data-geodb-0 geodb-feeder-state; do
  cat <<EOF | $K apply -f -
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshot
metadata: {name: premigrate-rev3-$pvc, namespace: gaia}
spec: {volumeSnapshotClassName: do-block-storage, source: {persistentVolumeClaimName: $pvc}}
EOF
done
$K get volumesnapshot            # both READYTOUSE true before going on
```

5. Migrate in a Job on `data-geodb-0`. It checks the store is at revision 3, writes `store-rev4` next to `store`, checks
   the migrator's `DONE` line and that the new FORMAT says revision 4, and only then swaps the directories. The old
   store stays on the volume as `store-rev3` (4.7 GiB of the 50 Gi). Nothing is deleted. A failed run leaves `store`
   untouched; delete the Job and apply it again (it clears `store-rev4` first).

```bash
cat <<EOF | $K apply -f -
apiVersion: batch/v1
kind: Job
metadata: {name: geodb-migrate, namespace: gaia}
spec:
  backoffLimit: 0
  ttlSecondsAfterFinished: 86400
  template:
    spec:
      restartPolicy: Never
      enableServiceLinks: false
      automountServiceAccountToken: false
      securityContext: {runAsNonRoot: true, runAsUser: 1001, runAsGroup: 1001, fsGroup: 1001}
      imagePullSecrets: [{name: geo}]
      volumes:
        - {name: data, persistentVolumeClaim: {claimName: data-geodb-0}}
        - {name: serve-config, configMap: {name: geodb-serve-config}}
        - {name: store-secret, secret: {secretName: geodb-store-secret, defaultMode: 0440}}
      containers:
        - name: migrate
          image: registry.digitalocean.com/geo/geodb:$NEW
          command:
            - sh
            - -c
            - |
              set -eu
              cd /data
              [ ! -e store-rev3 ] || { echo "store-rev3 exists: an earlier migration was not cleaned up"; exit 1; }
              grep -q '^persistent 3 ' store/FORMAT
              rm -rf store-rev4
              geodb-migrate --from /data/store --to /data/store-rev4 \
                --secret-file /etc/geodb/store-secret/secret.hex --config /etc/geodb/serve.cfg > migrate.log 2>&1 \
                || { tail -n 5 migrate.log; exit 1; }
              tail -n 2 migrate.log
              n=\$(ls store/ops | wc -l)
              grep -q "^DONE migrate spaces=\$((n)) " migrate.log
              grep -q '^persistent 4 ' store-rev4/FORMAT
              mv store store-rev3 && mv store-rev4 store
              echo swapped
          volumeMounts:
            - {name: data, mountPath: /data}
            - {name: serve-config, mountPath: /etc/geodb/serve.cfg, subPath: serve.cfg, readOnly: true}
            - {name: store-secret, mountPath: /etc/geodb/store-secret, readOnly: true}
          resources:
            requests: {memory: 4Gi, cpu: "500m"}   # the serve's own figures; a smaller limit is refused, see below
            limits: {memory: 6Gi}
          securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: [ALL]}}
EOF
$K wait --for=condition=complete job/geodb-migrate --timeout=45m     # ~18 min here; progress: $K exec job/geodb-migrate -- wc -l /data/migrate.log
$K logs job/geodb-migrate                                              # DONE migrate spaces=<n> versions=<m>, then "swapped"
```

The Job's memory limit must be the serve's (request 4Gi, limit 6Gi), not the migrator's 606 MiB. `geodb-migrate` opens the
new root at the `medium` profile, like the serve, and that open reads the container's memory limit (cgroup `memory.max`)
and refuses a limit below the profile's floor. With a 2Gi limit the Job ended within seconds, `migrate.log` held only
`error: DefiniteRefusal`, and no `store-rev4` was created (the old store is untouched, since the script only swaps after
success). The memory is not used: the migrator peaked at 606 MiB under a 6Gi limit.

6. Check the Job log: `spaces` equals the number of Spaces before (100 on 2026-11-04) and no line says a seal differs.
7. Bring both back on the new image. `deploy-v2` `geodb-serve` applies `geodb.yaml` (StatefulSet `replicas: 1`) and `geodb-feeder` applies
   `geodb-feeder.yaml` (Deployment `replicas: 1`), so the two dispatches scale them back up; geodb-0 opens the migrated store.

```bash
gh workflow run deploy-v2.yml --ref main -f service=geodb-serve -f tag=pinned -f cluster=geo-testnet-k8s
gh workflow run deploy-v2.yml --ref main -f service=geodb-feeder -f tag=<FEEDER TAG> -f cluster=geo-testnet-k8s
$K rollout status statefulset/geodb && $K rollout status deployment/geodb-feeder
$K get cm geodb-space-map -o jsonpath='{.data.node-id}{"\n"}{.data.sealer-id}{"\n"}'   # unchanged from before step 3
$K logs geodb-0 | head -5                                                              # listen / node / sealer / serving
# api last, as in §1 (e), so its init container pulls the same client: gaia api deploy.
```

8. Verify: the same 20 reads as step 2 (§8c) give `after.out`; `cmp before.out after.out` (an entity the feeder
   edited since differs legitimately, so use entities that are quiet). Then watch `geodb_feeder_consumer_lag` fall
   and the shadow `match` share return to its earlier level (§2).
9. After a day on the new revision, delete the rollback points: `$K delete volumesnapshot premigrate-rev3-data-geodb-0
   premigrate-rev3-geodb-feeder-state` and remove `store-rev3` from the volume with a Job like step 5 whose script is
   `rm -rf /data/store-rev3 /data/migrate.log`, with serve scaled to 0 for it (the volume is ReadWriteOnce). Resume the alerts.

### 8b. Rollback

Keep the snapshots from step 4 and the `store-rev3` directory until step 9.

- Before the feeder has run on the migrated store (steps 5 to 7 done, nothing applied since): scale both to 0 as in
  step 3, swap back in a one-shot Job or pod on `data-geodb-0` (`mv store store-rev4-discarded && mv store-rev3 store`),
  revert the pin PR (or `deploy-v2` from the previous commit), and bring the feeder up. The old serve opens the
  untouched revision 3 store.
- After the feeder has applied edits on the migrated store: `store-rev3` is behind the feeder's stored offset, so restore
  both volumes together. Scale both to 0; delete PVCs `data-geodb-0` and `geodb-feeder-state`; create each again with the
  same name, size and class and `dataSource: {apiGroup: snapshot.storage.k8s.io, kind: VolumeSnapshot, name:
  premigrate-rev3-<pvc>}`; revert the pin; `deploy-v2`. The feeder resumes at its snapshotted offset, so the topic's
  retention must still cover it (check the offset in `/data/feeder/offsets.json` against the topic before deleting
  anything). The api binding needs no change: node and sealer ids do not move.

### 8c. The read check

A throwaway pod that reads with the api's own key and query, so nothing writes. Use the old image for live geodb-0
(revision 3) and `$NEW` against the migrated one; the wire grammars are the same (`geodb-client check` prints `same`).

```bash
# 20 (gaia space, entity) pairs spread over the feeder's journal, mapped to geo-db Spaces by the space map
$K exec deploy/geodb-feeder -c feeder -- sh -c 'n=$(wc -l < /data/feeder/known-entities.log); \
  awk -v n=$n "BEGIN{s=int(n/20)} NR%s==1 && c<20 {print; c++}" /data/feeder/known-entities.log' > sample.txt
$K get cm geodb-space-map -o jsonpath='{.data.space-map\.json}' > spacemap.json
python3 - <<'EOF' > reads.tsv
import json
m = json.load(open("spacemap.json"))
for line in open("sample.txt"):
    g, e = line.strip().split("|")
    print(f'{m[g]["geo"]}\t.{{ .version = 1, .select = .{{ .c = .{{ .field = "entity", .args = .{{ .id = "{e}" }} }} }} }}')
EOF
# a pod with the reader key (fsGroup so the 0440 key file is readable) and the image under test; then
#   printf 'version = 1\nlisten = tcp:<geodb Service ClusterIP>:7447\nnode = <node-id from the ConfigMap>\n' > /tmp/binding.txt
#   geodb-client --key /etc/geodb/reader-key/key --binding /tmp/binding.txt pipe < reads.tsv > out
# every request answers `+<n>` and its rows; `-<n>` is a refusal.
```

### 8d. 2026-11-24: roll 99fdac58cf → 862d06166d (revision 5 → 9, migrate)

This is §8a applied to this roll, with every number read from the code at the two commits and from the cluster on
2026-11-24 ~19:15Z. Where it differs from §8a (the feeder is not scaled; the Job budget; the client order), this section wins.

What changes, read from geo-db `src/format/revision.zig` and the wire tables at each commit:

| | `99fdac58cf` (live) | `862d06166d` |
| -- | -- | -- |
| `persistent_revision` (store FORMAT) | 5 | 9 |
| wire payload / min supported | 22 / 18 | 23 / 18 |
| wire mutate / min supported | 8 | 9 / 8 |
| query plan dag | 21 | 22 |
| wire frame | 19 | 19 |

- **Serve does not migrate on open.** The new serve refuses a revision-5 store (`DefiniteRefusal`,
  `IncompatibleFormatVersion`) and leaves it untouched; deploying the image before step 3 is an outage, not damage.
- **The new serve accepts the old clients** (payload 22 ≥ 18, mutate 8 ≥ 8). **The old serve refuses new clients**
  (payload 23 > 22). So: serve first, then clients; on rollback, clients first, then serve.
- **Migrate needs `>= 8e79f290e2`** (ISS-817-204); `8e79f290e2` is an ancestor of `862d06166d`. ISS-815-336 and ISS-797-562
  are also fixed there.
- `geodb-migrate` opens the old root read-only and without its lock, replays every Space into a fresh root, re-checks
  every seal, carries `derived/`, `work/`, `.replica` custody and `AUTHORITY`, and prints `DONE migrate spaces=N versions=M`.
  It refuses an unsealed tail, so serve must stop cleanly first.

**Kinds migrate stops on** (each a typed `Unsupported`, nothing written to `store`): merge or publish into a Branch, a
Branch header with ops, tail, ordered, detached Embedding, erasure, rehost, dropped_discard, legacy_provenance_seal,
reclaimed_versionless_space, `UnsupportedCodec`. Live on 11-24: `geodb-client spaces` lists **1629 Spaces, all Public,
0 Branch**; `geodb_spaces_in_use` 1629; `/data/store/ops` holds 1629 directories. The 99fdac58cf wire has no opcode that
creates an ordered Space, and the feeder writes only `found` and `apply` (no erasure, no embedding). Not proved from
outside: reclaimed_versionless_space. If it is present the Job stops with `Unsupported` and `store` is untouched; abort
(step 3, last bullet).

**Disk:** `data-geodb-0` is 50Gi (52.5 GB); 17.15 GB used, of which `store` is 17.0 GB; 32.67 GB free. The migrated root
is 1.7 to 9.6 % smaller than its source, so ≥ 1.2x the store free (20.4 GB) holds, and ~15 GB is left after the run with
`store-rev5` kept. **Snapshots:** 13 on `data-geodb-0` (DO limit 25).

**Duration:** migrate is bound by one commit per seal. The 11-11 live 4 → 5 run took 3 h 52 min for 389,252 versions
(~28 seals/s); live has ~420k now (389k + 11,955 sealed since 11-20 01:23Z + the days between). Serial: ~4 h 10 min.
`--threaded --jobs 4`: ~1.9x on m4, so ~2 h 15 min. `--jobs 8` hit a retry assert in an earlier run; do not use it.
Budget 2.5 h of serve downtime, 4.5 h worst case.
**Measured 11-25 (§8e): 90 min 40 s of wall time for the rev-9 to rev-10 run (the `replay_ms`/`commit_ms` figures in its log are summed thread time, not wall); budget 2 h of serve downtime, 3 h worst case.**

**The feeder during the downtime: leave it running.** `apply.ts` retries a transient failure (geo-db down) forever with
backoff and never dead-letters it (`main.ts`: "message failed, retrying (never skipped)"); `/health/liveness` always
answers 200, so the pod is not restarted; Kafka offsets commit only after an apply, and retention is 7 days. No apply can
land while serve is down, so `geodb-feeder-state` does not change between step 1 and step 4; its snapshot in step 2 is
consistent with `store-rev5`.

```bash
K(){ kubectl --context do-nyc2-geo-testnet-k8s -n gaia "$@"; }
NEW=862d06166d
OLD=99fdac58cf
# 0. preconditions
doctl registry repository list-tags geodb --registry geo | grep "$NEW"   # the tag must exist (build run 45467714576)
#    merge the pin PR with [manual-roll] in the commit message (without it the merge rolls the pin). Silence for 5 h: GeoDbFeederDown, GeoDbFeederStalled, GeoDbFeederLagHigh, the
#    per-consumer *Stalled alerts, GeoDbOutboxMirror*, GeoDbSessionsAllGone, GeoDbVotesCountMirrorLag,
#    ApiGeoDbCardShadowFailing, ApiGeoDbCardFallbackRateHigh.
#    before-picture: §8c reads -> before.out; Prometheus geodb_sessions_by_wire_payload (rev22 = all), geodb_wire_refused_total (0).
K get cm geodb-space-map -o jsonpath='{.data.node-id}{"\n"}{.data.sealer-id}{"\n"}' > ids.before
# 1. quiesce serve only (SIGTERM; the supervisor forwards SIGINT; serve writes its final checkpoint). The feeder stays up.
K logs -f geodb-0 > geodb-0-shutdown.log 2>&1 &
K scale statefulset/geodb --replicas=0 && K wait --for=delete pod/geodb-0 --timeout=330s
grep 'closed: the final checkpoint written' geodb-0-shutdown.log       # must print; if not, stop and look
# 2. rollback points while nothing writes. Keep until step 7.
for pvc in data-geodb-0 geodb-feeder-state; do
  cat <<YAML | K apply -f -
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshot
metadata: {name: premigrate-rev5-$pvc, namespace: gaia}
spec: {volumeSnapshotClassName: do-block-storage, source: {persistentVolumeClaimName: $pvc}}
YAML
done
K get volumesnapshot premigrate-rev5-data-geodb-0 premigrate-rev5-geodb-feeder-state   # both READYTOUSE true
```

3. Migrate in a Job on `data-geodb-0`. It checks revision 5, writes `store-rev9` beside `store`, checks the `DONE` line
   against the Space count and the new FORMAT, and only then swaps. `store-rev5` stays on the volume. The log goes to
   `migrate-rev9.log` (the 11-11 `migrate.log` is still there).

```bash
cat <<YAML | K apply -f -
apiVersion: batch/v1
kind: Job
metadata: {name: geodb-migrate, namespace: gaia}
spec:
  backoffLimit: 0
  ttlSecondsAfterFinished: 86400
  template:
    spec:
      restartPolicy: Never
      enableServiceLinks: false
      automountServiceAccountToken: false
      securityContext: {runAsNonRoot: true, runAsUser: 1001, runAsGroup: 1001, fsGroup: 1001}
      imagePullSecrets: [{name: geo}]
      volumes:
        - {name: data, persistentVolumeClaim: {claimName: data-geodb-0}}
        - {name: serve-config, configMap: {name: geodb-serve-config}}
        - {name: store-secret, secret: {secretName: geodb-store-secret, defaultMode: 0440}}
      containers:
        - name: migrate
          image: registry.digitalocean.com/geo/geodb:$NEW
          command:
            - sh
            - -c
            - |
              set -eu
              cd /data
              [ ! -e store-rev5 ] || { echo "store-rev5 exists: an earlier attempt was not cleaned up"; exit 1; }
              grep -q '^persistent 5 ' store/FORMAT
              rm -rf store-rev9
              geodb-migrate --from /data/store --to /data/store-rev9 --threaded --jobs 4 \
                --secret-file /etc/geodb/store-secret/secret.hex --config /etc/geodb/serve.cfg > migrate-rev9.log 2>&1 \
                || { tail -n 5 migrate-rev9.log; exit 1; }
              tail -n 2 migrate-rev9.log
              n=\$(ls store/ops | wc -l)
              grep -q "^DONE migrate spaces=\$((n)) " migrate-rev9.log
              grep -q '^persistent 9 ' store-rev9/FORMAT
              mv store store-rev5 && mv store-rev9 store
              echo swapped
          volumeMounts:
            - {name: data, mountPath: /data}
            - {name: serve-config, mountPath: /etc/geodb/serve.cfg, subPath: serve.cfg, readOnly: true}
            - {name: store-secret, mountPath: /etc/geodb/store-secret, readOnly: true}
          resources:
            requests: {memory: 5Gi, cpu: "500m"}   # the serve's figures (geodb.yaml); a 2Gi limit is refused
            limits: {memory: 7Gi}
          securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: [ALL]}}
YAML
K wait --for=condition=complete job/geodb-migrate --timeout=5h
K logs job/geodb-migrate          # DONE migrate spaces=1629 versions=<m>, then "swapped"
```

   - Expect `spaces=1629` (the 11-24 count) and no line saying a seal differs.
   - **A typed stop** (`Unsupported ...`, `DefiniteRefusal`) leaves `store` at revision 5 and creates no swap. Abort the
     roll: `K delete job geodb-migrate`, revert the pin PR, `deploy-v2 geodb-serve tag=pinned` from the reverted `main`
     (serve comes back on `$OLD` over the untouched store), un-silence. Clear `store-rev9` later with a one-shot Job.
   - The image carries no store-check binary (it ships geodb-client, geodb-migrate, geodb-serve, geodb-supervisor), so the
     strict store check from the geo-db plan cannot run here. The migrator's own seal re-check plus step 5 are the proof.

```bash
# 4. serve on the new image (deploy-v2 applies geodb.yaml with replicas: 1)
gh workflow run deploy-v2.yml --ref main -f service=geodb-serve -f tag=pinned -f cluster=geo-testnet-k8s
K rollout status statefulset/geodb --timeout=900s
K logs geodb-0 | head -20      # --allow-plaintext added by the supervisor (ISS-781-472: prove it here), listen, metrics, serving:
K get cm geodb-space-map -o jsonpath='{.data.node-id}{"\n"}{.data.sealer-id}{"\n"}' | diff - ids.before   # unchanged
#    the feeder (still on the $OLD client, payload 22) reconnects by itself; watch its applied counter move.
#    then the clients, one at a time, each with the image tag it already runs (deploy-v2 re-applies the yaml, whose
#    geodb-setup init container now pulls geodb:$NEW):
for s in geodb-feeder hermes-ipfs-cache hermes-pipeline topology-indexer vote-indexer search-indexer \
         notification-indexer delivery-worker ranking-indexer scoring-service proposal-executor api; do
  echo "${s}: deploy with its current tag (K get deploy,cronjob -l app=$s -o wide), then K rollout status"
done
#    CronJobs and one-shot Jobs in the PR pick the new init image on their next apply; until then they run the $OLD
#    client, which the new serve accepts.
```

5. Proofs, all read-only:
   - every live geodb image is `$NEW`:
     `K get sts,deploy,cronjob -o json | jq -r '.items[] | .metadata.name as $n | (.spec.template.spec // .spec.jobTemplate.spec.template.spec) | (.initContainers // []) + .containers | .[] | select(.image|test("/geodb:")) | "\($n) \(.image)"'`
     (28 rows on 11-24: the serve plus 27 `geodb-setup` init containers);
   - Prometheus: `geodb_sessions_by_wire_payload` moves from `rev22` to `rev23` as clients roll;
     `geodb_wire_refused_total{reason="revision"}` stays 0 and `GeoDbWireRevisionRefused` does not fire;
   - `geodb-client spaces` from the feeder pod lists 1629 Public Spaces;
   - feeder: applied counter rising, dead letters 0, `geodb_feeder_consumer_lag` falling to its pre-roll level;
   - §8c reads give `after.out`; `cmp before.out after.out` on quiet entities.
6. Rollback. Keep `store-rev5` and both `premigrate-rev5-*` snapshots until step 7. An image swap alone never rolls
   back: the `$OLD` serve refuses a revision-9 store.
   - (a) Before the feeder has applied anything on the migrated store: clients back to `$OLD` first (revert the pin PR,
     redeploy each client as in step 4, api first is fine). Then scale `sts/geodb` to 0, swap back with a one-shot
     Job on `data-geodb-0` (`mv store store-rev9-discarded && mv store-rev5 store`), and `deploy-v2 geodb-serve
     tag=pinned` from the reverted `main`.
   - (b) After the feeder has applied on revision 9: `store-rev5` is behind the feeder's stored offset. Do (a) and also
     restore `geodb-feeder-state` from `premigrate-rev5-geodb-feeder-state` (scale the feeder to 0, recreate the PVC
     with `dataSource` the snapshot, deploy), so the feeder replays from the quiesce point; check
     `/data/feeder/offsets.json` is still inside the 7-day retention first. Or restore both PVCs from the snapshots as in §8b.
   - Keep Relay `readGrantTtlMs` ≤ 5000 while any `$OLD` serve is live.
   - Neither a snapshot nor `store-rev5` carries the revision-9 `AUTHORITY`; a later re-roll starts at `policy_epoch=0`.
7. After a day on revision 9: delete `premigrate-rev5-data-geodb-0` and `premigrate-rev5-geodb-feeder-state`, and remove
   `store-rev5` and `migrate-rev9.log` with a one-shot Job (serve scaled to 0; the volume is ReadWriteOnce). Un-silence.

Open caveats on 11-24: ISS-781-472 (the supervisor's `--allow-plaintext` detection) is still unproved on live; the
commits after the candidate manifest are not N-1 tested; the pin's `geodb-e2e` is not a gate.

### 8e. 2026-11-25: roll to `9fb1312796` (revision 9 → 10, migrate), what it cost, and the template for the next one

§8d is the procedure; this section is its record for the revision 9 → 10 roll and the reusable Job. Where a number below
differs from a §8d estimate, this section wins. Everything here was read off the live roll on 2026-11-25.

| | measured on 11-25 |
| -- | -- |
| migrate Job | `geodb-migrate-rev10`, image `geodb:9fb1312796`, `persistent_revision` 9 to 10 |
| result | `DONE migrate spaces=1632 versions=497334`, then the swap, finished 23:45:21Z |
| time | Job wall **90 min 40 s** (`geodb-migrate-rev10`, 22:14:41Z to 23:45:21Z, `kubectl -n gaia get job`). The log's `replay_ms=5418073` + `commit_ms=20227260` (about 7.1 h) is thread time summed across `--jobs` workers, not wall; do not read it as downtime |
| volume | `data-geodb-0` grown to **99 Gi before the Job** (the §8d 50 Gi no longer held); 31 G used after, `store-rev9` kept on it as the rollback source |
| rollback points | VolumeSnapshots `premigrate-rev10-<pvc>` (`data-geodb-0` and `geodb-feeder-state`), taken after serve stopped and before the Job |
| serve on the new root | opened in **7.4 s**; `geodb-space-map` node and sealer ids byte-identical before and after |
| client roll | 12 clients through `deploy-v2`, each with the image tag it already ran, `api` last |
| after the roll | `geodb_wire_refused_total` stayed 0 (every reason); `geodb_sessions_by_wire_payload` showed every session on `rev23`; feeder consumer lag 0 |
| alerts that fired | one `GeoDbOutboxMirrorErrors` (warning), from the notification-indexer restarting while serve was down. It resolves once serve is back; it is on the silence list for the next roll |
| alerts in place | the `geodb-serve` PrometheusRule (36 alerts, `monitoring/k8s/v2/geodb-serve-alerts.yaml`) was merged and applied before the roll |

What to change from §8d next time:

- **Budget from the wall time, not the log's phase figures.** The measured run was 90 min 40 s of wall (497k versions, 1632
  Spaces, 15 G). Budget 2 h of serve downtime for a store of that size, silence for 3 h, and re-check at the 2 h mark.
  `GeoDbMigrateJobRunningLong` warns at 3 h of an active `geodb-migrate-*` Job (twice the measured wall; it was 4 h on a
  "1.5-2 h" estimate, then briefly 9 h on the mistaken 7 h summed-thread figure); it matches the `--timeout=3h` wait above.
  A larger store will run longer, so scale the budget with the store and re-read the wall time of the Job, not `*_ms`.
- **Grow the volume first.** Required free space is the new root plus the kept old root. Check `df` on `data-geodb-0` before
  quiescing; a Job that fills the disk stops mid-migrate with `store` untouched, but you have lost the window.
- **Add `GeoDbOutboxMirrorErrors` to the silence list** (already named in §8a step 2) and expect it anyway if a
  notification-indexer pod restarts during the downtime.
- **Watch the roll on the dashboard.** The `geo-db serve: U5 fold and Aura warm` Grafana dashboard
  (`monitoring/k8s/v2/geodb-serve-dashboard.yaml`) has a post-roll row: store fenced, `sts/geodb` ready replicas and serve
  restarts, wire refusals by reason, Aura warm jobs. After the serve step: fenced 0, ready 1, restarts +1, refusals 0.

The Job (a template: set `NEW`, `FROM_REV`, `TO_REV`, the log name and the PVC size check; the image tag must exist in the
registry and carry `/usr/local/bin/geodb-migrate`). It checks the source revision, refuses to start over a leftover
`store-rev$FROM_REV`, migrates into `store-rev$TO_REV`, checks the `DONE` line against the Space count and the new FORMAT,
and swaps only then. Add `--threaded --jobs 4` as in §8d if the run should be shorter; `--jobs 8` hit a retry assert.

```bash
K(){ kubectl --context do-nyc2-geo-testnet-k8s -n gaia "$@"; }
NEW=9fb1312796 FROM_REV=9 TO_REV=10
K get pvc data-geodb-0 -o jsonpath='{.status.capacity.storage}{"\n"}'     # 99Gi on 11-25; df it: free >= the store's size
cat <<YAML | K apply -f -
apiVersion: batch/v1
kind: Job
metadata: {name: geodb-migrate-rev$TO_REV, namespace: gaia}
spec:
  backoffLimit: 0
  ttlSecondsAfterFinished: 86400
  template:
    spec:
      restartPolicy: Never
      enableServiceLinks: false
      automountServiceAccountToken: false
      securityContext: {runAsNonRoot: true, runAsUser: 1001, runAsGroup: 1001, fsGroup: 1001}
      imagePullSecrets: [{name: geo}]
      volumes:
        - {name: data, persistentVolumeClaim: {claimName: data-geodb-0}}
        - {name: serve-config, configMap: {name: geodb-serve-config}}
        - {name: store-secret, secret: {secretName: geodb-store-secret, defaultMode: 0440}}
      containers:
        - name: migrate
          image: registry.digitalocean.com/geo/geodb:$NEW
          command:
            - sh
            - -c
            - |
              set -eu
              cd /data
              [ ! -e store-rev$FROM_REV ] || { echo "store-rev$FROM_REV exists: an earlier attempt was not cleaned up"; exit 1; }
              grep -q '^persistent $FROM_REV ' store/FORMAT
              rm -rf store-rev$TO_REV
              geodb-migrate --from /data/store --to /data/store-rev$TO_REV \\
                --secret-file /etc/geodb/store-secret/secret.hex --config /etc/geodb/serve.cfg > migrate-rev$TO_REV.log 2>&1 \\
                || { tail -n 5 migrate-rev$TO_REV.log; exit 1; }
              tail -n 2 migrate-rev$TO_REV.log
              n=\$(ls store/ops | wc -l)
              grep -q "^DONE migrate spaces=\$((n)) " migrate-rev$TO_REV.log
              grep -q '^persistent $TO_REV ' store-rev$TO_REV/FORMAT
              mv store store-rev$FROM_REV && mv store-rev$TO_REV store
              echo swapped
          volumeMounts:
            - {name: data, mountPath: /data}
            - {name: serve-config, mountPath: /etc/geodb/serve.cfg, subPath: serve.cfg, readOnly: true}
            - {name: store-secret, mountPath: /etc/geodb/store-secret, readOnly: true}
          resources:
            requests: {memory: 5Gi, cpu: "500m"}   # the serve's figures (geodb.yaml); a 2Gi limit is refused
            limits: {memory: 7Gi}
          securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: [ALL]}}
YAML
K wait --for=condition=complete job/geodb-migrate-rev$TO_REV --timeout=3h
K logs job/geodb-migrate-rev$TO_REV      # DONE migrate spaces=<n> versions=<m>, then "swapped"
```

Rollback and cleanup are §8d steps 6 and 7 with the revision numbers swapped: keep `store-rev9` and `premigrate-rev10-*` for
a day, clients back to the old image first, then swap `store-rev9` back and redeploy serve; a typed `Unsupported` or
`DefiniteRefusal` leaves `store` at revision 9 and creates no swap.

## 9. Snapshots: the only recovery source

geo-db has no replica, and a rebuild is not a recovery path. `testnet.knowledge.edits` keeps 7 days
(`retention.ms=604800000`), so a rebuild needs the Postgres backfills, takes about 5 h, and comes out with different
statement ids (recovery timing study, 2026-11-05). A restore from a snapshot reached serving in about 20 s and caught
up in under a minute. Two rules follow:

1. A snapshot pair is never more than about 6 days old (inside Kafka's 7 days).
2. **Take a pair after every backfill** (§2b, §2c, §2e, §2b-bis, §2b-ter) and after anything else that writes
   without going through Kafka. Those writes live only in the store and in snapshots; a snapshot from before the
   backfill restores without them (the 2026-11-05 `pretimes-*` clone lacked createdAt/updatedAt on every card).

### 9a. The scheduled pair (geodb/k8s/v2/geodb-snapshot.yaml)

CronJob `geodb-snapshot`, daily at 09:17 UTC. Each run makes one pair, `sched-<stamp>-geodb-feeder-state` then
`sched-<stamp>-data-geodb-0`, labelled `app=geodb-snapshot,snapshot-kind=scheduled,snapshot-stamp=<stamp>`. It waits
for each to be `readyToUse` (10 min timeout each, or until the snapshot reports an error) and exits non-zero otherwise, removing its own partial pair. After a
good run it deletes all but the newest 7 stamps (7 days of history). Retention selects by those labels only: the
hand-made `pre*`/`post*` snapshots are never touched.

**The 25-snapshot cap, and prune-first.** DigitalOcean allows 25 snapshots per volume, counting ones with no
VolumeSnapshot object (a snapshot made by hand in the DO console or API). A create over the cap is accepted by
Kubernetes but never becomes `readyToUse`; its `.status.error` carries DO's refusal. Retention after a good run cannot
fix that, because the run never succeeds. So each run prunes first: before creating, while either PVC has `SNAPSHOT_CAP-1`
(24) or more VolumeSnapshots, it deletes the oldest pair of its own kind (`snapshot-kind=scheduled` or `scheduled-4h`,
same labels as retention) until both are under, and never leaves fewer than `KEEP-1` pairs of that kind. Look for
`prune-first:` lines in the Job log. If it logs `WARNING: still at/over CAP-1`, the remainder is manual, unlabelled or
DO-only snapshots: list the volume's snapshots on the DO side and delete the ones that have done their job. While
waiting for `readyToUse` the script also reads `.status.error` and fails at once (not after 10 min); a message naming a
limit or quota is logged as `CAP HIT`. `geodb/test-snapshot.sh` covers both.

Order is the consistency rule. The feeder writes `offsets.json` only after serve has applied the message, so the
state volume at time T1 is always behind the data at T1. Snapshotting the state first (and waiting for it) and the
data after means the saved offsets are never ahead of the saved data. A restore then replays a few edits the data
already holds, which the feeder treats as idempotent (§7), instead of skipping edits the data lacks. Do not reverse
the order and do not restore one volume of a pair without the other.

Alerts (monitoring/k8s/v2/geodb-snapshot-alerts.yaml): `GeoDbSnapshotJobFailed` (a run failed; the Job stays a
week), `GeoDbSnapshotStale` (no success for 36 h, or the CronJob is absent), `GeoDbSnapshotTooOld` (5 days, critical).

```bash
K="kubectl --context do-nyc2-geo-testnet-k8s -n gaia"
$K get cronjob geodb-snapshot
$K get volumesnapshot -l app=geodb-snapshot,snapshot-kind=scheduled --sort-by=.metadata.creationTimestamp
$K logs job/<failed job>
```

### 9b. A manual snapshot (before a risky change, and after every backfill)

Same order as the CronJob: state, wait, data, wait. Name it yourself and leave off the `snapshot-kind=scheduled`
label, so the CronJob's retention never deletes it. Delete it by hand when it has done its job.

```bash
N=postbackfill-$(date -u +%m%d%H%M)        # any prefix that is not sched-
for pvc in geodb-feeder-state data-geodb-0; do
  cat <<EOF | $K apply -f -
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshot
metadata: {name: $N-$pvc, namespace: gaia}
spec: {volumeSnapshotClassName: do-block-storage, source: {persistentVolumeClaimName: $pvc}}
EOF
  $K wait volumesnapshot/$N-$pvc --for=jsonpath='{.status.readyToUse}'=true --timeout=600s
done
```

To run the scheduled kind now instead (it will be pruned like any other): `$K create job --from=cronjob/geodb-snapshot
geodb-snapshot-$(date -u +%m%d%H%M)`.

A backfill Job holds the feeder at 0 replicas, so the state volume is quiet and the pair is consistent without any
other step. After step 5 of §2b (backfill finished, feeder still at 0) take the pair, then start the feeder.

### 9c. Restoring

Restore both volumes of one pair together, as in §8b ("After the feeder has applied edits"): scale the feeder and
`statefulset/geodb` to 0, delete PVCs `data-geodb-0` and `geodb-feeder-state`, create each again with the same name,
size (50Gi / 5Gi) and class and `dataSource: {apiGroup: snapshot.storage.k8s.io, kind: VolumeSnapshot, name:
<pair>-<pvc>}`, scale both back up. The api binding needs no change (node and sealer ids are in the store). Before
deleting anything, check the pair's age against Kafka: the feeder resumes at the saved offset, so it must still be
inside the 7-day retention (compare the pair's `offsets.json` partition offsets with the topic's low watermark). A
snapshot older than the last backfill restores without that backfill's writes; run it again (§2b).

**The restored feeder must not reuse the live consumer groups.** kafkajs resumes a group from its committed offset and
only falls back to `fromBeginning` when the group has no commit. The feeder resets a group to earliest only when
`!store.hadOffsets` (`geodb-feeder/src/main.ts`, and the same check in each keyed consumer), and a restored state
volume has `offsets.json`, so it never resets. The live group has committed past the snapshot, so a restored feeder
that joins it starts at the group's commit and silently skips every message between the snapshot's `offsets.json`
and that commit. The `offsets.json` skip (`offset <= lastDone`) is what makes a replay from earliest cheap and safe,
so the fix is to make the group start from earliest. Either of these, before the feeder starts:

1. **A fresh group id for every consumer (preferred).** Set a new, unique value on `KAFKA_GROUP_ID` and on every
   other `KAFKA_*_GROUP_ID` the feeder reads (they are all in `geodb-feeder/src/config.ts`):
   `KAFKA_MEMBERSHIP_GROUP_ID`, `KAFKA_MEMBERSHIP_KEYED_GROUP_ID`, `KAFKA_PROPOSALS_GROUP_ID`, `KAFKA_VOTES_GROUP_ID`,
   `KAFKA_PROPOSAL_VOTES_GROUP_ID`, `KAFKA_PROPOSAL_ACTIONS_GROUP_ID`, `KAFKA_SUBSPACES_GROUP_ID`,
   `KAFKA_SPACE_VOTING_SETTINGS_GROUP_ID`, `KAFKA_PROPOSAL_VERSIONS_GROUP_ID`, `KAFKA_PROPOSAL_STATUS_GROUP_ID`,
   `KAFKA_RANKS_GROUP_ID`, `KAFKA_SPACE_CREATIONS_GROUP_ID`. A consumer you leave on its default name joins the old
   group and skips the gap, so set all thirteen, even the ones whose flag is off today.

   ```bash
   S=restore-$(date -u +%Y%m%d)
   $K set env deploy/geodb-feeder KAFKA_GROUP_ID=geodb-feeder-$S KAFKA_MEMBERSHIP_GROUP_ID=geodb-feeder-membership-$S \
     KAFKA_MEMBERSHIP_KEYED_GROUP_ID=geodb-feeder-membership-keyed-$S KAFKA_PROPOSALS_GROUP_ID=geodb-feeder-proposals-$S \
     KAFKA_VOTES_GROUP_ID=geodb-feeder-votes-$S KAFKA_PROPOSAL_VOTES_GROUP_ID=geodb-feeder-proposal-votes-$S \
     KAFKA_PROPOSAL_ACTIONS_GROUP_ID=geodb-feeder-proposal-actions-$S KAFKA_SUBSPACES_GROUP_ID=geodb-feeder-subspaces-$S \
     KAFKA_SPACE_VOTING_SETTINGS_GROUP_ID=geodb-feeder-space-voting-settings-$S \
     KAFKA_PROPOSAL_VERSIONS_GROUP_ID=geodb-feeder-proposal-versions-$S KAFKA_PROPOSAL_STATUS_GROUP_ID=geodb-feeder-proposal-status-$S \
     KAFKA_RANKS_GROUP_ID=geodb-feeder-ranks-$S KAFKA_SPACE_CREATIONS_GROUP_ID=geodb-feeder-space-creations-$S
   ```

   (`set env` on the Deployment rolls the pod; do it while the feeder is still at 0 replicas, or fold the variables
   into the manifest.) The new groups start at the topic's low watermark and the feeder skips everything at or below
   its saved `offsets.json`. Delete the old groups later (`kafka-consumer-groups --delete
   --group <old>`, only once the old feeder is gone for good) and fold the new ids into the manifest so a later
   restart does not fall back to the defaults.
2. **Reset each existing group to the restored offsets** with `kafka-consumer-groups --bootstrap-server <broker>
   --command-config <client.properties> --group <group> --topic <topic> --reset-offsets --from-file <plan.csv>
   --execute` (the plan is `topic,partition,offset` where offset is `offsets.json` `done` + 1 for each partition),
   or `--to-earliest` (safe: replayed messages are skipped by `offsets.json`). The group must have no active
   members. Do this for every group above, each on its own topic, before starting the feeder.

Check it took effect before trusting the restore: the feeder logs `state loaded` with `group:`, and
`geodb_feeder_consumer_lag` (per partition) must fall toward 0 after start; a lag that is 0 within seconds of a snapshot
that is hours old means the feeder joined a committed group and skipped the gap.

## 10. hermes's cursor key (derived collection 10 only)

hermes mirrors its substreams `meta` cursor into geo-db (flag `GEODB_CURSOR_MIRROR`, off by default). It uses
its own key, `geodb-cursor-key`, not the feeder's: the binding gives it `derived=10` and nothing else
(`read=- write=- publish=- derived=10`), so a leak cannot touch the graph or any other collection. The key is
minted inside the cluster by `geodb/k8s/v2/geodb-cursor-key-job.yaml`; the private half is never printed or
copied out. Needs geo-db `d903c8e017` or later in the geodb image (`derived=`), and a geodb image built from a
gaia ref that includes the supervisor's `GEODB_CURSOR_KEYID` support (an older supervisor ignores it).

```bash
# 1. mint (idempotent: never overwrites an existing Secret)
GEODB_TAG=$(awk '/^ *- name: serve$/{s=1} s && /image: registry.digitalocean.com\/geo\/geodb:/{sub(/.*geodb:/,""); print; exit}' geodb/k8s/v2/geodb.yaml)
sed -e "s|geodb:GEODB_TAG|geodb:$GEODB_TAG|" geodb/k8s/v2/geodb-cursor-key-job.yaml | $K apply -f -
$K -n gaia wait --for=condition=complete job/geodb-cursor-key --timeout=120s
$K -n gaia logs job/geodb-cursor-key          # prints the public key id
# 2. register: restart serve so the supervisor adds the principal (brief reopen; reads shadow meanwhile)
$K -n gaia rollout restart statefulset/geodb && $K -n gaia rollout status statefulset/geodb
# 3. roll hermes so its init container and key mount pick the Secret up
$K -n gaia rollout restart deploy/hermes-pipeline deploy/hermes-ipfs-cache
# 4. only then set GEODB_CURSOR_MIRROR on in the two hermes manifests (a separate change)
```

Rotate: delete Secret `geodb-cursor-key` and Job `geodb-cursor-key`, rerun step 1, then steps 2 and 3.
Revoke: delete the Secret and restart serve; the principal disappears from the binding.

## 11. The notification-indexer's outbox key (work class only)

notification-indexer shadows every new `notification_outbox` row into geo-db's work class (plan 10.16;
flag `GEODB_OUTBOX_MIRROR`, off by default). Postgres stays the source of truth and every reader stays on it;
the shadow is put-if-absent on the outbox idempotency key, so a Kafka replay answers `duplicate` and
writes nothing. It is fire-and-forget: after the Postgres commit the indexer only `try_send`s into a bounded
queue (4096), a background task owns one held `geodb-client work pipe` child, and a failure is logged and
counted, never raised. Metrics: `geodb_outbox_mirror_{entered,duplicates,errors,dropped,skipped}_total`,
`geodb_outbox_mirror_queue`. With `GEODB_OUTBOX_MIRROR_BACKLOG=1` (gaia#1491) also
`geodb_outbox_mirror_backlog` (gauge), `geodb_outbox_mirror_retried_total`, `geodb_outbox_mirror_backlog_dropped_total`
and `geodb_outbox_mirror_backlog_expired_total` (gaia#1507).
A payload over 16 KiB is skipped, not truncated. The webhook ids shadowed are
the ones matched at insert; a webhook deleted inside the 30 s cache window is shadowed but has no Postgres
delivery row.

Backlog (flag `GEODB_OUTBOX_MIRROR_BACKLOG`, off by default): a unit whose enter fails is kept in a bounded
in-memory queue (`GEODB_OUTBOX_MIRROR_BACKLOG_MAX`, default 20000, and at most 48 MiB of payload) and retried oldest first,
instead of dropped.
`GeoDbOutboxMirrorBacklog` fires when `geodb_outbox_mirror_backlog` stays above 0 for 10 m: serve is down or
refusing the key, so fix that and watch the gauge fall to 0. A serve roll (20-40 s) drains by itself. At the bound
the oldest unit is dropped and counted in `geodb_outbox_mirror_backlog_dropped_total`; a head unit geo-db keeps
refusing for a reason about the unit (not a fenced, draining or full store) is dropped after 30 refused attempts or 120 s (`GEODB_OUTBOX_MIRROR_BACKLOG_EXPIRE_ATTEMPTS` /
`_EXPIRE_SECS`) and counted in `geodb_outbox_mirror_backlog_expired_total` (both: `GeoDbOutboxMirrorBacklogDropped`); replay the window with `outbox-replay` below. The backlog is in memory, so a
notification-indexer restart loses whatever it holds; replay covers that too.

Derived mirror backlog: rows the derived mirror (`GEODB_DERIVED_MIRROR`) cannot send because geo-db is down,
fenced or slow are held in memory, one per key and the newest write only, and re-sent until geo-db takes them
(`GEODB_DERIVED_BACKLOG_MAX`, default 100000 rows; 0 turns it off). Metrics:
`geodb_derived_mirror_backlog` (gauge), `geodb_derived_mirror_deferred_total`, `..._replayed_total`, and
`..._dropped_total` for rows lost (bound hit: `geodb_derived.backlog_overflow`; one-shot run gave up:
`geodb_derived.backlog_unsent_at_exit`). A one-shot run waits up to `GEODB_DERIVED_DRAIN_MS` (default 300000)
at exit while it holds rows. The backlog is lost if the process restarts while geo-db is down: run the table's
snapshot or reconcile job then.

It uses its own key, `geodb-outbox-key`: the binding gives it `work=*` and nothing else
(`read=- write=- publish=- work=*`), so a leak can neither touch the graph nor read the outbox back. Needs a
geodb image with the `work=` binding word and `work pipe` (geo-db commit on `final` after `3fd8883208`; the
geodb-setup init container in `notification-indexer.yaml` is pinned to the older `27e919248f` and must be
bumped to it), a supervisor with `GEODB_OUTBOX_KEYID` support, and `work_rows_max` set in `serve.cfg` (the
class is off without it; size it to the outbox retention, then roll serve).

```bash
# 1. mint (idempotent: never overwrites an existing Secret)
GEODB_TAG=$(awk '/^ *- name: serve$/{s=1} s && /image: registry.digitalocean.com\/geo\/geodb:/{sub(/.*geodb:/,""); print; exit}' geodb/k8s/v2/geodb.yaml)
sed -e "s|geodb:GEODB_TAG|geodb:$GEODB_TAG|" geodb/k8s/v2/geodb-outbox-key-job.yaml | $K apply -f -
$K -n gaia wait --for=condition=complete job/geodb-outbox-key --timeout=120s
$K -n gaia logs job/geodb-outbox-key          # prints the public key id
# 2. set work_rows_max in the geodb-serve-config ConfigMap (geodb.yaml), then restart serve so the
#    supervisor adds the principal (brief reopen; reads shadow meanwhile)
$K -n gaia rollout restart statefulset/geodb && $K -n gaia rollout status statefulset/geodb
# 3. roll notification-indexer so its init container and key mount pick the Secret up
$K -n gaia rollout restart deploy/notification-indexer
# 4. only then set GEODB_OUTBOX_MIRROR to "1" in notification-indexer.yaml (a separate change)
```

Rotate: delete Secret `geodb-outbox-key` and Job `geodb-outbox-key`, rerun step 1, then steps 2 and 3.
Revoke: delete the Secret and restart serve; the principal disappears from the binding.

### Replaying outbox units the mirror missed (`outbox-replay`)

The mirror is fire-and-forget, so a serve outage or roll leaves a gap nothing refills, and the delivery-worker
shadow counts each gap as a permanent `miss`. `outbox-replay` (a second binary in the notification-indexer image)
reads the `notification_outbox` rows of a time window from Postgres and enters them into the work class through
the same `geodb_outbox::enter_line` the mirror uses: same ledger key (the row's `idempotency_key`), same event-type
byte, same `hex:` payload. An enter is put-if-absent on that key, so a unit geo-db already holds answers
`duplicate` and is not written again; running a window twice enters nothing the second time. Webhooks come from
the row's `notification_deliveries` rows, so a webhook that matched at insert but had no delivery row is not
listed (the live mirror lists it).

It is a dry run unless `--apply` is given. A dry run reads Postgres only (opened read-only) and prints `scanned`,
`unencodable` (rows the mirror would also skip: unknown event type, payload over 16 KiB) and `would-enter`. When the
`geodb-client` in the image and the geo-db node both support the read-only batched `has` verb (wire revision 17), it
also asks geo-db which units it holds and prints `present` and `missing` (`would-enter` is then `missing`); `has`
does not lease or write. Otherwise it prints `present unknown (<reason>; --apply reports it)`, and `present` comes
from `--apply`, as the count of `duplicate` answers. `--to` is exclusive.
`--batch` (default 500, max 5000) bounds rows per query, `--rate` (default 50, max 1000) bounds enters a second,
`--max-units` bounds the scan. A geo-db error stops the run and prints how far it got; rerun the same command.

It runs inside a notification-indexer pod, which already has `DATABASE_URL`, `geodb-client`, the work key and
`GEODB_OUTBOX_MIRROR=1`. The pod needs an image built from a ref that includes the tool.

```bash
# the 11-11 rev5 outage (serve down 18:10Z to 21:59Z); dry run first, then --apply
K="kubectl --context do-nyc2-geo-testnet-k8s -n gaia"
$K exec deploy/notification-indexer -- outbox-replay \
  --from 2026-11-11T18:10:00Z --to 2026-11-11T22:00:00Z
$K exec deploy/notification-indexer -- outbox-replay \
  --from 2026-11-11T18:10:00Z --to 2026-11-11T22:00:00Z --apply --rate 50
```

Expect `entered` close to the `GeoDbOutboxMirrorDropped`/`Errors` count for the window and `present` to be the
rest. Replayed units land after the delivery's own `miss` grace has passed for rows already delivered, so the
shadow's earlier `miss` counts stay counted; new rows are unaffected.

### Delivery-side shadow reader (delivery-worker)

delivery-worker can read the mirrored units back and compare them with what Postgres delivered (plan
10.16 section 10; flag `GEODB_OUTBOX_SHADOW_READ`, off by default). It uses the same key and the same
`work=*` principal as the indexer, so there is no new secret, and `delivery-worker.yaml` carries the same
geodb-setup init container, volumes and env. It is measurement only: it never delivers and never writes
Postgres. When a delivery reaches a terminal state in Postgres (`delivered`, or `failed` for good) the loop
`try_send`s its key and payload to a background task. That task claims units over a held
`geodb-client work pipe` (`claim`, then `complete`), pairs each with the row for the same ledger key and
webhook id, and counts `delivery_worker_shadow_total{result}`:

- `match`: payloads agree (compared as JSON, since `jsonb` reorders keys).
- `mismatch`: both exist, payloads differ.
- `miss`: Postgres delivered a row geo-db never had, 10 minutes after the delivery
  (`GEODB_SHADOW_MISS_GRACE_SECS`). Rows delivered before the mirror was switched on land here, so read the
  series from the mirror's start; afterwards a `miss` is a dropped or skipped mirror unit.
- `extra`: geo-db holds a unit Postgres never delivered, 3 days after the claim
  (`GEODB_SHADOW_EXTRA_GRACE_SECS`; it must outlast the 2 day retry backoff cap).

Also `delivery_worker_shadow_errors_total{op=claim|complete}`, `delivery_worker_shadow_dropped_total{reason}`
and the gauges `delivery_worker_shadow_pending_{units,rows}`. Memory is bounded (20 000 of each). Needs a
geodb image whose `geodb-client work pipe` knows `claim` and `complete` (geo-db `final` from "client: work
pipe takes claim, complete, retry and fail"); bump the pinned tag in `delivery-worker.yaml` to it first.
Turn it on after the indexer's mirror has been running, as a separate change.

### Claiming deliveries from the work class (delivery-worker, `DELIVERY_WORKER_CLAIM_SOURCE=geodb`)

Off by default. When it is `geodb` the worker claims, delivers and settles units over the held `work pipe`
and never claims from Postgres (plan 10.16, GAP-15; plan 22 section 30 for the two homes below).

- **Webhook url and secret** come from the mounted `app-webhooks` Secret (`APP_WEBHOOKS_FILE`, live since
  2026-11-06) and nowhere else: a unit carries only the webhook id. The worker refuses to start in this mode
  if `APP_WEBHOOKS_FILE` is unset, so there is no `app_webhooks` read to forget. After any webhook change
  re-run `notification-service/scripts/export-app-webhooks.sh`. A webhook missing from the file fails its unit.
- **`last_error`** is not stored (W6). Each non-2xx answer or network error is one `warn` line from the worker
  (`Webhook answered non-success` with `status`, or `Webhook request failed` with `error`, both with `webhook_id`
  and `attempts`). Nothing reads the old column.
- **Do the history check first, before the flag is ever set.** Units are claimed whatever their history, so a
  geo-db pending count above Postgres's undelivered count means the flip redelivers notifications Postgres
  already delivered (the `outbox-replay` above enters rows regardless of delivery state). Both reads are
  read-only and start no pod or Job.

```bash
K="kubectl --context do-nyc2-geo-testnet-k8s -n gaia"
# geo-db side: counts of the work class, over the delivery-worker's own key and binding (exec into the
# running pod; it has the geodb-client and the work=* principal). pending + in_progress is the undelivered side.
$K exec deploy/delivery-worker -- /geodb/geodb-client --key /etc/geodb/key/outbox.key \
  --binding /geodb/binding.txt work counts
# the same numbers without a key, from serve's metrics: geodb_work_pending, geodb_work_open_rows,
# geodb_work_failed (apiserver proxy to the geodb-0 metrics port, as for the other geodb_* gauges)

# Postgres side: read-only, from a psql session or the DO console with a read-only user (never a new pod):
#   SELECT status, count(*) FROM notification_deliveries GROUP BY status ORDER BY status;
# undelivered = pending + in_progress
```

  Go only when geo-db `pending + in_progress` equals Postgres `pending + in_progress` (a difference of the few
  units in flight is fine; a difference of hundreds is not) and `delivery_worker_shadow_total{result="miss"}`
  has been flat since the last `outbox-replay`. If geo-db is higher, do not flip: find which side holds the
  extra rows (`extra` in the shadow counter) and retire them with `work expire` or a replay of only the
  undelivered window. Roll back by unsetting the flag; units claimed meanwhile are acknowledged in geo-db only.

## 12. The score writers' key (derived collections 0, 1, 11): enabling GEODB_DERIVED_MIRROR

The derived-score mirror (§2f) is wired but off: vote-indexer and ranking-indexer carry the `geodb-setup` init
container, the `geodb-key` mount and `GEODB_DERIVED_MIRROR="0"`. Both services share one key, `geodb-scores-key`;
the binding gives it `derived=0,1,2,3,4,5,11,12,13` and nothing else (`read=- write=- publish=- derived=0,1,2,3,4,5,11,12,13`; 2/3/4 are the scoring-service cronjob, §2f-scores; 5 is the account-weights CronJob, §2f-weights; 12 is the account-exclusions-sync CronJob, §2f-exclusions). The key is minted
inside the cluster by `geodb/k8s/v2/geodb-scores-key-job.yaml`, the same create-only pattern as §10; the private half
never leaves the cluster. Needs geo-db `6b34f9feda` or later (init container image, and `derived=` with a list), and a
geodb image (the serve StatefulSet) built from a gaia ref that includes the supervisor's `GEODB_SCORES_KEYID`
support, since the supervisor ships in that image. Check that serve's `derived_rows_max` is above 0 and sized for
these tables (144 B a row resident) before turning the flag on.

```bash
# 1. mint (idempotent: never overwrites an existing Secret)
GEODB_TAG=$(awk '/^ *- name: serve$/{s=1} s && /image: registry.digitalocean.com\/geo\/geodb:/{sub(/.*geodb:/,""); print; exit}' geodb/k8s/v2/geodb.yaml)
sed -e "s|geodb:GEODB_TAG|geodb:$GEODB_TAG|" geodb/k8s/v2/geodb-scores-key-job.yaml | $K apply -f -
$K -n gaia wait --for=condition=complete job/geodb-scores-key --timeout=120s
$K -n gaia logs job/geodb-scores-key          # prints the public key id only
# 2. register: restart serve so the supervisor adds the principal (brief reopen; reads shadow meanwhile)
$K -n gaia rollout restart statefulset/geodb && $K -n gaia rollout status statefulset/geodb
# 3. roll the writers so the key mount is populated (the init container runs at pod start)
$K -n gaia rollout restart deploy/vote-indexer deploy/ranking-indexer
```

4. Backfill first, with `mirror_ranking_snapshot`. The live mirror copies only rows whose score changes after the flag
   is on (§2f; it diffs a before-read against an after-read), so running `refresh_ranking_scores_for` over the
   entity set copies nothing for rows that did not move, and the rows that predate the flag never reach geo-db. The
   `mirror_ranking_snapshot` binary (vote-indexer image, `scoring-service/vote-indexer/src/bin/mirror_ranking_snapshot.rs`)
   instead reads `entity_type_ranking` (collection 0, about 1.84M rows) and `entity_topic_ranking` (collection 1, about
   0.93M rows) whole, in keyset pages of 256 rows, and sends each page through the mirror's own put path as one
   batch request (`GEODB_DERIVED_BATCH=1`, one fsync a request; needs the geodb-client at or above `6b34f9feda`).
   Run it once as a Job from `scoring-service/deployment/v2/ranking-snapshot-job.yaml` (same key mount, `geodb-setup`
   init container and `DATABASE_URL` as the vote-indexer pod; replace `IMAGE_TAG` with the vote-indexer image tag
   that contains the binary; the file is not in any deploy manifest list, so it is only ever applied by hand).
   Needs `derived_rows_max` at or above the two tables' total with headroom: it is 12,582,912 (gaia#1267), against
   about 2.77M rows. It is idempotent, because a derived row is a last-write-wins keyed cell, so a failed or
   repeated run is safe and a run that overlaps live writes converges on Postgres' current value. It logs counts
   only (progress every 100 pages, then rows sent per collection), retries a short page up to three times, and exits
   non-zero if a page still cannot be acknowledged; delete the Job and run it again. Run it before or right after
   step 5. Then diff with the type ranking gate (§2f).
   **Per-table list.** `GEODB_DERIVED_MIRROR` is one switch per service. The type and topic rankings (collections 0 and 1,
   ~1.73M rows) are written by the vote-indexer; the `ranking_scores` rows (collection 11, tens of millions) by the
   ranking-indexer, and mirroring them would pass `derived_rows_max`. `GEODB_DERIVED_MIRROR_TABLES` (comma separated
   table labels, the `table` label of the `geodb_derived_mirror_*` metrics) narrows a service to those tables. For
   the type and topic rankings only: `GEODB_DERIVED_MIRROR_TABLES=entity_type_ranking,entity_topic_ranking` on the
   vote-indexer (and the backfill Job, which then skips a table it leaves out), and on the ranking-indexer either leave
   `GEODB_DERIVED_MIRROR` at `"0"` or list a table it does not write so `ranking_scores` stays out. Unset, empty or only
   commas keeps every table (today's behaviour); a list naming no table the service writes mirrors nothing; the list never
   switches the mirror on. Rows a filtered table would have sent only raise `geodb_derived_mirror_filtered_total{table}`.
   Note the vote-indexer also mirrors `votes_count` and others: a list there drops them, so name every table you want.
5. Set `GEODB_DERIVED_MIRROR` to `"1"` in `scoring-service/deployment/v2/vote-indexer.yaml` and
   `ranking-indexer/k8s/v2/ranking-indexer.yaml` in a separate PR, so the flag change can be reverted alone.
6. Verify after the rollout: `geodb_derived_mirror_puts_total{table}` rises for `entity_type_ranking`,
   `entity_topic_ranking` and `ranking_scores`, while `geodb_derived_mirror_errors_total` and
   `geodb_derived_mirror_dropped_total` stay at 0. Postgres is unaffected either way (errors are counted, never
   returned). A non-zero error count means stop and look: usually the key is not in the binding (step 2 not done) or
   `derived_rows_max` is 0.

Rollback: set the flag back to `"0"` (or delete the Secret and restart serve and the writers). The rows stay in the
store, unread. Rotate: delete Secret and Job `geodb-scores-key`, rerun step 1, then steps 2 and 3. The init
container's image tag moves with the geodb pin; keep it at or above `6b34f9feda`.

### Proposal queries shadow (GEODB_GOVERNANCE_QUERIES_SHADOW)

Default off (`0` in `api/k8s/v2/api.yaml`). A sibling of the status shadow (`GEODB_GOVERNANCE_SHADOW`): after the api serves a
proposal detail, a proposal list or an active-proposal check from Postgres, it reads the keyed governance records from geo-db
in the background and counts whether they agree. It never changes, delays or fails a response and logs counts only.
Metrics (`gaia_api_governance_queries_shadow_*`, empty until the flag is on): `_total{query,result}`,
`_unsupported_total{query,reason}`, `_uncompared_total{query,input}`.

Covered, from geo-db records: the actions of a proposal's current version (type, target, content uri and id, in order) on
detail and list; the vote count of the current version on detail; the actionTypes / excludeActionTypes filter on list;
and `hasActiveMemberProposal` / `hasActiveEditorProposal`, one-sidedly (a Postgres `true` with no not-executed AddMember /
AddEditor proposal aimed at the target in geo-db is a mismatch; the reverse is counted unsupported, since a rejected, expired
or other-space proposal also has such an action).

Not covered, each named in `_uncompared_total`: which proposals a Space has and their order and cursor (no Space index in
the records), the list's status filter (the status shadow covers status) and vote counts (records are keyed by voter),
UpdateVotingSettings fields of an action, and the active checks' Space scope and vote tallies.

### Rewinding a consumer group after a writer off-switch (`geodb/kafka-rewind.sh`)

With `KG_INDEXER_PG_WRITES`, `VOTE_INDEXER_PG_WRITES` or `TOPOLOGY_INDEXER_PG_WRITES` set to `0` the consumer still commits its
offsets (`kg-indexer/src/storage.rs:24`, `main.rs:1738`), so flipping the flag back does not restore the window Postgres missed.
The fix is to rewind the consumer group to the flip time and let the consumer replay it. The writes are idempotent per block.
Kafka keeps the topics for 7 days; a timestamp older than retention is clamped to the earliest retained offset and the script says so.

The three groups, read from the v2 manifests (`KAFKA_GROUP_ID`) and confirmed live on 11-12:

| Group | Deployment | Manifest | Topics (prefix `testnet.`) |
| -- | -- | -- | -- |
| `kg-indexer-v8-testnet` | `kg-indexer` | `kg-indexer/k8s/v2/kg-indexer.yaml:97` | `hermes.blocks`, `knowledge.edits`, `space.creations`, `space.membership`, `space.trust.extensions`, `space.topics`, `space.governance` (`kg-indexer/src/consumer.rs`) |
| `vote-indexer-testnet` | `vote-indexer` | `scoring-service/deployment/v2/vote-indexer.yaml:155` | `curation.votes` |
| `topology-indexer-testnet` | `topology-indexer` | `scoring-service/deployment/v2/topology-indexer.yaml:147` | `topology.canonical` |

Order, always this one:

```bash
K="kubectl --context do-nyc2-geo-testnet-k8s -n gaia"
FLIP=2026-11-12T06:30:00Z        # the time the flag went to 0, UTC; use a minute earlier, replays are idempotent

# 0. First put the flag back to 1 (a manifest revert PR, then deploy). Rewinding with the writes still off replays into nothing.
# 1. Scale the consumer to 0 and wait for its pods to go (Kafka refuses a reset while the group has members).
$K scale deployment/kg-indexer --replicas=0
$K wait --for=delete pod -l app=kg-indexer --timeout=120s

# 2. Dry run (the default): per-partition target offsets and the exact reset command. Changes nothing.
geodb/kafka-rewind.sh --group kg-indexer-v8-testnet --to "$FLIP"
#    Read the table. at-end = nothing to replay on that partition; clamped-to-earliest = the window is partly past retention.
#    Then execute. The script refuses unless the Deployment is at 0 replicas with no pods left.
geodb/kafka-rewind.sh --group kg-indexer-v8-testnet --to "$FLIP" --yes

# 3. Scale up.
$K scale deployment/kg-indexer --replicas=1

# 4. Check lag returns to 0 (the Kafka lag alerts must be quiet).
$K rollout status deployment/kg-indexer
```

Check lag 0 with `sum(kafka_consumergroup_lag{consumergroup="<group>"})` (the metric `monitoring/k8s/kafka-consumer-lag-alerts.yaml` uses; query Prometheus through the apiserver proxy), and
watch the consumer's log for the replayed blocks. kg-indexer replays the whole window of `knowledge.edits`, so allow time: the 06-11
full replay of about 430k messages took 15 to 20 minutes. Do not call the rollback finished until lag is 0 and stays 0.

Notes:

- The dry run and the reset each start a throwaway pod (`app=kafka-rewind`, image `apache/kafka:latest`, the one the replay recipe uses) that reads the broker address and credentials from the consumer's own Secret by reference; the script never reads a Secret value, and deletes only its own pod.
- The reset is built from the printed plan with `--reset-offsets --from-file` (`topic,partition,offset`), so every partition gets its own target. `--to-datetime` is not used because it would hide the per-partition arithmetic.
- Rewinding moves a group backwards only on purpose. If a target is ahead of the committed offset the group would skip messages; compare against `kafka-consumer-groups.sh --describe` first if the flag was off for a short time.
- vote-indexer also has two sweep CronJobs (`vote-indexer-comment-sweep`, `vote-indexer-new-entity-sweep`); they read Postgres and are not Kafka consumers, so they catch up on their next run.
- Offline check of the arithmetic: `geodb/test-kafka-rewind.sh` (fixture under `geodb/testdata/kafka-rewind/`), run by the `geodb-kafka-rewind-test` workflow.

## search-indexer: serving entities_for_spaces from geo-db

`SEARCH_INDEXER_GEODB_SERVE=entities_for_spaces` must stay off (leave it out of the list; `applied_block` alone is safe)
unless one of these holds for every Space the indexer serves.

1. Every entity id in those Spaces is a UUID v4. geo-db holds an entity under `conformingId` (`geodb-feeder/src/ids.ts`):
   a v4 id as itself, any other id as a sha256 remap that nothing can invert. The served read returns geo-db's ids
   (`search-indexer/src/geodb_shadow/serve.rs`, `Uuid::parse_str(entity)`), so a non-v4 entity would be indexed
   under a different id than Postgres gives it, and its search document would be orphaned and duplicated.
   Non-v4 ids exist: system ids from `uuidV5` (`geodb-feeder/src/proposals.ts`), the language ids (`languages.ts`,
   a sha256 slice) and any entity a client minted without v4 bits.
2. Or geo-db holds the original and the read reverses it. The original is stored only as the map statement
   `(keyed, sys.legacy.Id, Bytes(original))` that `GEODB_LEGACY_ID_MAP` makes the feeder write
   (`geodb-feeder/src/legacyMap.ts`, written only for entities the feeder creates after the flag is on). As of 2026-11-12 the
   live feeder does not set `GEODB_LEGACY_ID_MAP`, so no map statement exists, and the backfill in
   `docs/plans/2026-11-07-feat-geodb-legacy-id-map-backfill-plan.md` is a plan only. Even with the statements, the
   read the clients expose is gaia id to keyed id (`by_legacy`); the keyed id to original direction prints a Bytes value as
   `<bytes>` (`api/src/geodb/client.ts`, `readLegacyIds`), so the search-indexer cannot reverse until geo-db's client prints
   or returns the original bytes.

The shadow is not a gate: `search_indexer_geodb_shadow_total{lookup="entities_for_spaces"}` conforms Postgres ids forward and
compares in geo-db's id space, so it shows zero mismatches with non-v4 ids present. The only evidence for condition 1 is a
scan of the served Spaces' entity ids for non-v4 bits (Postgres read, run by someone with that access).

## 13. Cutover day (DRAFT)

**DRAFT. Not approved, not rehearsed, and no date is set.** Patrick sets the date for D1 (the read cutover) and D2
(the table drops); nothing here decides it. The steps are pulled together from geo-db plan 22
(`docs/plans/10-wire-and-federation/22-zero-postgres-critical-path.md` on geo-db `final`), sections 9.6, 15, 16, 18, 20 and
23, and the sections above. Where this text and plan 22 disagree, plan 22's newest section wins; fix this one.

How every flag below was sourced. A flag name or value comes from one of three places, and the cell says which:
**main** = the manifest or code on gaia `origin/main` 71b1e678 for the original draft and 7b2500a9 for the 2026-11-13 refresh (file and line given; a line cite not on a serve switch is from 71b1e678 and may have moved); **live** = read-only `kubectl get
-o json` of Deployments, StatefulSets and CronJobs in `gaia` on `do-nyc2-geo-testnet-k8s`, env names and values only, no
Secret read, taken 11-11 about 21:10 local, and re-read for the serve switches, the `*_PG_WRITES` values and `GEODB_APPLIED_BLOCK` on 2026-11-13 about 06:50Z; **pending #N** = only in an open PR, not merged, so not on main and not
live. Do not trust a value here on the day; re-read it (§13.1 step 0).

**Refreshed 2026-11-13 (docs only).** The draft was written when D1 was "code that does not exist". Since then the default-off serve switches in the §13.2 serve table have merged (#1526, #1528, #1530, #1532, #1533, #1534, #1535), #1536 made every writer switch explicit, #1527 added `geodb/kafka-rewind.sh`, and geo-db `c0f07d18f3` added the derived scan resume. **None of those switches is on, and this section does not turn one on.** Patrick's standing rule is no read cutover: `GEODB_*_SERVE`, `GEODB_SCORES_SERVE`, `DELIVERY_WORKER_CLAIM_SOURCE=geodb`, `SEARCH_INDEXER_GEODB_SERVE`, `GRAPHQL_GATEWAY_FIELDS` entries set to `on`, `PROPOSAL_EXECUTED_AT_FROM_GEODB` and any serve-mode all stay off, and **each read flip waits on an explicit go from Patrick**, one switch at a time. Live counters quoted below were read-only, through the apiserver proxy to Prometheus, and are 24 h increases at the refresh time; a counter that could not be read says "not read".

Three facts shape everything else.

1. **Seven families of read switch exist, all default off.** Plan 22 speaks of "D1, every source flag". On main the switches that
   move a read source are R1 to R5 (§13.2) and the serve table S1 to S6 after it: governance and versions (#1534), ranked reads
   (#1530, #1532), the scoring writer's stored-score diff (#1526, #1528), delivery-worker's claim (#1533) and search-indexer (#1535).
   A switch existing is not a gate met: every one of them waits on its shadow and on Patrick's go. Reads with no switch yet (the
   list after the serve table) still have no serve path, and reads have no geo-db home at all for the KG tables the notification
   and ranking bins read (plan 22 section 25.3).
2. **A writer off-switch is not reversible by flipping it back.** With `KG_INDEXER_PG_WRITES` off the consumer "advances
   past each message" (`kg-indexer/src/storage.rs:24`, `main.rs:1738`): Postgres misses that window for good unless the
   consumer group is rewound. The 10-minute rollback in §13.4 therefore has a catch-up step per Kafka consumer.
3. **Every `*_PG_WRITES` is now explicit `"1"`.** Since #1536 the manifests set each one, and a live read on 2026-11-13 shows `1` on
   all eleven Deployments that carry one (atlas, delivery-worker, hermes-ipfs-cache, hermes-pipeline, kg-indexer,
   notification-indexer, ranking-indexer, topology-indexer, vote-indexer) and on the CronJobs (15 ranking-indexer, the two vote-indexer
   sweeps, scoring-service). Before #1536 eight of them were unset and read as on. Only an explicit `0`, `false`, `off` or `no` turns
   one off (for example `kg-indexer/src/storage.rs:30`), so a flip is now a one-value manifest diff. It is still a manifest PR first,
   because deploy-v2 reverts a hand-set value (see the memory note on diffing a manifest against live).

### 13.1 Pre-checks (all green, or do not start)

Run from a fresh shell: `K="kubectl --context do-nyc2-geo-testnet-k8s -n gaia"`. Retry a flaky `Unauthorized` two or three
times before treating it as real. Metrics through the apiserver proxy to Prometheus, as in the memory notes.

| # | Check | Gate | Source of the gate |
| -- | -- | -- | -- |
| 0 | Re-read every flag in §13.2 and §13.3 live (`$K get deploy,sts,cronjob -o json`, env names and values only) and diff against main. | No surprise. A hand-set live value that main lacks is reconciled in a PR first. | `diff-manifest-against-live` rule; ENTITIES_INDEX_VERSION 5 vs 6 crash-looped search-indexer on 2026-09-30 |
| 1 | Snapshot pair age. `$K get volumesnapshot -l app=geodb-snapshot --sort-by=.metadata.creationTimestamp`, and `kube_cronjob_status_last_successful_time` for `geodb-snapshot-4h`. Then take a manual pair (§9b) immediately before step 1 of §13.2. | Newest scheduled pair under 4 h old (the 4-hourly CronJob is `47 */4 * * *`, `geodb/k8s/v2/geodb-snapshot.yaml:345`); the manual pair under 15 min old. `GeoDbSnapshotNewestOld` (5 h) and `GeoDbSnapshotTooOld` not firing. | §9a; `monitoring/k8s/v2/geodb-snapshot-alerts.yaml`; the 4 h figure is the lead's gate, the alerts are looser |
| 2 | Feeder lag. `geodb_feeder_consumer_lag` and each per-consumer `geodb_feeder_*_consumer_lag`. | Every one 0, and `GeoDbFeederDown`, `GeoDbFeederStalled`, `GeoDbFeederLagHigh`, `GeoDbFeederDeadLetters` quiet for 1 h. | `monitoring/k8s/v2/geodb-feeder-alerts.yaml` |
| 3 | Outbox mirror clean. `geodb_outbox_mirror_errors_total` and `geodb_outbox_mirror_dropped_total` on `notification-indexer` (port 9464). | No increase over the last 24 h; `GeoDbOutboxMirrorErrors` and `GeoDbOutboxMirrorDropped` quiet. The 11-11 rev5 outage (serve down 18:15 to 21:45Z) dropped 6,943 units: confirm the replay (§11, `outbox-replay`) ran and its dry run finds nothing to add. Until #1491 merges (pending #1491, flag `GEODB_OUTBOX_MIRROR_BACKLOG`, off by default; #1507 stacks on it) any serve roll loses units, so do not roll serve inside the window. | serve alerts file; plan 22 section 23.3 |
| 4 | Shadow rates against the gates. `gaia_api_*_shadow_total{result}` for every shadow in §13.2, 24 h, plus the lead's shadow-gates report. | Every gate met. Plan 22 section 23.1 had two over their gates at 11-12 early: `type_counts` mismatch 7.55% (gate 0.5%) and `entities_best_order` `local_score` 29.8% (gate 1%). Others (`GEODB_PRIVATE_READERS_SHADOW`: weight-only mismatch, 7 per hour against 192 matches) need a judgement, not a number. No read below goes live while a gate for its own shadow is red. The per-switch gates and the 24 h reads of 2026-11-13 are in the §13.2 serve table (type counts mismatch 7.2%, best order 17.1% of compared, both still red). | plan 22 sections 20.2, 23.1 |
| 5 | Shadows that must have evidence and do not yet. Four api shadows are dormant live: `GEODB_PROPOSAL_DIFF_SHADOW=0` (live), `GEODB_ENTITY_AT_VERSION_SHADOW`, `GEODB_ENTITY_DIFF_SHADOW`, `GEODB_RELATION_LOOKUP_SHADOW` (unset live; code on main, `api/main.ts`, `api/src/geodb/`). All four are pending #1520, as are the entity type-exclusion and feed-blocklist shadows (`GEODB_ENTITY_TYPE_EXCLUSIONS_SHADOW=0`, `GEODB_ENTITY_FEED_BLOCKLIST_SHADOW=0`, `api/k8s/v2/api.yaml:490-492`; this draft did not check whether #1520 covers those two). Three worker shadows are `0` live: `GEODB_META_BLOCK_SHADOW` (hermes-pipeline, ranking-indexer Deployment, rolling-sweep, backfill), `NOTIFICATION_INDEXER_GEODB_POLL_CURSOR_SHADOW`, and `USER_INTEREST_RUST_SHADOW` on the topic-interest-sweep CronJob; all pending #1522. | A cutover on a path with no shadow evidence is not allowed. Merge and roll #1520 and #1522, then run them for 24 h before the day. | plan 22 section 23.4; PR bodies |
| 6 | Held items resolved: D5 (`entity_ranking_scores`, 48.9M rows, mostly not mirrored), the collection 1 repair (J), the collection 28 reconcile run (J, #1502), the collection 11 fill (J), the bucket decision B, the job-lease Role. | Each is done or explicitly carried to §13.5. | plan 22 sections 20.4, 23.4, 23.5 |
| 7 | Postgres is not the only copy of anything unmirrored: `ipfs_cache`, `atlas_checkpoints` and the edit blobs have no home until B. | Confirmed stays-on-Postgres list (§13.5) matches the live `DATABASE_URL` holders: 32 workloads at 11-12 early. | plan 22 sections 23.2, 17 |
| 8 | Open writers that do not yet reach geo-db: edit block meta (`GEODB_EDIT_META`, pending #1513, not on main), relation facets (pending #1493), fast-path `executed_at` and execution facts (pending #1514, #1515), replay-edit (pending #1519). | Either merged and enabled with their replay, or the matching Postgres writer stays on (§13.5). Switching kg-indexer's writes off before them loses those rows. | plan 22 sections 23.3 and 21 |
| 9 | Apply people. The feeder still holds `DATABASE_URL` (pending #1492 removes it). | Not a blocker for the flip; it is the reason the feeder stays in §13.5. | plan 22 section 23.5 |

### 13.2 Read flips, in dependency order

Rule for every step: flip one flag, wait 10 minutes, run the post-check in §13.4, and only then take the next step. Take the
same snapshot discipline as §9b before step 1. Dependency order means a read never moves before the data it needs is
mirrored and verified (§13.1) and before the reader it feeds is on geo-db.

| Step | Flag, workload, value | Live now | Source | Needs first |
| -- | -- | -- | -- | -- |
| R1 | `WARMER_BLOCK_SOURCE=geodb` on Deployment `hermes-pipeline` (default `postgres`; only the exact value `geodb` selects geo-db, `hermes-pipeline/src/cache/postgres.rs:52`) | `postgres` | main `hermes/k8s/v2/hermes-pipeline.yaml:183`; live | `GEODB_META_BLOCK_SHADOW=1` on hermes-pipeline with a clean result (pending #1522; live `0`) and its geo-db key paths. The code refuses `geodb` without it (`postgres.rs:95`). Do R1 before `IPFS_CACHE_PG_WRITES` ever goes to 0 (manifest comment, line 182). |
| R2 | `FEED_SIGNAL_CONFIG_SOURCE=configmap` on CronJob `ranking-indexer-feed-signals-sync` | `postgres` | main `ranking-indexer/k8s/v2/feed-signals-sync-cronjob.yaml:173`; live | The ConfigMap `ranking-config` applied (main `ranking-indexer/k8s/v2/ranking-config-configmap.yaml`, "on main, not applied" at 11-12 early). An absent ConfigMap blocks nothing but the twin then reads nothing. |
| R3 | `STANCE_MAP_CONFIG_SOURCE=configmap` on CronJob `ranking-indexer-stance-map-shadow` | `postgres` | main `ranking-indexer/k8s/v2/stance-map-shadow-cronjob.yaml:85`; live | Same ConfigMap. |
| R4 | ConfigMap `geodb-read-source` (`read-source.json`): set `.fields.<field>` from `"shadow"` to `"on"` (one field at a time, e.g. `entity`) and stamp `.lastFlipAt` (watched by Deployment `api` at `/etc/geodb/read-source/read-source.json`) | all 13 gateway fields `"shadow"` (`entity`, `entities`, `relation`, `relations`, `relationsConnection`, `search`, `searchConnection`, `entitiesConnection`, `entitiesOrderedByProperty`, `entitiesOrderedByPropertyConnection`, `spaces`, `space`, `metas`) | create-once `api/k8s/v2/geodb-read-source-configmap.yaml` (deliberately not in `api/k8s/v2/api.yaml` so `deploy-v2` does not overwrite flips or latches); `GRAPHQL_GATEWAY_FIELDS` in `api/k8s/v2/api.yaml` is the startup fallback only. Modes `off|shadow|on` in `api/src/gateway/readSourceSwitch.ts`. | ConfigMap `geodb-read-source` created once (`kubectl apply -f api/k8s/v2/geodb-read-source-configmap.yaml`). `GRAPHQL_GATEWAY=on` is already set and all 13 gateway fields are wired for runtime switching in `api/main.ts`; served reads still ask Postgres for the reverse id map (`gaiaIdsOf`, `api/src/geodb/idMap.ts`, migration 0116), so a Postgres read remains (§13.5). Timeout `GRAPHQL_GATEWAY_SERVE_TIMEOUT_MS` default 250; fallbacks count in `gaia_api_gateway_serve_fallback_total{field,reason}` and auto-revert latches on >10% failure-class fallbacks or served p99 > 250 ms over 15 m (min 100 ops/pod). |
| R5 | ConfigMap `geodb-read-source` (`read-source.json`): set `.fields.entityCards` from `"shadow"` to `"on"` and stamp `.lastFlipAt` (watched by Deployment `api`; `GEODB_ENTITY_CARDS` in `api/k8s/v2/api.yaml` is the startup fallback only) | `"shadow"` | create-once `api/k8s/v2/geodb-read-source-configmap.yaml`; `api/src/gateway/readSourceSwitch.ts` (`ENTITY_CARDS_FIELD = "entityCards"`) | R4 evidence. The route falls back to Postgres per request on a timeout or error and shares the same `readSourceSwitch` auto-revert latch (`field="entityCards"`), so Postgres must still be up; watch `ApiGeoDbCardFallbackRateHigh` (more than 5% for 10 m) and `GatewayReadSourceAutoReverted`. |

**Runtime flip, auto-revert latch, and 24 h freeze flow for R4 and R5 (`geodb-read-source` ConfigMap).**
Do not use `kubectl set env` for R4 or R5. Both are controlled at runtime by the create-once ConfigMap `geodb-read-source`
(`api/k8s/v2/geodb-read-source-configmap.yaml`, key `read-source.json`, mounted at `/etc/geodb/read-source/read-source.json`
and polled every 2 s by `api/src/gateway/readSourceSwitch.ts` without a pod restart or deploy). It is deliberately omitted
from `api/k8s/v2/api.yaml` so routine `deploy-v2` runs of `api` never overwrite live flips or auto-revert latches. Flip R4
(one gateway field at a time) before R5 (`entityCards`), never multiple fields in one edit:

```bash
# Create once if not yet in the cluster (ships every field as "shadow"):
kubectl apply -f api/k8s/v2/geodb-read-source-configmap.yaml

# Manual flip (R4: FIELD=entity, or another approved gateway field; R5: FIELD=entityCards):
FIELD=entity MODE=on; NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ); \
  kubectl -n gaia get cm geodb-read-source -o jsonpath='{.data.read-source\.json}' \
  | jq --arg f "$FIELD" --arg m "$MODE" --arg t "$NOW" '.fields[$f]=$m | .lastFlipAt=$t' \
  | jq -Rs '{data:{"read-source.json":.}}' \
  | kubectl -n gaia patch cm geodb-read-source --type=merge --patch-file /dev/stdin
```

- **Auto-revert `reverted` latch.** While a field is `"on"`, each `api` pod tracks served outcomes in a 15 m sliding window
  (`GEODB_READ_SOURCE_WINDOW_MS=900000`, `GEODB_READ_SOURCE_MIN_SAMPLES=100` per pod). If failure-class fallbacks
  (`timeout`, `overloaded`, `client_failed`, `bad_request`, `error`, `id_map`) exceed 10% (`GEODB_READ_SOURCE_MAX_ERROR_RATE=0.1`)
  or served p99 exceeds 250 ms (`GEODB_READ_SOURCE_MAX_LATENCY_MS=250`), the pod latches immediately to Postgres (effective mode
  `"off"`), logs once, bumps `gaia_api_gateway_read_source_auto_revert_total{field,reason}`, sets
  `gaia_api_gateway_read_source_reverted{field}` to `1` (`GatewayReadSourceAutoReverted`), and patches
  `"reverted": {"<field>": "<iso-ts> <reason>"}` into `read-source.json` so every replica and any restarted pod honours the
  latch. A person resets the latch only after diagnosing the cause, by deleting the field's key under `"reverted"` (stamping
  `lastFlipAt` in the same patch):

```bash
FIELD=entity; NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ); \
  kubectl -n gaia get cm geodb-read-source -o jsonpath='{.data.read-source\.json}' \
  | jq --arg f "$FIELD" --arg t "$NOW" 'del(.reverted[$f]) | .lastFlipAt=$t' \
  | jq -Rs '{data:{"read-source.json":.}}' \
  | kubectl -n gaia patch cm geodb-read-source --type=merge --patch-file /dev/stdin
```

- **24 h geodb roll freeze (`lastFlipAt`).** Every manual flip or revert MUST stamp `"lastFlipAt"` (ISO-8601 UTC) in
  `read-source.json` in the same edit (as the one-liner above does). `.github/workflows/deploy-v2.yml` runs
  `scripts/check-geodb-freeze.py` against the newest timestamp across `read-source.json.lastFlipAt`,
  `read-source.json.reverted[<field>]`, and `metadata.annotations["geodb.gaia/last-flip-at"]`. For 24 h after that timestamp,
  `deploy-v2` refuses `geodb-serve` and `geodb-feeder` deploys, and refuses any other service deploy that changes its
  `geo/geodb:<tag>` image pin (routine deploys whose `geo/geodb:<tag>` pin is unchanged still pass). Only an explicit,
  non-trivial `freeze_override` reason (`>= 8` chars) overrides an active freeze.

#### Serve switches merged since the draft (all default off, none flipped)

Each row names the exact variable and the values the code accepts, the shadow the switch waits on with its 24 h read of
2026-11-13 about 06:50Z, and the counter that says Postgres answered instead. Serve counters are not exported until their
switch is on, so on a deploy with every switch off the "served" and "fallback" series are absent (confirmed: no
`gaia_api_ranked_read_serve*`, `gaia_api_geodb_serve*` or `gaia_api_gateway_serve*` series in Prometheus at the read). Every
fallback returns Postgres's answer, so a red fallback counter costs latency and geo-db load, never a wrong answer.

| Step | Variable and accepted values, workload | PR (state) | Live now | Shadow gate it waits on, 24 h read | Fallback counter to watch |
| -- | -- | -- | -- | -- | -- |
| S1 | `GEODB_GOVERNANCE_SERVE` = `1`, `on` or `true` (anything else is off), Deployment `api`. Tuning `GEODB_GOVERNANCE_SERVE_MATCH_TTL_MS` (default 300000) and `GEODB_GOVERNANCE_SERVE_TIMEOUT_MS` (default 500). A proposal's status is answered from geo-db only for a proposal whose last comparison on that surface matched. | #1534 (merged) | unset | `GEODB_GOVERNANCE_SHADOW=1` (live) must run, or every read counts `shadow_off`. `gaia_api_governance_shadow_total{result}`: match 1,049,357, mismatch 227 (0.02%), mismatch_healed 1, unsupported 1,992, failed 13,192 (about 1.2%). No gate figure for this shadow is recorded in this runbook: the `failed` share needs a number from Patrick before S1. | `gaia_api_geodb_serve_fallback_total{family="governance",read,reason}`, reasons `shadow_off`, `no_comparison`, `mismatch`, `unsupported`, `stale`, `timeout`, `error`, `differs`; served: `gaia_api_geodb_serve_total{family,read}` |
| S2 | `GEODB_VERSIONS_SERVE` = `1`, `on` or `true`, Deployment `api`. Tuning `GEODB_VERSIONS_SERVE_MATCH_TTL_MS` (default 300000) and `GEODB_VERSIONS_SERVE_TIMEOUT_MS` (default 500). A proposal diff's relation-id lookup is answered from geo-db when the last comparison of every id matched. | #1534 (merged) | unset | `GEODB_RELATION_LOOKUP_SHADOW=on` (main `api/k8s/v2/api.yaml:436`) must run, or each lookup counts `shadow_off`. `gaia_api_relation_lookup_shadow_total{result}`: match 19, mismatch 1, unsupported 13, failed 3 (36 comparisons in 24 h at one in twenty, three a minute: too thin to call a gate met). | `gaia_api_geodb_serve_fallback_total{family="versions",read,reason}` (same reasons as S1) |
| S3 | `GEODB_RANKED_READS_SERVE` = comma list of `typeCounts`, `bestOrder`, `entityColumns`, `trending`, `feeds`; a bare name or `=on` lists it, `=off` or any other value does not, an unknown name is ignored, unset lists nothing. Tuning `GEODB_RANKED_READS_SERVE_TIMEOUT_MS` (250), `_MAX_LAG_BLOCKS` (20), `_CACHE_MS` (5000). Deployment `api`. At the gateway `bestOrder` and `typeCounts` also need `GRAPHQL_GATEWAY_FIELDS` to carry `entitiesInBestOrder=on` and `topicFeedTypeCounts=on` (two opt-ins; neither field is in the live list). | #1530 list and guard, #1532 gateway resolvers (both merged) | unset | The lag guard compares the feeder's applied block with `max(block_number)` of `public.edit_versions`, so it needs `GEODB_APPLIED_BLOCK=1` on the feeder (live since 11-12; `geodb_feeder_applied_block_puts_total{result="ok"}` is advancing, 129 since the pod started). Per read: `typeCounts`, `gaia_api_type_counts_shadow_total`: match 118,863, mismatch 9,251 (7.2%, gate 0.5%) RED. `bestOrder`, `gaia_api_entities_best_order_shadow_total`: match 60,350, mismatch 12,484 (17.1% of compared; plan 22's gate is 1% on `local_score`) RED, reference_timeout 15,179. `entityColumns`, `gaia_api_entity_columns_shadow_total`: match 3,934,225, mismatch 1,370 (0.03%), reference_timeout 214,243. `trending` and `feeds`: always decline `no_source` (no geo-db row source), so listing them serves nothing. Interval comparison `gaia_api_ranked_read_shadow_total`: match 15,007, mismatch 9, failed 65. | `gaia_api_ranked_read_serve_fallback_total{read,reason}` (reasons `lag`, `lag_unknown`, `timeout`, `error`, `overloaded`, `client_failed`, `bad_request`, `not_served`, `too_many_spaces`, `unmapped_space`, `serve_revision`, `resource_exhausted`, `no_source`); served: `gaia_api_ranked_read_serve_total{read,source}`; at the gateway `gaia_api_gateway_serve_fallback_total{field,reason="ranked_read_fallback"}` |
| S4 | `GEODB_SCORES_SERVE` = `1` or `true`, CronJob `scoring-service`. Tuning `GEODB_SCORES_SERVE_BUDGET_S` (default 600). Not a user read: the scoring writer's "which stored score rows changed" diff reads geo-db's score collections (the module doc names 2, 3 and 4) in paged scans instead of Postgres. | #1526 path, #1528 paged scan (both merged) | unset | The client must carry the scan resume field, geo-db `c0f07d18f3`; an older client answers `MalformedLine`, which falls back as `error`. The CronJob's client is copied by its `geodb-setup` init container from the geodb image: live `67b6974a5e`, main `8cba4da996` and #1586's `57e34f06df` all contain `c0f07d18f3` (checked with `git merge-base --is-ancestor` in a geo-db checkout), so the pin #1528 asks for is met today; re-check the tag on the day. No shadow compares the diff itself. Nearest evidence, `gaia_api_scores_shadow_total`: match 1,762,121, mismatch 384 (0.02%), failed 2,682, unsupported 16. The map held for a diff is about 1.8M entries: size the CronJob's memory limit first. | `gaia_scoring_scores_serve_fallback_total{reason}` (`error`, `timeout`, `misconfigured`) is a CronJob metric and was not read (not scraped: no series in Prometheus); read the run's `geodb_scores_serve fallback ...` log lines instead |
| S5 | `DELIVERY_WORKER_CLAIM_SOURCE` = `geodb` (exact, any case, trimmed; unset, empty or anything else is Postgres), Deployment `delivery-worker`. Tuning `DELIVERY_WORKER_CLAIM_LEASE_SECS` (default 300). The worker refuses to start in this mode without `APP_WEBHOOKS_FILE`, `GEODB_OUTBOX_KEY_PATH` and `GEODB_BINDING_PATH`, and it turns `GEODB_OUTBOX_SHADOW_READ` off. | #1533 (merged) | unset | The history check in "Claiming deliveries from the work class" above. **Red at the read:** geo-db `geodb_work_pending` 10,283 plus `geodb_work_in_progress` 2,176 (12,459 undelivered) against `delivery_worker_pending_deliveries` 0 and `delivery_worker_in_progress_deliveries` 0 on the Postgres side. Flipping now would redeliver. `delivery_worker_shadow_total` is per pod and spans a roll, so it was not summed into one figure (not read as a single gate). | There is no Postgres fallback in this mode (it never claims from Postgres). Watch `delivery_worker_geodb_claimed_total`, `delivery_worker_geodb_acks_total`, `delivery_worker_claim_errors_total`, `geodb_work_pending` falling and `geodb_work_claims_expired` |
| S6 | `SEARCH_INDEXER_GEODB_SERVE` = comma list of `applied_block`, `entities_for_spaces`; unset or empty is off, an unknown entry is an error and serves nothing. Tuning `SEARCH_INDEXER_GEODB_SERVE_APPLIED_BLOCK_MAX_AGE_SECS` (default 300). StatefulSet `search-indexer`. | #1535 (merged) | unset | `search_indexer_geodb_shadow_total{lookup,result}` 24 h: `spaces_for_entities` match 1,077, mismatch 15; `empty_in_space` match 77, mismatch 18; `docs_for_relations` match 108, mismatch 2, failed 15; `entities_for_spaces` match 0, mismatch 0, failed 1; no `kg_applied_block` series, so `applied_block` has no comparison evidence. `entities_for_spaces` stays out of the list whatever the shadow says (section "search-indexer: serving entities_for_spaces from geo-db"); `applied_block` also needs the feeder's applied block fresh (`GEODB_APPLIED_BLOCK=1`, live). | `search_indexer_geodb_serve_fallback_total{read,reason}`; served: `search_indexer_geodb_serve_served_total{read}` (both not exported until a read is listed) |

`PROPOSAL_EXECUTED_AT_FROM_GEODB=true` (exactly that value, Deployment `api`, unset live) is a seventh switch that predates these PRs: it fills a
Fast proposal's missing `executedAt` from geo-db's fast-path fact (collection 31), Postgres wins, a failed read keeps the Postgres value. It waits on
the writers in §13.1 check 8 and on Patrick's go, like the rest.

Step order, if and when Patrick calls D1 (this draft's proposal; each step is one switch, one rollout, 10 minutes, then §13.4's check):

1. Pre-checks (§13.1), including a fresh read of every value in this table, and a manual snapshot pair (§9b).
2. Client pin first. Before S4, confirm the `geodb-setup` image tag of `scoring-service` (and of any workload whose switch you flip) is at or after geo-db `c0f07d18f3`; today live `67b6974a5e` and main `8cba4da996` are. If it is not, land the pin PR with `[manual-roll]` in the merge commit message (without it the merge rolls the pin) and let the next run pull it. For `GEODB_CLIENT_BIN` itself, the manifests set `/geodb/geodb-client`; the pin is the image the init container copies it from.
3. S4, the scoring diff: no user read, falls back to Postgres.
4. S6 with `applied_block` only, then S1 and S2 (each only after its shadow has comparisons and a gate Patrick names).
5. R4 (one gateway field at a time via ConfigMap `geodb-read-source`, e.g. `entity`), then R5 (`entityCards`), as above.
6. S3, last of the api reads: first `typeCounts` and `bestOrder` only after their gates are green, listed in `GEODB_RANKED_READS_SERVE` first and opted in at the gateway second, never both in one rollout; `entityColumns` after.
7. S5, the notification claim, last of all: it moves a queue, not a read, and it needs the history check to be clean first.

Serve roll order, from W-YL's local rehearsal (gaia #1587, issue comment 6846180291; nothing touched the cluster). Whenever the serve is rolled onto the opening work, roll in this order and as one serve roll: first a feeder build that carries #1566, #1581 and #1575, because the live feeder `bdada8fb` reads the new serve's `refused: ... opening` (`ResourceExhausted ... opening`) as a Space cap and adds the Space to its refused set for that process (and classifies `connect: Refused` as permanent, the text that dead-lettered 192 intents on 2026-11-12); then #1586 (image pin `57e34f06df`, which contains the `listen_before_open` key `4b34261b7b`); then #1587 (`listen_before_open = true`), which exits `InvalidConfigFile` with `unknown_key` and crash-loops on the old image `8cba4da996`; then #1589 (a preStop that removes `ctl/serving` before SIGTERM). #1586, #1587 and #1589 are open at this refresh, and the merge and the roll are Patrick's call.

Reads that still have no serve switch, so no serve path exists and D1 for them needs code first:

- User votes, config records, feed runs, private readers, account weights and exclusions, governance queries (`GEODB_GOVERNANCE_QUERIES_SHADOW`): `GEODB_USER_VOTES_TWIN`, `GEODB_*_CONFIG_SHADOW`, `GEODB_FEED_RUNS_SHADOW`, `GEODB_PRIVATE_READERS_SHADOW`, `GEODB_ACCOUNT_*_SHADOW`: background comparisons in `api/k8s/v2/api.yaml`, each commented "never changes a response".
- Scoring members and votes: `GEODB_SCORES_SHADOW=1` and `GEODB_SCORING_READS=0` (scoring-service CronJob, `scoring-service/deployment/v2/cronjob.yaml:185`) are compare-only. `GEODB_SCORING_READS` "is never used for scoring" (`scoring-service/cronjob/main.py:147`). Setting it to `1` adds a comparison, not a cutover. (S4 is a different read: the stored-score diff.)
- Notification-indexer: its twin compares; its source reads of `proposals_current`, `votes_count` and the other KG tables have no geo-db home (plan 22 section 25.3). S5 covers only delivery-worker's claim.
- search-indexer: `spaces_for_entities`, `docs_for_relations` and `empty_in_space` are compared only; a timer to compare a Space is pending #1523 (`SEARCH_INDEXER_GEODB_SHADOW_TIMER_SECS`, off by default, at least 30).
- Feeder applied block: `GEODB_APPLIED_BLOCK` is `"1"` in `geodb/k8s/v2/geodb-feeder.yaml` and live since 2026-11-12 (write side, the geo-db `cursors` row `geodb-feeder-applied`); it is the lag guard S3 and S6 read, not a source flip.
- The `*_RUST_COMPUTE` flags (`ranking-indexer/src/bin/*`, default off, in no manifest) run a Rust twin of a SQL job and compare; they do not move a source. Each shadow compare is counted in `ranking_indexer_rust_compute_shadow_total{flag,outcome}` (match, mismatch, failed, unsupported); the CronJob bins install a recorder and push it to a Pushgateway at exit only when `PUSHGATEWAY_URL` is set (manifest held in `ranking-indexer/k8s/held/pushgateway.yaml`); without it the series is a no-op there and the log line is the reading.

### 13.3 Writer off-switches (`*_PG_WRITES`), in order

Only after §13.2 R1 to R5 are healthy for the agreed soak. Order is derived from §16 of plan 22 and is **this draft's
proposal, not plan 22's**: leaves first, the readers of KG tables before the writer of them, and `kg-indexer` last because
notification-indexer and the ranking bins read `proposals_current`, `votes_count` and other KG tables (plan 22 section 16.1, "Reads only"
rows) and those reads have no geo-db home yet (see the note after the table). Every flag is `0` to turn off, `1` to turn on. Since #1536 every one is an explicit `"1"` in its manifest and live (read 2026-11-13), so a step is a one-value diff.

| Step | Flag | Workloads that read it | Live now | Source | What stays running when off |
| -- | -- | -- | -- | -- | -- |
| W1 | `SCORING_WRITER_PG_WRITES=0` | CronJob `scoring-service` | `1` | main `scoring-service/deployment/v2/cronjob.yaml:115`; live | Off means no connection and no statement (#1451). Postgres reads for the run are unaffected. |
| W2 | `RANKING_INDEXER_PG_WRITES=0` | Deployment `ranking-indexer` and every ranking-indexer CronJob: `account-exclusions-sync`, `account-weights`, `agenda-listings`, `backfill`, `feed-composition`, `feed-signals-freshness`, `feed-signals-sync`, `not-interested-sync`, `primer-claims`, `rolling-sweep`, `stance-map-shadow`, `topic-interest-refit`, `topic-interest-sweep`, `topic-ranking`, `topic-suggestions` | `1` (explicit, #1536) on the Deployment and 15 CronJobs | code `ranking-indexer/src/storage.rs:58`, `pg_bin_writes.rs`; main `ranking-indexer/k8s/v2/*`; live | Two startup probes (`ranks.members`, `ranks.editors`) and the bins' SELECTs. The plpgsql write functions are skipped. |
| W3 | `TOPOLOGY_INDEXER_PG_WRITES=0` | Deployment `topology-indexer` | `1` (explicit, #1536) | code `scoring-service/topology-indexer/src/storage.rs:50`; main `scoring-service/deployment/v2/topology-indexer.yaml`; live | Nothing at startup. End-to-end not proven (plan 22 section 16.1). |
| W4 | `VOTE_INDEXER_PG_WRITES=0` | Deployment `vote-indexer`, CronJobs `vote-indexer-comment-sweep`, `vote-indexer-new-entity-sweep` | `1` (explicit, #1536) | code `scoring-service/vote-indexer/src/storage.rs:51`; main `scoring-service/deployment/v2/vote-indexer.yaml`; live | The batch is skipped but votes still count as processed (`vote_batch` skip counter). |
| W5 | `HERMES_PIPELINE_PG_WRITES=0` | Deployment `hermes-pipeline` | `1` (explicit, #1536) | code `hermes-pipeline/src/cursor.rs:147`; main `hermes/k8s/v2/hermes-pipeline.yaml:133`; live | Cursor reads. Needs R1 first (the warmer reads the block). Mock mode proves nothing; the flag rests on a unit test. |
| W6 | `DELIVERY_WORKER_PG_WRITES=0`, then `NOTIFICATION_INDEXER_PG_WRITES=0` | Deployments `delivery-worker`, `notification-indexer` | `1` (explicit, #1536) on both | code `notification-service/delivery-worker/src/storage.rs:36`, `notification-indexer/src/storage.rs:104`; main `notification-service/deployment/v2/`; live | Delivery-worker's two heartbeat counts; notification-indexer's five SELECTs. Off means no claim UPDATE: nothing is delivered from Postgres. **Not ready.** delivery-worker has a claim path now (S5, #1533, off), but the notification-indexer's reads of KG tables have no geo-db home (plan 22 section 25.3), and S5's history check is red at the 2026-11-13 read. |
| W7 | `KG_INDEXER_PG_WRITES=0` (**not ready**) | Deployment `kg-indexer` | `1` (explicit, #1536) | code `kg-indexer/src/storage.rs:30`, `main.rs:1738`; main `kg-indexer/k8s/v2/kg-indexer.yaml:69`; live | `SET statement_timeout` per connection only. Offsets still commit. |

Held back from this list, on purpose: `IPFS_CACHE_PG_WRITES` (live `1`, `hermes-ipfs-cache.yaml:134`) and `ATLAS_PG_WRITES`
(`1` live since #1536, `hermes/k8s/v2/atlas.yaml:31`; `atlas/src/persistence.rs:326`). With no object-store home they would persist nothing: the code logs
"... is off and no object-store mirror is configured" (`hermes-ipfs-cache/src/cache.rs:362`) and "checkpoints are not persisted
anywhere" (`atlas/src/persistence.rs:375`). They wait for decision B (§13.5).

Gaps this list cannot close by flag. The notification and ranking bins read KG tables (`proposals_current`, `votes_count` and others), and those
reads have no geo-db home (plan 22 section 25.3); delivery-worker's claim now has a geo-db path (S5, #1533, off) but it is not enough
for W6 on its own. Turning W6 or W7 off leaves those reads on a Postgres that has stopped receiving data. Plan 22 section 16.2 says this in one
line: "Cutover with all flags off still needs those reads to have a home." **W6 and W7 stay not ready** until a read for each exists; W1 to W5
can go on the day, each on Patrick's explicit go.

### 13.4 Post-checks and the 10-minute rollback, per step

After every step: wait 10 minutes, then run its check. A red check is a rollback, not a debate. Keep one shell open on the
step's workload log. For env-backed switches (R1–R3, S1–S6, W1–W7), the rollback is a manifest revert PR (merge, then the §1
deploy for that service), with the command below as the fast path for the first ten minutes only; a hand-set env value is lost
at the next `deploy-v2`, so land the revert PR the same hour. For R4 and R5, the ConfigMap `geodb-read-source` is the live
source of truth (never overwritten by `deploy-v2`), so patching `read-source.json` back to `"shadow"` with a fresh `lastFlipAt`
IS the durable rollback and requires no pod restart or manifest PR.

| Step | Post-check (10 min) | Rollback within 10 minutes | After the rollback |
| -- | -- | -- | -- |
| R1 | `geodb_meta_block_shadow_total{reader="hermes_pipeline_warmer_block"}`: `failed` about 0, `mismatch` a small rate. The warmer advances (hermes-pipeline log, no stall). | `$K set env deployment/hermes-pipeline WARMER_BLOCK_SOURCE=postgres`; `$K rollout status deployment/hermes-pipeline` | Nothing to heal: a read source only. |
| R2, R3 | CronJob runs after the flip finish; the "twin matches" log line (`feed_signals_sync.rs:118`, `stance_map_shadow.rs:120`); no run reads an empty config. | `$K set env cronjob/<name> FEED_SIGNAL_CONFIG_SOURCE=postgres` (or `STANCE_MAP_CONFIG_SOURCE`) | Nothing: the table row is still there. |
| R4 | `sum by (reason) (increase(gaia_api_gateway_serve_fallback_total{field="<field>"}[15m]))` vs `gaia_api_gateway_served_total{field="<field>"}` under gate; `GatewayServeFallbackHigh`, `GatewayServeLatencyHigh`, `GatewayReadSourceAutoReverted`, and `GatewayOnWithoutResolver` quiet; `gaia_api_gateway_read_source_reverted{field="<field>"} == 0` and `sum by (reason) (increase(gaia_api_gateway_read_source_auto_revert_total{field="<field>"}[15m])) == 0`; api p99 and 503 shed rate no worse than the hour before; no `GRAPHQL_VALIDATION_FAILED`. | Patch ConfigMap `geodb-read-source` back to `"shadow"` and stamp `lastFlipAt` (no pod restart): `FIELD=entity MODE=shadow; NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ); kubectl -n gaia get cm geodb-read-source -o jsonpath='{.data.read-source\.json}' \| jq --arg f "$FIELD" --arg m "$MODE" --arg t "$NOW" '.fields[$f]=$m \| .lastFlipAt=$t' \| jq -Rs '{data:{"read-source.json":.}}' \| kubectl -n gaia patch cm geodb-read-source --type=merge --patch-file /dev/stdin`. If auto-revert already set `reverted.<field>`, the field is already latched on Postgres; still patch `.fields[$f]="shadow"` and `.lastFlipAt=$t`, and clear `reverted.<field>` (`del(.reverted[$f])`) only once you are ready to return to `"shadow"` after diagnosing the cause. | Nothing to heal on Postgres. Confirm `kubectl -n gaia get cm geodb-read-source -o jsonpath='{.data.read-source\.json}'` shows `"shadow"` and the new `lastFlipAt`. Note that the 24 h geodb roll freeze (`scripts/check-geodb-freeze.py`) runs for 24 h from the latest `lastFlipAt` or `reverted` timestamp. |
| R5 | `ApiGeoDbCardFallbackRateHigh` quiet; `sum by (reason) (rate(gaia_api_geodb_card_fallback_total[10m]))` low; `gaia_api_gateway_read_source_reverted{field="entityCards"} == 0` and `GatewayReadSourceAutoReverted` quiet; `GeoDbFeederStalled` quiet. | Patch ConfigMap `geodb-read-source` back to `"shadow"` and stamp `lastFlipAt` (no pod restart; use `"shadow"` rather than `"off"` to keep shadow evidence flowing): `FIELD=entityCards MODE=shadow; NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ); kubectl -n gaia get cm geodb-read-source -o jsonpath='{.data.read-source\.json}' \| jq --arg f "$FIELD" --arg m "$MODE" --arg t "$NOW" '.fields[$f]=$m \| .lastFlipAt=$t' \| jq -Rs '{data:{"read-source.json":.}}' \| kubectl -n gaia patch cm geodb-read-source --type=merge --patch-file /dev/stdin`. If auto-revert latched `reverted.entityCards`, clear it with `del(.reverted[$f])` only after diagnosing the cause. | Nothing to heal. Confirm `read-source.json` shows `"entityCards": "shadow"` and the new `lastFlipAt`; the 24 h geodb roll freeze applies for 24 h from that timestamp (or `reverted.entityCards`). |
| S1, S2 | `gaia_api_geodb_serve_total{family,read}` rises and `gaia_api_geodb_serve_fallback_total{family,read,reason}` is dominated by `no_comparison` and `stale`, not `error`, `timeout` or `differs`; proposal pages no slower; no new `mismatch` in the family's shadow. | `$K set env deployment/api GEODB_GOVERNANCE_SERVE=0` (or `GEODB_VERSIONS_SERVE=0`); `$K rollout status deployment/api` | Nothing: Postgres answered every request it was not sure of. Land the revert PR the same hour. |
| S3 | `GeoDbRankedReadsServeFallbackHigh` quiet; `gaia_api_ranked_read_serve_total{read,source="geodb"}` rises; `gaia_api_ranked_read_serve_fallback_total{read,reason}` has no steady `lag`, `lag_unknown`, `timeout` or `error`; `gaia_api_gateway_serve_fallback_total{reason="ranked_read_fallback"}` flat; api p99 and 503 shed rate no worse. | `$K set env deployment/api GEODB_RANKED_READS_SERVE=` (empty lists nothing), and put any `=on` gateway entry back to `shadow` | Nothing. |
| S4 | The next `scoring-service` run finishes inside its budget; its log shows `geodb_scores_serve served table=...` and no `fallback`; memory under the limit. | `$K set env cronjob/scoring-service GEODB_SCORES_SERVE=0` | Nothing: the diff only chooses which rows the mirror resends. |
| S5 | `delivery_worker_geodb_claimed_total` and `_acks_total` rise; `geodb_work_pending` falls toward the in-flight count; `delivery_worker_claim_errors_total` flat; webhook targets receive each notification once. | `$K set env deployment/delivery-worker DELIVERY_WORKER_CLAIM_SOURCE=` (unset reads as Postgres) | Units claimed meanwhile are acknowledged in geo-db only; reconcile as in "Claiming deliveries from the work class" above. |
| S6 | `search_indexer_geodb_serve_served_total{read}` rises; `search_indexer_geodb_serve_fallback_total{read,reason}` low; `GeoDbSearchIndexerServeFallbackHigh` quiet; search indexing lag no worse. | `$K set env statefulset/search-indexer SEARCH_INDEXER_GEODB_SERVE=` | Nothing. |
| W1 | Next `scoring-service` run: no Postgres connection and a skip counter; the run finishes. The shadow `GEODB_SCORES_SHADOW` result stays within gate. | `$K set env cronjob/scoring-service SCORING_WRITER_PG_WRITES=1` | Postgres missed every run in the window. Re-run: `$K create job --from=cronjob/scoring-service scoring-catchup-$(date -u +%m%d%H%M)`. |
| W2 | Per-pod skip counters on every ranking-indexer workload (`ranking_indexer_*skip*`, `storage.rs` metric); no new rows in the tables it writes; `GEODB_DERIVED_MIRROR` mirrors still land (collections keep growing). | `$K set env deployment/ranking-indexer RANKING_INDEXER_PG_WRITES=1`, and the same for each CronJob (`for cj in $($K get cronjob -o name \| grep ranking-indexer); do $K set env $cj RANKING_INDEXER_PG_WRITES=1; done`) | Rewind group `ranking-indexer-testnet-v1` to the flip time. `geodb/kafka-rewind.sh` (#1527) does not know this group yet (it knows three; add it to the script's `case` first, or reset by hand from the replay recipe). CronJobs that recompute from Postgres catch up by their next run. |
| W3 | Skip counter; consumer lag stays at 0. | `$K set env deployment/topology-indexer TOPOLOGY_INDEXER_PG_WRITES=1` | `geodb/kafka-rewind.sh --group topology-indexer-testnet --to <flip time>` (§ "Rewinding a consumer group after a writer off-switch"). |
| W4 | `vote_batch` skip counter rising with votes; lag 0; votes still reach geo-db (`GEODB_DERIVED_MIRROR`). | `$K set env deployment/vote-indexer VOTE_INDEXER_PG_WRITES=1` (and the two sweep CronJobs) | `geodb/kafka-rewind.sh --group vote-indexer-testnet --to <flip time>` (same section). |
| W5 | Skip counter on the cursor store; the warmer still advances (R1 holds). | `$K set env deployment/hermes-pipeline HERMES_PIPELINE_PG_WRITES=1` | The Postgres cursor is behind; the geo-db copy (`GEODB_CURSOR_MIRROR=1`, live) is the newer one. Restart the pipeline with `WARMER_BLOCK_SOURCE=postgres` only after the Postgres cursor is advanced by hand from the geo-db value. |
| W6 | Deliveries still reach their destinations from the source named in §13.5; the outbox mirror counters stay clean. | `$K set env deployment/delivery-worker DELIVERY_WORKER_PG_WRITES=1`, then `notification-indexer`. | Rewind groups `notification-indexer-governance-testnet-v1` and `notification-indexer-knowledge-edits-testnet-v1`; `geodb/kafka-rewind.sh` does not know either yet (add them or reset by hand). Undelivered rows in `notification_deliveries` are claimed on restart. |
| W7 | `blocks_processed` still counts skipped blocks; the skip counter by site rises; `geodb_feeder_consumer_lag` stays 0 (the feeder, not kg-indexer, now feeds geo-db alone). | `$K set env deployment/kg-indexer KG_INDEXER_PG_WRITES=1` | Postgres has a hole from the flip to the revert. Rewind group `kg-indexer-v8-testnet` to the flip time with `geodb/kafka-rewind.sh --group kg-indexer-v8-testnet --to <flip time>` (dry run first, then `--yes`; Kafka keeps `testnet.knowledge.edits` for 7 days; the script needs the Deployment at 0 replicas, then scale to 1). Writes are idempotent per block. W7 stays not ready regardless. |

Group IDs above are the live `KAFKA_GROUP_ID` values read 11-11 (kg-indexer `kg-indexer-v8-testnet`, ranking-indexer
`ranking-indexer-testnet-v1`, vote-indexer `vote-indexer-testnet`, topology-indexer `topology-indexer-testnet`,
notification-indexer `..-governance-testnet-v1` and `..-knowledge-edits-testnet-v1`); re-read them on the day.

If anything turns red and the cause is unclear: put every flag from the last step back first, then diagnose. If the
whole day goes wrong, restore the pair from §9c, which reached serving in about 20 s; it is the only recovery source.
Once a flipped field (R4 or R5) clears the 10-minute post-check above, follow [§13.4a](#134a-first-24-h-post-flip-watch-pack-dashboards-alerts-and-revert-criteria) for the first 24 h watch.

**Gateway serve and shadow alert response (`monitoring/k8s/v2/geodb-gateway-serve-alerts.yaml`):**

During a flip or post-flip watch, any of the 9 `Gateway*` alerts firing requires the response below (full rule definitions in §6; revert one-liner in R4 above and §13.4a):

| Alert | Meaning | First check | Action (including ConfigMap `geodb-read-source` revert) |
| --- | --- | --- | --- |
| `GatewayServeFallbackHigh` | Failure-class fallbacks (`timeout\|overloaded\|client_failed\|bad_request\|error\|id_map`) > 10% of `gaia_api_gateway_served_total` (`>= 20` ops / 15m, `for: 8m`) | `sum by (reason) (increase(gaia_api_gateway_serve_fallback_total{field="<field>"}[15m]))`; `$K logs geodb-0 --tail=100` | Revert `.fields.<field>` to `"shadow"` with fresh `lastFlipAt` in ConfigMap `geodb-read-source`, then diagnose |
| `GatewayServeLatencyHigh` | Served p99 (`gaia_api_gateway_serve_seconds_bucket{outcome="served"}`) > 250 ms (`>= 20` served / 15m, `for: 8m`) | `histogram_quantile(0.99, sum by (le) (rate(gaia_api_gateway_serve_seconds_bucket{field="<field>", outcome="served"}[15m])))`; check `geodb-0` saturation | Revert `.fields.<field>` to `"shadow"` with fresh `lastFlipAt` in ConfigMap `geodb-read-source` before auto-revert trips |
| `GatewayReadSourceAutoReverted` | `gaia_api_gateway_read_source_reverted > 0` (`for: 1m`): pod latched `<field>` back to Postgres (> 10% failure-class fallbacks or > 250 ms p99 over 15m, min 100 ops/pod) | `sum by (reason) (increase(gaia_api_gateway_read_source_auto_revert_total{field="<field>"}[1h]))`; read `reverted.<field>` in `geodb-read-source` | Traffic is already on Postgres; patch `.fields.<field>` to `"shadow"` with fresh `lastFlipAt` and only clear `del(.reverted[$f])` (§13.2) after root cause is fixed |
| `GatewayOnWithoutResolver` | `gaia_api_gateway_on_without_resolver_total` increased in 10m (`for: 1m`): field is `"on"` with no serve resolver | `sum by (field) (increase(gaia_api_gateway_on_without_resolver_total{field="<field>"}[10m]))`; inspect `geodb-read-source` and `GRAPHQL_GATEWAY_FIELDS` | Immediately patch `.fields.<field>` to `"shadow"` (or `"off"`) with fresh `lastFlipAt` in ConfigMap `geodb-read-source` |
| `GatewayShadowFailing` | > 10% of compared shadow reads (`gaia_api_gateway_shadow_total`, `match\|mismatch\|failed`) failed or mismatched over 1h (`>= 30` compared, `for: 30m`) | `sum by (result) (increase(gaia_api_gateway_shadow_total{field="<field>"}[1h]))` and `gaia_api_gateway_shadow_failed_total` by `reason` | Hold flipping `<field>`; if caused by contention from a flipped field, revert that flipped field to `"shadow"` in ConfigMap `geodb-read-source` (fresh `lastFlipAt`) |
| `GatewayShadowFailedShareHigh` | > 1.5% of compared shadow reads failed (`result="failed"`) over 1h (`>= 100` compared and `>= 10` failed, `for: 30m`) | `sum by (reason) (increase(gaia_api_gateway_shadow_failed_total{field="<field>"}[1h]))`; check `geodb-0` saturation and recent `api` rolls | Hold flipping `<field>`; if triggered after flipping another field, revert the flipped field to `"shadow"` in ConfigMap `geodb-read-source` (fresh `lastFlipAt`) |
| `GatewayShadowTimeoutShareHigh` | > 50% of failed shadow reads (`gaia_api_gateway_shadow_failed_total`) were `reason="timeout"` over both 15m (`>= 10` failed) and 5m (`>= 5` failed, `for: 8m`) | `sum by (reason) (increase(gaia_api_gateway_shadow_failed_total{field="<field>"}[15m]))`; check for a recent `api` roll vs `geodb-0` load | Confirm roll burst clears within about 5m of ending; if sustained under a flipped field's load, revert the flipped field to `"shadow"` in ConfigMap `geodb-read-source` (fresh `lastFlipAt`) |
| `GatewayShadowMismatchRateHigh` | > 0.1% of compared shadow reads mismatched (`result="mismatch"`) over 6h (`>= 1000` compared and `>= 5` mismatches, `for: 30m`; a `gateway <field> shadow mismatch first id` api log line names the first mismatching entity id per part per 10 minutes, ungated); `top_part` names the leading part | Check `top_part`, then `sum by (part) (increase(gaia_api_gateway_shadow_mismatch_total{field="<field>"}[6h]))` and feeder lag | Hold flipping `<field>`; if `<field>` was just reverted from `"on"`, keep `.fields.<field>` at `"shadow"` in ConfigMap `geodb-read-source` until fixed |
| `GatewayShadowSlowerThanPostgres` | geo-db shadow p99 > 2x Postgres shadow p99 (`gaia_api_gateway_shadow_{geodb,postgres}_seconds_bucket`) for every shadowed field over 1h (`>= 100` compared, `>= 20` for `search` and `searchConnection`, `for: 30m`) | Compare geo-db vs Postgres 1h p99 histograms and check `GeoDbWorkerPoolSaturated` / `GeoDbLexicalTypeaheadShareRefusalsHigh` | Hold flipping `search`/`spaces`; if a flipped sibling field is contending on `geodb-0`, revert that flipped field to `"shadow"` in ConfigMap `geodb-read-source` (fresh `lastFlipAt`) |

Four more alerts have no flip-response row yet and are documented here:

- `GatewayShadowComparedStalled` (`for: 15m`, warning): a field with a mounted shadow had at least 200 shadow operations in 1h and none compared (no match, mismatch, both_empty or postgres_empty). First check: `sum by (result) (increase(gaia_api_gateway_shadow_total{field="<field>"}[1h]))` shows whether samples were skipped, shed, failed or unsupported. The compared count the Friday 10k bar needs has stopped growing; fix the cause, do not mute.
- `GatewaySearchComparedLow` (`for: 30m`, warning): search shadow compared share under 95% over 30m (at least 100 search shadow reads), the same formula as the queue scorecard. First check: `sum by (outcome) (increase(gaia_api_gateway_shadow_search_total{field="search"}[30m]))` plus the `failed`, `refused_busy` and `unsupported_selection` results of `gaia_api_gateway_shadow_total`. A single roll is absorbed by the 30m hold.
- `ApiGeoDbWorkerHandshakeTimeouts` (`for: 30m`, warning): more than a fifth of API geodb-client worker starts timed out before the handshake. A short burst after an HPA scale-up is normal; sustained means geodb-0 is not answering new workers. Check `GeoDbWorkerPoolSaturated` and `sum by (reason) (rate(gaia_api_geodb_worker_start_failed_total[10m]))`. Never restart geodb-0 (serve) to clear it.
- `GeoDbDataVolumeFillingFast` (`for: 90m`, warning): `data-geodb-0` free space is forecast to reach zero within 24h on both the 6h and 1h trends. Find what is writing (a migrate or snapshot spool, a runaway store) and stop it or grow the PVC before the 75% and 90% alerts; see section 6 (geo-db data volume). Never restart geodb-0 (serve) to free space.
- `GatewaySearchTop1RatioLow` (`for: 30m`, severity info, never pages): organic (`origin="organic"`) top1 agreement for `search` or `searchConnection` over the last 6h is under the 0.60 bar, on at least 500 judged comparisons. Our synthetic probe (`origin="probe"`) is not judged, and a field with less organic traffic than the floor cannot fire it, so read its ratio by hand. First check: `sum by (scope, result) (increase(gaia_api_gateway_shadow_search_top1_total{field="search",origin="organic"}[6h]))`; how much of the two first tens agrees is `rate(gaia_api_gateway_shadow_search_jaccard10_sum[6h]) / rate(gaia_api_gateway_shadow_search_jaccard10_count[6h])`. Empty after a field flips to mode on and stops shadowing.
- `ApiGeoDbWorkerChurnHigh` (`for: 10m`, warning): more than 50% of API geodb-client worker terminations over 10m were unplanned (not `reason="recycled"`) and above 0.5/s fleet-wide. Unlike `ApiGeoDbWorkerHandshakeFailing`, this catches workers that handshake cleanly and die mid-flight. First check: `sum by (reason) (rate(gaia_api_geodb_worker_ends_total[10m]))` (dead_session, refusal, exit, timeout, broken vs recycled) against `gaia_api_geodb_worker_starts_total`.

#### 13.4a First 24 h post-flip watch pack (dashboards, alerts, and revert criteria)

After flipping a gateway field (R4) or `entityCards` (R5) to `"on"` in ConfigMap `geodb-read-source`, hold for **24 h**
before flipping another field. The 24 h watch aligns with the automatic geodb roll freeze (`scripts/check-geodb-freeze.py`
reads `lastFlipAt` and `reverted` from `read-source.json` and blocks `geodb-serve`, `geodb-feeder`, and any `geo/geodb:<tag>`
pin change for 24 h). Check at **T+10 m** (§13.4), **T+1 h** (first full 1 h rate/p99 window), **T+6 h**, and **T+24 h**
(full diurnal cycle).

**Dashboards to keep open:**

| Dashboard (Grafana UID) | Manifest | What to watch in the first 24 h |
| -- | -- | -- |
| `gaia-overview` | `monitoring/k8s/gaia-overview-dashboard.yaml` | API traffic, Envoy upstream p99 (`api:gateway_p99_latency_seconds:5m`), 5xx ratio (`api:gateway_5xx_ratio:rate5m`), pod health, DB/GraphQL pool health. |
| `geodb-feeder` (`geo-db feeder: lag, freshness and health`) | `monitoring/k8s/v2/geodb-feeder-dashboard.yaml` | `geodb:feeder_behind_seconds`, applied age, `geodb_feeder_serve_up`, `geodb_feeder_consumer_running`, edits and per-consumer lag, dead letters, container restarts, memory headroom. Mode `"on"` does not fall back when geo-db is merely behind, so freshness is a hard gate. |
| `geodb-serve-u5` (`geo-db serve: U5 fold and Aura warm`) | `monitoring/k8s/v2/geodb-serve-dashboard.yaml` | `geodb_store_fold_refused_total`, Aura sync wait, Aura warm jobs. |
| `geodb-gateway-scorecard` (`geo-db gateway: shadow scorecard (every field)`) | `monitoring/k8s/v2/geodb-gateway-scorecard-dashboard.yaml` | Pre-flip baseline and remaining shadowed fields. Once a field is `"on"`, its own shadow stops; watch its served series directly (`gaia_api_gateway_served_total`, `gaia_api_gateway_serve_fallback_total`, `gaia_api_gateway_serve_seconds`, or `gaia_api_geodb_card_*` for `entityCards`). |
| `geodb-relations-shadow` (`geo-db gateway: relationsConnection shadow`) | `monitoring/k8s/v2/geodb-relations-shadow-dashboard.yaml` | Pre-flip / post-revert soak for `relationsConnection` (`relationsCount` and `relationGroupedFacets`). |

**Alert pack to watch (all must stay quiet):**

- **Flipped-field serve & auto-revert** (`monitoring/k8s/v2/geodb-gateway-serve-alerts.yaml`, `monitoring/k8s/v2/geodb-card-alerts.yaml`):
  - `GatewayServeFallbackHigh` — failure-class fallbacks (`timeout|overloaded|client_failed|bad_request|error|id_map`) > 10% of `gaia_api_gateway_served_total` (>= 20 ops in 15m, `for: 8m`).
  - `GatewayServeLatencyHigh` — served p99 (`gaia_api_gateway_serve_seconds_bucket{outcome="served"}`) > 250 ms (>= 20 served in 15m, `for: 8m`).
  - `GatewayReadSourceAutoReverted` — `gaia_api_gateway_read_source_reverted > 0` (`for: 1m`); fires when a pod latches a field back to Postgres (> 10% failure-class fallbacks or served p99 > 250 ms over 15m, min 100 ops/pod).
  - `GatewayOnWithoutResolver` — `gaia_api_gateway_on_without_resolver_total` increased in 10m (`for: 1m`).
  - `ApiGeoDbCardFallbackRateHigh` (R5) — > 5% of card reads falling back (`gaia_api_geodb_card_fallback_total`) and fallback rate > 0.1/s over 10m (`for: 10m`).
  - `ApiGeoDbCardReadLatencyHigh` (R5) — `gaia_api_geodb_card_read_seconds_bucket{outcome="ok"}` p99 > 250 ms (>= 20 reads in 10m, `for: 10m`).
- **API capacity & worker handshakes** (`monitoring/k8s/v2/api-capacity-alerts.yaml`):
  - `Api5xxRateHigh` (> 2% 5xx for 10m), `ApiHpaMaxedWithHighP99` (HPA at max and `api:gateway_p99_latency_seconds:5m > 5`, `for: 10m`), `ApiHpaAtMaxReplicas` (`for: 15m`), `ApiReadinessDegraded` (< 75% ready, `for: 5m`), `ApiReadinessFlapping` (>= 4 transitions in 30m, `for: 5m`), `ApiGeoDbWorkerHandshakeFailing` (`gaia_api_geodb_worker_start_failed_total` rate > 0 over 10m, `for: 10m`), `ApiRestartingRepeatedly` (>= 3 restarts in 1h, `for: 5m`), `ApiGatewayMetricsMissing` (`for: 10m`, guards against blind 5xx/p99 alerts).
- **Freshness & feeder** (`monitoring/k8s/v2/geodb-freshness-alerts.yaml`, `monitoring/k8s/v2/geodb-feeder-alerts.yaml`):
  - `GeoDbBehindPostgres` (`geodb:feeder_behind_seconds > 120`, `for: 2m`), `GeoDbBehindPostgresCritical` (`> 600`, `for: 2m`).
  - `GeoDbFeederDown` (`for: 10m`), `GeoDbFeederStalled` (lag > 0 and last applied > 15m ago, `for: 5m`), `GeoDbFeederStalledBehindReadyServe` (`sts/geodb` Ready 1/1 yet stalled/retrying/dead-lettering for 15m), `GeoDbFeederLagHigh` (> 5000 msgs, `for: 30m`), `GeoDbFeederAppliedAgeHigh` (> 120s, `for: 10m`), `GeoDbFeederDeadLetters`, `GeoDbFeederDeadLettersGrowing` (> 10 in 30m), `GeoDbFeederContainerRestarts` (any restart in 15m).
- **Serve health & saturation** (`monitoring/k8s/v2/geodb-serve-alerts.yaml`):
  - `GeoDbServeCrashLoop` (>= 2 restarts in 10m, critical), `GeoDbServeRestarting` (>= 3 in 30m), `GeoDbServeNotReady` (`for: 20m`), `GeoDbStoreFenced` (`geodb_store_fenced == 1`, `for: 1m`, critical), `GeoDbRoomsAtCap` (`for: 5m`, critical), `GeoDbRoomsNearCap` (90%, `for: 10m`), `GeoDbWorkerPoolSaturated` (`for: 10m`), `GeoDbWorkerQueueGrowing` (`for: 10m`), `GeoDbClaimsRefused` (15m), `GeoDbParkWaitSustained` (> 100ms, `for: 10m`), `GeoDbLexicalTypeaheadShareRefusalsHigh` (> 60 in 15m, `for: 15m`, relevant for `search`/`searchConnection`), `GeoDbResourceExhaustedByReason` (15m).
- **Remaining shadowed fields** (`monitoring/k8s/v2/geodb-gateway-serve-alerts.yaml`):
  - `GatewayShadowFailing` (> 10% failed or mismatch over 1h, >= 30 compared, `for: 30m`), `GatewayShadowFailedShareHigh` (> 1.5% failed over 1h, >= 100 compared, `for: 30m`), `GatewayShadowMismatchRateHigh` (> 0.1% mismatch over 6h, >= 1000 compared and >= 5 mismatches, `for: 30m`), `GatewayShadowTimeoutShareHigh` (> 50% of failures are timeouts over both 15m and 5m, >= 10 and >= 5 failed, `for: 8m`), `GatewayShadowSlowerThanPostgres` (geo-db shadow p99 > 2x Postgres p99 for every shadowed field over 1h, >= 100 compared (>= 20 for `search` and `searchConnection`), `for: 30m`). A regression on unflipped fields under the flipped field's traffic signals shared `geodb-0` contention.

**Revert criteria tied to the scorecard bars:**

Any row below turning red is a revert to `"shadow"` first, diagnose second.

| Dimension | Pre-flip scorecard bar | Post-flip 24 h signal | Revert trigger |
| -- | -- | -- | -- |
| Auto-revert latch | — | `gaia_api_gateway_read_source_reverted{field}` / `GatewayReadSourceAutoReverted` | Any pod latches (> 10% failure-class fallbacks or served p99 > 250 ms over 15m, min 100 ops/pod). Traffic is already back on Postgres; patch `.fields.<field>` to `"shadow"` with fresh `lastFlipAt` and investigate before clearing `reverted.<field>`. |
| Failure-class fallback rate | Failed `< 0.5%` on scorecard dashboard (`<= 1.5%` alert bar on `GatewayShadowFailedShareHigh`; `< 1%` for search) | `sum(increase(gaia_api_gateway_serve_fallback_total{field="<field>",reason=~"timeout\|overloaded\|client_failed\|bad_request\|error\|id_map"}[1h])) / sum(increase(gaia_api_gateway_served_total{field="<field>"}[1h]))` (R5: `gaia_api_geodb_card_fallback_total` share) | Sustained `> 1.5%` over 1 h (>= 100 ops), or `GatewayServeFallbackHigh` (> 10% / 15m), `ApiGeoDbCardFallbackRateHigh` (> 5% / 10m), or `GatewayOnWithoutResolver` firing. |
| Served latency (p99) | `geo-db p99 <= 2x Postgres p99` (or `<= 250 ms` absolute floor on fast-PG fields); serve timeout 250 ms (`GRAPHQL_GATEWAY_SERVE_TIMEOUT_MS`) | `histogram_quantile(0.99, sum by (le) (rate(gaia_api_gateway_serve_seconds_bucket{field="<field>",outcome="served"}[15m])))` (R5: `gaia_api_geodb_card_read_seconds_bucket{outcome="ok"}`) vs pre-flip Postgres p99 | `GatewayServeLatencyHigh` or `ApiGeoDbCardReadLatencyHigh` (> 250 ms p99) firing, or served p99 > 2x pre-flip Postgres p99 (and > 250 ms) over 1 h, or `ApiHpaMaxedWithHighP99` firing. |
| Freshness (staleness) | Feeder lag 0, `geodb:feeder_behind_seconds` ~0 (§13.1 check 2) | `geodb:feeder_behind_seconds`, `GeoDbBehindPostgres` (> 2m), `GeoDbBehindPostgresCritical` (> 10m), `GeoDbFeederDown`, `GeoDbFeederStalled`, `GeoDbFeederStalledBehindReadyServe` | `GeoDbBehindPostgresCritical` (> 10m behind) fires (revert immediately: mode `"on"` serves stale data without falling back), or `GeoDbFeederDown` / `GeoDbFeederStalledBehindReadyServe` persists past 15m. |
| Correctness & API errors | Mismatch `< 0.1%` (`GatewayShadowMismatchRateHigh` > 0.1% / 6h; dashboard bar `< 0.5%`; search top1 >= 60%, degraded <= 20%, compared >= 95%) | `Api5xxRateHigh` (> 2% 5xx for 10m), `GRAPHQL_VALIDATION_FAILED` logs, user-reported wrong/missing data on the flipped field | Any confirmed wrong answer on the flipped field, or `Api5xxRateHigh` attributable to the flip. Shadow stops in mode `"on"`, so reverting to `"shadow"` is also how you re-measure mismatch % against Postgres. |
| Serve & API capacity | No saturation or handshake failures | `GeoDbServeCrashLoop`, `GeoDbStoreFenced`, `GeoDbRoomsAtCap`, `GeoDbWorkerPoolSaturated`, `ApiGeoDbWorkerHandshakeFailing`, `ApiRestartingRepeatedly`, shadow alerts on remaining fields | Any critical serve alert (`GeoDbServeCrashLoop`, `GeoDbStoreFenced`, `GeoDbRoomsAtCap`), sustained `GeoDbWorkerPoolSaturated` or `ApiGeoDbWorkerHandshakeFailing`, or flipped-field load pushing remaining shadowed fields over their latency/failure bars. |

**Revert command (durable, no pod restart, keeps shadow evidence flowing):**

```bash
FIELD=<field> MODE=shadow; NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ); \
  kubectl -n gaia get cm geodb-read-source -o jsonpath='{.data.read-source\.json}' \
  | jq --arg f "$FIELD" --arg m "$MODE" --arg t "$NOW" '.fields[$f]=$m | .lastFlipAt=$t' \
  | jq -Rs '{data:{"read-source.json":.}}' \
  | kubectl -n gaia patch cm geodb-read-source --type=merge --patch-file /dev/stdin
```

If auto-revert already set `reverted.<field>`, keep it in place while diagnosing and clear it (`del(.reverted[$f])`, as in §13.2) only once ready to resume `"shadow"`.

### 13.5 What stays on Postgres until D2

D2 is the table drop. Until it is called, the following keep their Postgres dependency even after the steps above. Source
for each is plan 22 sections 16, 18, 20 and 23, and the manifests.

- **The api itself.** PostGraphile answers every GraphQL field except a served `entity` (R4), and a served `entity` still
  reads the reverse id map from Postgres (`api/src/geodb/idMap.ts`, migration 0116). The api, the response cache's SQL
  and the PG pool admission control all remain.
- **Every read whose serve switch in §13.2 (S1 to S6) is still off, and every read in the "no serve switch" list after that table.** The switches exist; none is on.
- **`ipfs_cache`, `atlas_checkpoints` and the edit blobs.** Home is object storage (B), a bucket and Secret decision that is
  held. `IPFS_CACHE_PG_WRITES=1` and `ATLAS_PG_WRITES=1` stay on; `IPFS_CACHE_BLOB_SHADOW_READ=0` and
  `ATLAS_CHECKPOINT_BLOB_SHADOW_READ=0` (live) stay off until B.
- **`entity_ranking_scores`, 48.9M rows (D5)**, and the SQL and plpgsql functions that read it
  (`refresh_entity_ranking_scores` is "partial", plan 22 section 23.3). `entity_type_ranking` and `entity_topic_ranking` wait for the
  collection 1 repair (J).
- **Rows with an open writer PR:** edit block meta (#1513), relation facets (#1493), fast-path execution (#1514, #1515, #1519),
  relation positions (`GEODB_RELATION_POSITIONS=0` live; moves need pending #1517, and relations that predate the flag need
  the seed Job, pending #1521).
- **`DATABASE_URL` holders:** 32 workloads at 11-12 early: 11 Deployments (api, delivery-worker, geodb-card-replay, geodb-feeder,
  hermes-ipfs-cache, hermes-pipeline, kg-indexer, notification-indexer, ranking-indexer, topology-indexer, vote-indexer), the
  search-indexer StatefulSet and 20 CronJobs. The feeder and card-replay hold it only for the membership shadow compare and
  the backfill mains (pending #1492 removes the feeder's). atlas uses `ATLAS_CHECKPOINT_DATABASE_URL`.
- **The job-lease Role** (`GEODB_JOB_LEASE=0` live on seven CronJobs) and the lease-fenced refreshes: needs the Role applied by Patrick.
- **CI that starts Postgres:** `api-integration-tests`, `api-unit-tests`, `atlas-e2e-tests` (plan 22 section 20.3).
- **Postgres itself, the snapshots and the backfill Jobs** (`pg-row-counts-job.yaml` and the rest): Postgres is the source
  for every backfill in §2 and for the 5 h rebuild path in §9, so it is not switched off until D2 and a restore drill.

What this section does not decide: the date, the soak lengths, whether W6 and W7 go on the same day as W1 to W5, and
whether R4 happens before or after #1520's shadows have their 24 h.

## 14. Stage 6 rehearsal: kill test and serve outage drill (gates 3 and 4)

**Rehearsal-ready, not runnable.** Both gates need hermes-pipeline to write into geo-db next to the feeder (dual write). That
direct writer does not exist yet, so there is nothing to kill and nothing to catch up. Until it lands, the script below only
prints the plan; `--execute` is refused. Source: the stage 6 design note (gates 3 and 4 in its section "Evidence still needed").

Where to run them: a rehearsal node, which is the Mac Pro or the Mac mini Colima VM, never the live replica. The script refuses a
node address that names the live service (`geodb`, `geodb-0`, `geodb-feeder`, anything ending `.svc` or `.svc.cluster.local`);
`GEODB_LIVE_HOSTS` adds more names or IPs to refuse. It runs no `kubectl` and reads no secret.

```
geodb/rehearse-intent-gates.sh --node 192.168.1.75:7447 --gate all --dry-run
geodb/test-rehearse-intent-gates.sh        # offline; includes the refuse-live cases
```

**Gate 3, kill test.** SIGKILL hermes at each point, restart it, wait for catch-up, run the pass check. Three runs per point.

| Point | Kill | Pass |
| -- | -- | -- |
| K1 | after the Kafka ack, before the geo-db apply | the edit is applied once, duplicate count 0 for it |
| K2 | mid-chunk | the chunk is re-sent whole, applied plus duplicate equals its statement count, no `ConflictingStatementBody` |
| K3 | after the apply, before either cursor write | the replayed chunk is all duplicate, cards unchanged, both cursors advance |
| K4 | between the two cursor writes | restart resumes from the older cursor, ends with both cursors equal |

Every point also needs: card count and bytes equal to the feeder-built store, no entity with two rows for one version, and no growth
in `geodb_feeder_dead_letters_total`.

**Gate 4, serve outage drill.** Stop serve on the rehearsal node for 30 s (D1) and for 4 h (D2) while blocks stream. Pass: Kafka lag
and the `meta` block key keep moving, the hermes queue stays inside its bound with no drop, catch-up by rewind (section 13,
`geodb/kafka-rewind.sh`) completes with the geo-db position equal to the Kafka head, and cards match afterwards.

Precondition before either gate is run: the dual-write path is merged and enabled on the rehearsal node only.
