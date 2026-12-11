# Kubernetes Monitoring Stack

Prometheus + Grafana for cluster-wide monitoring.

## Components

- **Prometheus** - Scrapes and stores metrics
- **Grafana** - Visualization dashboards
- **Alertmanager** - Alert routing
- **node-exporter** - Host metrics (CPU, memory, disk per node)
- **kube-state-metrics** - Kubernetes object state

## Deploy

```bash
# Create namespace first
kubectl apply -f monitoring/k8s/namespace.yaml

# Apply the stack (CRDs must be applied first, may need to run twice)
kubectl apply -f monitoring/k8s/prometheus-stack.yaml --server-side

# If you get errors about CRDs not existing, wait a moment and re-run
kubectl apply -f monitoring/k8s/prometheus-stack.yaml --server-side

# Scrape ingress-nginx request metrics + API ingress recording rules
kubectl apply -f monitoring/k8s/ingress-nginx-metrics.yaml
kubectl apply -f monitoring/k8s/api-ingress-rules.yaml
```

For the live cluster (`do-nyc2-geo-testnet-k8s`, Cilium Gateway, namespace
`gaia`) follow [`k8s/v2/README.md`](k8s/v2/README.md) instead, including its
Dashboards section.

## Access Grafana

```bash
# Port forward to access locally
kubectl port-forward svc/kube-prometheus-stack-grafana 3000:80 -n monitoring

# Open http://localhost:3000
```

**Credentials:**
- Username: `admin`
- Password lives in the `kube-prometheus-stack-grafana` Secret (managed manually — the chart no longer renders it, see `values.yaml` `grafana.admin.existingSecret`).

Retrieve:
```bash
kubectl -n monitoring get secret kube-prometheus-stack-grafana \
  -o jsonpath="{.data.admin-password}" | base64 -d && echo
```

Create on a fresh cluster (Grafana pod CrashLoops until this exists):
```bash
PW=$(openssl rand -base64 24)
kubectl -n monitoring create secret generic kube-prometheus-stack-grafana \
  --from-literal=admin-user=admin \
  --from-literal=admin-password="$PW"
echo "save to password manager: $PW"
```

Rotate:
```bash
PW=$(openssl rand -base64 24)
kubectl -n monitoring patch secret kube-prometheus-stack-grafana --type=json \
  -p="[{\"op\":\"replace\",\"path\":\"/data/admin-password\",\"value\":\"$(printf %s "$PW" | base64)\"}]"
kubectl -n monitoring rollout restart deployment/kube-prometheus-stack-grafana
echo "save to password manager: $PW"
```

## Access Prometheus UI

```bash
kubectl port-forward svc/kube-prometheus-stack-prometheus 9090:9090 -n monitoring
# Open http://localhost:9090
```

## Querying Prometheus safely

The monitoring Prometheus (`prometheus-kube-prometheus-stack-prometheus-0`, namespace `monitoring`) is a single pod
with no spare capacity. On 2026-12-09 it was OOMKilled twice (00:38:22Z and 00:59:22Z) by ad-hoc back-tests: first six,
then two parallel 24 h range queries at 60 s step of `histogram_quantile(0.99, ... rate(...[1h]))` over
`gaia_api_gateway_shadow_geodb_seconds_bucket`. That histogram multiplies scope x field x `le` x pod series, and each
range step evaluates a 1 h `rate` over all of them. The pod restarted within about a minute each time, but while it was
down every query failed with `no endpoints available for service kube-prometheus-stack-prometheus:9090` and no alert
rule could evaluate.

Rules:

- **One query at a time.** Never run range queries in parallel, from a script or by hand. Wait for the response before
  sending the next.
- **Step of at least 600 s for any range over 6 h.** 60 s steps are only for ranges of an hour or two.
- **Never `histogram_quantile(rate(...[1h]))` over a 24 h range at 60 s step on the shadow histograms**
  (`gaia_api_gateway_shadow_geodb_seconds_bucket`, `gaia_api_gateway_shadow_postgres_seconds_bucket`,
  `gaia_api_gateway_shadow_stage_seconds_bucket`). Split long ranges into per-day chunks, run them serially at
  step 600, and aggregate away `scope`, `shape` and `pod` with `sum by (field, le)` before the quantile.
- **Prefer the recording rules.** `gaia:gateway_shadow_geodb_p99_seconds:1h`,
  `gaia:gateway_shadow_postgres_p99_seconds:1h` and `gaia:gateway_shadow_p99_ratio:1h` (defined in
  `monitoring/k8s/v2/geodb-gateway-scorecard-alerts.yaml`) already hold the per-field 1 h p99; reading them costs one
  sample per series per step. The same file records `gaia:gateway_shadow_compared:rate1h`,
  `gaia:gateway_shadow_mismatch_ratio:rate1h` and `gaia:gateway_shadow_failed_ratio:rate1h`. Only compute from raw
  buckets when no rule covers the question (for example per-scope p99), and then over a short range.
- **Use the apiserver proxy, not `port-forward`** (which drops and returns `Unauthorized` intermittently):

  ```bash
  kubectl --context=do-nyc2-geo-testnet-k8s get --raw \
    "/api/v1/namespaces/monitoring/services/kube-prometheus-stack-prometheus:9090/proxy/api/v1/query_range?query=<urlencoded>&start=<unix>&end=<unix>&step=600"
  ```

  `kubectl get --raw` can itself return `Unauthorized` or time out; retry two or three times before concluding access
  is broken.

After any heavy query, check the pod was not killed:

```bash
kubectl --context=do-nyc2-geo-testnet-k8s -n monitoring get pod prometheus-kube-prometheus-stack-prometheus-0 \
  -o jsonpath='{.status.containerStatuses[?(@.name=="prometheus")].restartCount}{"\n"}{.status.containerStatuses[?(@.name=="prometheus")].lastState}{"\n"}'
```

A `restartCount` that rose, or `lastState.terminated.reason: OOMKilled`, means your query did it: stop, do not retry
it, and report the time so alert gaps can be explained.

## Updating

To update the stack, modify `values.yaml` and regenerate:

```bash
helm template kube-prometheus-stack prometheus-community/kube-prometheus-stack \
  --version 81.2.2 \
  --namespace monitoring \
  --include-crds \
  -f monitoring/values.yaml \
  > monitoring/k8s/prometheus-stack.yaml

kubectl apply -f monitoring/k8s/prometheus-stack.yaml --server-side
```

Last rendered with helm `v4.3.0` and chart `kube-prometheus-stack@81.2.2`; use the same versions to keep diffs minimal.

## Values

See `values.yaml` for configuration options:
- Grafana ingress (currently disabled)
- Prometheus retention (10 days, capped at 16GB)
- Resource limits
- Prometheus persistent storage (20Gi PVC)
- Alertmanager routes: `monitoring/k8s/v2/tests/alertmanager-routes.sh` (part of `run.sh`, needs `amtool`, and `alertmanager` for the inhibit checks) checks with `amtool config routes test` that warning alerts reach `slack`, `*-staging` namespaces and `staging.*` topics reach `slack-staging`, and Watchdog goes to `null`

## What Gets Monitored

Out of the box:
- Node CPU, memory, disk, network
- Pod resource usage
- Container restarts
- Kubernetes API server
- Deployment/StatefulSet status

Pre-built Grafana dashboards are included for all of the above.

## Search shadow latency: read vs compare

`gaia_api_gateway_shadow_geodb_seconds{field="search"}` is the whole sampled shadow run: the geo-db read plus the
api's own comparison. It cannot say which side got slower. `gaia_api_gateway_shadow_stage_seconds{field,stage,scope}`
(histogram, same buckets, `field` is `search` or `searchConnection`) splits it:

- `stage="read"`: every wait on geo-db in the run (Space lookup, lexical search, card read), a failed or timed-out read included.
- `stage="compare"`: the api's own work (parsing PostGraphile's answer, extracting and comparing the ranked lists). Observed only for runs that reach the comparison.

Per-stage p50: `histogram_quantile(0.5, sum by (le, stage) (rate(gaia_api_gateway_shadow_stage_seconds_bucket{field="search"}[15m])))`.
Both stages stretch when the api is CPU saturated (the read includes event-loop wait), so read it next to api CPU and
geo-db's own server-side latency. The existing `shadow_geodb_seconds` series keeps its buckets.
`gaia_api_gateway_shadow_stage_seconds{field,stage="geodb_read",scope}` is the read-only series for every field (the pool's read wall time, no comparison); compare it with `shadow_postgres_seconds` for the p99 within 2x bar.

## Shadow read scope: one vs every

`gaia_api_gateway_shadow_failed_total` also carries `error_code`, a closed set naming the kind of GeoDbError behind a
failed shadow (`none`, `poison_request`, `refused`, `resource_exhausted_over_limit` (a permanent cap refusal, requested above limit),
`start_failed`, `framing`, `malformed`, `closed`, `worker_exit`,
`circuit_open`, `space_map`, `other_client`; `backing_off` is never counted failed). Never message text. `none` is always
rendered; other codes appear once seen. Always `sum by (field, reason)`.

`gaia_api_gateway_shadow_geodb_seconds` and `gaia_api_gateway_shadow_failed_total` carry `scope="one"|"every"`. `every`
means some geo-db read of that shadow named no Space and covered every loaded Space (entity with no row Space, an
ordered page with no Space filter, the cross-space names read, a backlink, count or facet read with no Space argument);
`one` is everything else, including reads of several named Spaces. The search shadows do not note a scope yet, so
they read `one`. Anything that did not group by `scope` must `sum by (field, le)` / `sum by (field, reason)` (every
query in this repo and the work-queue scorecard already does); a selector without a `sum` now returns two series.

`entitiesConnection` only: `gaia_api_gateway_shadow_failed_total` and `gaia_api_gateway_shadow_stage_seconds{stage="read"}` also
carry `shape`, the same argument shape as `gaia_api_gateway_shadow_unsupported_shape_total` (names and filter keys, never
a value; at most 40 distinct per process, then `other`, counted apart from the unsupported-shape budget). A timeout flood
is attributed with `sum by (shape) (increase(gaia_api_gateway_shadow_failed_total{field="entitiesConnection",reason="timeout"}[1h]))`.
The stage time is the whole sampled run (geo-db read plus comparison), a timed-out read included. Existing `sum by (field, ...)`
queries are unchanged; shaped series are only rendered once seen.
Per-scope p99: `histogram_quantile(0.99, sum by (le, scope) (rate(gaia_api_gateway_shadow_geodb_seconds_bucket{field="entity"}[1h])))`.

## Shadow stage, read-budget and feeder-lag series

The `geodb-gateway-shadow` dashboard has a row for `gaia_api_gateway_shadow_stage_seconds{field,stage,scope,shape}`
(p50/p99 and mean; `shape` is `card` or `full` on `space` and `spaces` only, so sum without it elsewhere; on those two fields a series with no `shape`, from api pods older than gaia#2423, is shown as `shape="unlabelled"` and disappears once every api pod runs the post-#2423 image),
`gaia_api_gateway_shadow_would_be_read_budget_total{field,site}` (shadow reads geo-db refused for size; created on the
first refusal, so absent until one happens) and `gaia_api_gateway_shadow_feeder_lag_would_uncompare_total{field}` /
`gaia_api_gateway_spaces_shadow_feeder_lag_would_uncompare_total{field}` (mismatches an observe-only feeder-lag guard
would forgive) next to the mismatch rate. No alert reads them.

`GEODB_ENTITY_FEEDER_LAG_ENFORCE` (api env, entity shadow only, default off; only the value `on` enables it, unset, empty
or anything else is off) is the switch behind the `entity` series: off, a mismatch the feeder lag explains stays a
`mismatch` and `gaia_api_gateway_shadow_feeder_lag_would_uncompare_total{field="entity"}` counts it; on, the same diff is
counted `gaia_api_gateway_shadow_uncompared_total{field="entity",reason="feeder_lag"}` instead (a statement only
geo-db holds stays a mismatch). Shadow accounting only: no read or serve path changes. It is not set in any manifest, and
must not be set without a lead/Patrick call; watch the would_uncompare rate first.

## Search overlap, result-count and type-filter series

The `geodb-search-quality` dashboard has a row for the rank 4-20 misses: `gaia_api_gateway_shadow_search_overlap_total{field,origin,kind,bucket}`
(`kind` is `top10` or `recall_top20`; buckets `0`, `1-49`, `50-99`, `100` percent of PostGraphile's top ten found in geo-db's top ten or twenty),
`gaia_api_gateway_shadow_search_results_total{field,origin,source,bucket}` (result-count buckets for `postgres` and `geodb`) and
`gaia_api_gateway_shadow_search_type_filter_total{field,origin,scope,result}` (`applied`, `unavailable`, `error`; `scope` is `every`, `listed` or `space`, the Spaces the card read covered), with per-read histograms `gaia_api_gateway_shadow_search_type_filter_seconds{...}` and `gaia_api_gateway_shadow_search_type_filter_hits{...}` (ids asked for) on the same labels. The share panels
divide by the per-origin or per-source total over the dashboard range. No alert reads them.

## Consumer position series

`geodb_consumer_position_writes_total{consumer}`, `geodb_consumer_position_write_errors_total{consumer}` and
`geodb_consumer_position_shadow_total{consumer,outcome}` come from the indexer's own metrics endpoint (today
`job="ranking-indexer"`, `consumer="ranking"`), not from geo-db serve. `outcome` is `caught_up`, `behind`,
`inconclusive`, `start` or `failed`; the write-error series does not exist until the first error. The
`GeodbConsumerPositionWriteErrors` alert (`k8s/v2/geodb-consumer-position-alerts.yaml`) fires when errors
increase and no write succeeds for 15m; the `geodb-gateway-shadow` dashboard has a "Consumer position shadow" row.

## Alerts that legitimately return no data

Audited against live Prometheus on 2026-11-30. Every alert expr in `k8s/v2/*.yaml` references a series
that exists, except the entries below. Re-run the check after changing a Gateway, a scrape or a metric name:
query `count({__name__="<series>"})` for each series an expr uses (an empty result means an alert that can
never fire), and read `GET /api/v1/rules` for what is actually loaded.

Sparse by design (nothing to report until the event happens, so an empty series is healthy):

| alert(s) | series | why it is empty |
|---|---|---|
| `GeoDbOutboxMirrorErrors`, `GeoDbOutboxMirrorDropped`, `GeoDbOutboxMirrorBacklogDropped` | `geodb_outbox_mirror_errors_total`, `..._dropped_total`, `..._backlog_dropped_total`, `..._backlog_expired_total` | error counters in `geodb-outbox` created on the first error (`metrics::counter!` at the failure site) |
| `GeoDbSnapshotJobFailed` | `kube_job_failed` | kube-state-metrics emits it only for a Job that carries a Failed condition |
| `GeoDbDerivedImageNotUsed` | `geodb_derived_image_outcome` | only listed when the derived image is not in use (`outcome!~"loaded\|off\|absent"`) |
| `GatewayServeFallbackHigh`, `GatewayServeLatencyHigh`, `GatewayReadSourceAutoReverted` | `gaia_api_gateway_served_total`, `..._serve_fallback_total`, `..._serve_seconds_*`, `..._read_source_reverted` | rendered per field only once a field is in mode `on` (`api/src/gateway/serveMetrics.ts`, `readSourceSwitch.ts`); every field is `shadow` today (no read cutover) |
| `GeoDbApiServeFallbackHigh`, `GeoDbRankedReadsServeFallbackHigh`, `GeoDbSearchIndexerServeFallbackHigh`, `GeoDbDeliveryWorkerLeaseLost` | `gaia_api_geodb_serve_*`, `gaia_api_ranked_read_serve_*`, `search_indexer_geodb_serve_*`, `delivery_worker_geodb_acks_total` | emitted only when the matching `*_SERVE` / `DELIVERY_WORKER_CLAIM_SOURCE` flag is set; all are off |

Rules that are deliberately not loaded:

| rule | why |
|---|---|
| `geodb:feeder_behind_seconds`, `GeoDbBehindPostgres`, `GeoDbBehindPostgresCritical` (`k8s/v2/geodb-freshness-alerts.yaml`) | its header says it is not applied to the cluster; applying it is a separate manual step, so there is no `geodb-freshness` PrometheusRule live |
| everything in `k8s/api-ingress-rules.yaml`, `k8s/gaia-v2-ingress-rules.yaml` | the old cluster's nginx-ingress copies; `nginx_ingress_controller_*` does not exist here (see `k8s/v2/README.md`, "Deliberately not ported") |

Fixed 2026-11-30: `ApiHpaMaxedWithHighP99` and `Api5xxRateHigh` read `api:gateway_*`, which were empty because
the API moved from Cilium's Gateway to Envoy Gateway and nothing scraped the new proxies (see
`k8s/v2/gateway-metrics.yaml`, `k8s/v2/tests/gateway-metrics.test.yaml`).
