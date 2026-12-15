# geo-db Cutover Scorecard Legend

Reference for reading the geo-db read-cutover scorecard produced by `tools/cutover_scorecard.py` (in `geo-db`) and the companion Prometheus recording rules in `monitoring/k8s/v2/`.

## 1. Cell Letters (`R`, `N`, `C`, `L`, `Z`) and Status Symbols (`P`, `F`, `?`, `I`)

Each row in the main scorecard table carries a five-slot **`R N C L Z`** cell summarizing the five cutover criteria in that order.

### Status Symbols Printed Inside `R N C L Z`

| Symbol | Meaning | Effect on verdict |
|---|---|---|
| `P` | **Pass** — criterion was measured and met its bar | Required in all five slots for `READY` / `GO` |
| `F` | **Fail** — criterion was measured and violated its bar | Forces `NOT READY (<letters>)` / `HOLD` |
| `?` | **Unknown** — criterion could not be measured (no data, missing series, incomplete refusal breakdown, or `UNREADABLE` field) | Never treated as a pass; forces `UNPROVEN` / `DEFER` (or `UNREADABLE` / `NO DATA`) |
| `I` | **Insufficient-N** (`L` only) — p99 ratio exists, but fewer than 30 shadow latency observations (`MIN_LAT_N = 30`) exist in `--lat-window` | Forces `INSUFFICIENT-N` / `HOLD` (or `DEFER` until traffic accumulates) |

> For gateway fields backed by a serve wire op, the `Z` slot prints `per wire op, see Z per wire op table` instead of a single letter; `gateway.metas` does the same, with its row being `derived_scan` (script line 638 prints it for any row that has an op; the old `n/a, no serve wire op` text is gone). The underlying `Z` status still participates in the row's verdict.

### The Five Criteria

| Letter | Name | Prometheus Metric Source(s) | Pass Bar | Window |
|---|---|---|---|---|
| `R` | **Mismatch rate** | Per-row shadow counter (gateway: `gaia_api_gateway_shadow_total{field="<f>"}`; entity cards: `gaia_api_geodb_card_shadow_total`; other shadow families in `tools/cutover_scorecard.py` `build_specs()`) | `mismatch / (match + mismatch) < 0.1%` (`--max-rate`, default `0.001`, strict `<`) | `--long` (default `7d`; cutover read uses `48h`) |
| `N` | **Named mismatches** | Per-field/family mismatch reason counters (gateway: `gaia_api_gateway_shadow_mismatch_total{field="<f>",part}`; ranking/account/feed `*_shadow_mismatch_total`), or the row's grouping label (`by`) / distinct `result` classes (e.g., entity cards `only_postgres`, `only_geodb`, `both`) | `mismatch == 0`, **or** every mismatch carries a named reason/class; a bare count (`none carried`) fails | `--long` |
| `C` | **Comparison volume** | Same shadow counter as `R`, counting `match + mismatch` (excluding `failed` and `unsupported`/`unsupported_selection`). For `search` and `searchConnection`, reads `gaia_api_gateway_shadow_search_judged_total{field="<f>",origin="organic"}`. | `compared >= 10,000` (`--min-compared`, default `10000`) | `--long` |
| `L` | **Latency parity (p99)** | **Gateway fields:** `gaia_api_gateway_shadow_geodb_seconds_{bucket,count}{field="<f>"}` vs `gaia_api_gateway_shadow_postgres_seconds_bucket{field="<f>"}`.<br>**Entity cards:** `gaia_api_geodb_card_read_seconds_bucket{outcome="ok"}` vs `gaia_api_postgres_card_read_seconds_bucket{outcome="ok"}` (falls back, labeled `fallback:`, to `gaia_api_geodb_read_seconds_bucket` while the card-only series is absent). | `geo-db p99 / Postgres p99 <= 2.0x` **and** `n >= 30` (`MIN_LAT_N`) for gateway fields | Gateway: `--lat-window` (default `48h`).<br>Entity cards: `--short` (default `24h`). |
| `Z` | **Zero failing geo-db refusals** | `geodb_requests_refused_total{class="live"}`, `geodb_requests_refused_by_code_total{class="live",op,code}`, `geodb_requests_finished_total{class="live"}`; diagnostic breakdown: `geodb_requests_refused_by_reason_total{reason}` | Fleet live refusals `== 0` over `--long`, **or** per-op breakdown is complete and the row's wire op has zero failing codes over the bar window (see §2) | Gate: bar window (`--window`, else `--short`).<br>Context & completeness: `--long`. |

### Criterion-Specific Rules and Edge Cases

- **`R` denominator:** Always `compared = match + mismatch`. Results classified as `failed`, `unsupported` / `unsupported_selection`, `refused_busy`, or empty-pair outcomes are excluded from `compared`.
- **`C` raw-count exception (`entitiesOrderedByPropertyConnection`):** In `tools/cutover_scorecard.py` (`RAW_C_BAR_FIELDS`), `entitiesOrderedByPropertyConnection` evaluates `C` against the **raw** (un-excluded) `--long` comparison count while `R` still uses the roll-excluded count. The table prints `<clean> (raw <raw>)`.
- **`L` query shape:**
  - Gateway fields use `histogram_quantile(0.99, sum by (le)(increase(<metric>_bucket{field="<f>"}[<lat_window>])))` and `n = sum(increase(gaia_api_gateway_shadow_geodb_seconds_count{field="<f>"}[<lat_window>]))`. Because `shadow_geodb_seconds` covers the full sampled shadow run (geo-db read plus comparison), the ratio is a slight overestimate of read-only latency.
  - **Serve-only series:** `gaia_api_gateway_shadow_stage_seconds_{bucket,count}{field="<f>",stage="geodb_read"}` (same buckets; `scope` label, no `shape`) is the geo-db wait alone: the union of the shadow's pool reads (parallel reads count once), or the one served read for fields that already time it. Use it in place of `shadow_geodb_seconds` for `L` where it has observations; a run with no timed read adds none, so check `_count` before trusting it. The existing series is unchanged. The scorecard dashboard shows both ratios ("p99 ratio" and "read-only p99 ratio").
  - Entity cards use `histogram_quantile(0.99, sum by (le)(rate(<metric>_bucket{outcome="ok"}[<short>])))`.
  - Shadow rows without a configured latency histogram leave `L` as `?`.

---

## 2. `Z` Refusal Rules (Per Wire Op) and Per-Field Shadow Failure Rate

`Z` is a property of the **serve wire op**, not an individual GraphQL field:

- `execute_query`: every gateway read field except `metas` arrives at geo-db as this op, and the script lists all of them (including `search` and `searchConnection`) in this row's "gateway fields behind it" cell (`tools/cutover_scorecard.py` lines 121, 681, 730 in geo-db at `origin/final` b17291e834).
- `derived_scan`: `gateway.metas` is served from derived collection 10 (cursors) with one `reader.scan` (`api/src/gateway/metasServe.ts:98`), so its `Z` is this op's row, not `n/a` (script line 121, `op=METAS_OP`). Landed in geo-db as a9e3e0423d (originally 5d084ee178).
- Entity cards: no wire op, so no by-op row. The card row's `Z` is the gateway-field rule: `gaia_api_geodb_card_shadow_total{result="failed"}` over all card shadow results, `failed% < 1.0%` (`FAILED_BAR`) passes, at or above fails (`?` with nothing compared). The row still prints the raw failed count and the `gaia_api_geodb_card_shadow_failed_total{reason}` breakdown.
- `derived_get`: the per-row derived read. The gateway caller is the search tie-key score read, `reader.get` on `global_scores` (collection 2) and `local_scores` (collection 3) in `api/src/gateway/searchTieKeys.ts:103` and `:151-152`, behind `search` and `searchConnection`; the row's fields cell is `search, searchConnection (tie-key score reads)`. Landed in geo-db as 4d09cce0f0 (originally 07fe40a49b).
- `lexical_search`: the search serve op. The script has no fields mapping for it (search rows use `GATEWAY_OP`, line 121), so it appears as a row only when it has refusals.

Always-present versus judged only when seen: `execute_query`, `derived_scan` and `derived_get` each always get a row, with a count of 0 and `Z` of `PASS` on a clean window (script lines 687-689, `ops.setdefault`), so a clean window reads `PASS`, not unmeasured; `Z` stays `?` only when `zero_refusals` cannot be known. Every other op, such as `lexical_search`, gets a row only if it occurs in `geodb_requests_refused_by_code_total` (the family prints only refusals seen).

### How `Z` Evaluates Refusal Codes

1. **Zero fleet refusals:** If `geodb_requests_refused_total{class="live"} == 0` over `--long`, `Z` is `P` (PASS).
2. **Client-correct codes (never fail `Z`):**
   - `NotFoundOrRestricted`
   - `VersionNotFound`
   - `MalformedRequest`
   - `CapabilityTokenExpired`
   These are printed in the `Z per wire op` table for visibility (`client-correct: ...`) without failing the op.
3. **Load shedding (`ResourceExhausted`):** Judged as a rate over the bar window (`--window`, else `--short`) against **all** live-class finished requests (`geodb_requests_finished_total{class="live"}`, fleet-wide because there is no per-op request counter):
   - `<= 0.1%` (`Z_SHED_BAR = 0.1`): passes (printed as `shed under bar`).
   - `> 0.1%` (or missing live-class denominator): fails closed (`F`).
   - If bar-window series are unavailable, falls back to failing at `>= 0.5` over `--long`.
4. **All other refusal codes** (e.g., `DefiniteRefusal` or any unknown/new code): fail closed at `>= 0.5` (`> 0`) over the bar window (or `--long` if bar-window counts are absent).
5. **Completeness check:** `Z` only passes when the sum of `geodb_requests_refused_by_code_total{class="live"}` across ops matches `geodb_requests_refused_total{class="live"}` within `max(1.0, 0.01 * total)`. If the serve predates per-code counters or the breakdown is incomplete, `Z` stays `?` and a `(not by op)` row is appended.

### Per-Field Shadow Failure Report (`--verdict` and `z_report`)

Separately from serve-side `Z`, `tools/cutover_scorecard.py` prints a per-field shadow failure table reading `gaia_api_gateway_shadow_failed_total{field,reason}` over `gaia_api_gateway_shadow_total{field}` (window `--window`, default `--long`; optionally filtered by `--build <sha10>`):

- In `--verdict`, a non-search field is `HOLD` if `failed% >= 1.0%` (`FAILED_BAR = 1.0`) **or** `mismatch% >= 0.1%` (`MISMATCH_BAR = 0.1`, over total shadows), otherwise `PASS` (or `NO DATA` if `shadow == 0`).
- In the cutover packet summary, per-field `failed%` is reported alongside `R N C L Z` as informational context unless `--verdict` is used as a gate.
- Scoped exclusions (`--exclude-class FIELD:REASON@BUILD[~PATTERN]`, `--exclude-fixed-today`) and known data-gap flags (`--data-gap-class`, `--exclude-known-data-gaps` / `--flag-data-gaps`) subtract only the named, build-scoped classes from `--verdict` numerators and print explicit `EXCLUDED:` / `DATA GAP:` lines so nothing is silently hidden.

---

## 3. Search Bars (`compared 95`, `top1`, `degraded`, `judged`)

Ranked search fields (`search`, `searchConnection`) cannot be compared for exact equality, so they are evaluated on dedicated search shadow series (`gaia_api_gateway_shadow_search_*`) rather than `match`/`mismatch`:

| Bar | Metric Source | Pass Bar | Scope / Notes |
|---|---|---|---|
| **Organic judged volume** | `gaia_api_gateway_shadow_search_judged_total{field,origin="organic"}` | Main table `C`: `>= 10,000`<br>`--verdict` search table: `>= 1,000` (`--search-min-judged`) | Synthetic probe traffic (`origin="probe"`) is excluded from organic bars. |
| **Top-1 agreement (ID)** | `gaia_api_gateway_shadow_search_top1_total{field,origin="organic",result=~"same\|different"}` | `same / (same + different) >= 60%` (`--search-top1-bar`, default `60.0`) | `gaia_api_gateway_shadow_search_top1_name_total` (normalized name match, excluding `unresolved`) is printed beside it for context, never as a bar. Recording rule: `gaia:search_top1_ratio:rate1h` in `monitoring/k8s/v2/geodb-gateway-search-ratio-alerts.yaml`. |
| **Degraded share** | `gaia_api_gateway_shadow_search_judged_total{field,origin="organic",verdict}` | `degraded / judged <= 20%` (`--search-degraded-bar`, default `20.0`) | `ok_exact` counts as `ok`; degraded counts are broken down by `class` label. |
| **Search failed share** | `gaia_api_gateway_shadow_search_failed_total{field,origin="organic"}` | `failed / (judged + failed) < 1.0%` (`FAILED_BAR = 1.0`) | Applies even if other search bars are disabled. |
| **Compared 95%** | `gaia_api_gateway_shadow_search_total{outcome="compared"}` over `gaia_api_gateway_shadow_search_total + gaia_api_gateway_shadow_total` | `>= 95%` | Companion cutover bar and Prometheus recording rule `gaia:search_compared_ratio:rate1h` (`monitoring/k8s/v2/geodb-gateway-search-ratio-alerts.yaml`, alert `GatewaySearchComparedLow`). |
| **`searchConnection` probe row** | `gaia_api_gateway_shadow_search_{judged,failed}_total{field="searchConnection",origin="probe"}` | `probe failed == 0` (and non-zero probe samples) | When `searchConnection` has zero organic callers (`n=0`), the organic `top1` row is marked `NOT A GATE` rather than failing; probe origin checks the class split (`exact`, `fuzzy`, `ok`, `other`) and zero failures. |

---

## 4. Evaluation Windows (`--short`, `--long`, `--window`, `--lat-window`, `--at`)

| Flag | Default | What It Controls |
|---|---|---|
| `--short` | `24h` | Short-window comparison/mismatch columns, fleet `/graphql` request and refusal counts, entity-card `L` latency (`rate()[--short]`), `--logs` lookback, and default bar window for `Z` refusal gating when `--window` is unset. |
| `--long` | `7d` (cutover read: `48h`) | Primary evaluation window for `R`, `N`, `C`, mismatch reason series, fleet refusal totals and `Z` context/completeness checks, and default window for `z_report` and `--verdict` when `--window` is unset. |
| `--window` | `None` (valid: `24h`, `48h`, `7d`) | Overrides the bar window for `Z` refusal-code gating (`--window`, else `--short`), the per-field shadow failure table (`z_report`), and the `--verdict` tables (`--window`, else `--long`). |
| `--lat-window` | `48h` | Window for per-field gateway `L` p99 ratio and observation count `n` (`increase(..._bucket[--lat-window])`). |
| `--at` | `None` (wall-clock now) | UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`) passed as `&time=<epoch>` to Prometheus instant queries and used as the anchor for `--roll-exclude` segment math so past windows can be re-evaluated reproducibly. |

> Prometheus retention caps any window to the server's `startTime` (printed in the scorecard header).

---

## 5. Roll-Exclusion Rule (`roll-exclude-windows.txt`)

Passing `--roll-exclude <file>` drops planned deployment/restart intervals (rolls of `deploy/api`, `sts/geodb`, or `deploy/geodb-feeder`) from counter increases so short reconnect bursts do not mask steady-state quality.

- **File format:** One UTC interval per line: `<startZ> <endZ> <note>` using `YYYY-MM-DDTHH:MM:SSZ` (`start < end`). Blank lines and `#` comments are skipped.
- **Merging and segment math:** Overlapping or adjacent intervals are merged (`merge_ranges`). For each counter query (`sums()`), `[now - window_s, now]` is partitioned into kept sub-ranges outside the excluded intervals (`kept_segments`), and `sum by (...)(increase(metric[<seg_s>s] offset <off_s>s))` is summed across those kept segments. If no excluded interval intersects the window, the single plain `increase(metric[<window>])` query runs unchanged.
- **What is clipped:** All counter queries — shadow comparisons/mismatches (`R`, `N`, `C`), mismatch reason series, organic/probe search counters, fleet `/graphql` requests, and fleet refusal counters (`geodb_requests_refused_total`, `geodb_requests_refused_by_code_total`, `geodb_requests_finished_total`, keeping `Z` completeness consistent).
- **What is NOT clipped:**
  - Latency histograms (`L`, both gateway and entity cards) and `--forecast` projections.
  - Bar `C` for `entitiesOrderedByPropertyConnection` (evaluated on the raw `--long` count; `R` remains roll-excluded).
- **Header transparency:** The scorecard always prints the number of merged windows and exact minutes dropped from `--short`, `--long`, and `--window`.
- **Recording rules and dashboards stay raw:** Prometheus recording rules (`monitoring/k8s/v2/geodb-gateway-scorecard-alerts.yaml`, `geodb-gateway-search-ratio-alerts.yaml`) and Grafana dashboards (`geodb-gateway-scorecard-dashboard.yaml`) intentionally do not apply roll exclusions; see `geodb/RUNBOOK.md` ("Roll-excluded windows: scorecard, recording rules, and alert muting").

---

## 6. Verdict Mapping: `UNREADABLE` vs `GO` / `HOLD` / `DEFER`

| Scorecard Verdict (`tools/cutover_scorecard.py`) | Cutover Decision | Condition |
|---|---|---|
| **`READY`** (and `--verdict` **`PASS`**) | **`GO`** | All five criteria `R N C L Z` are `P` (pass). A conditional `GO` applies only when a known, fixed/isolated mismatch class is explicitly excluded by decision and all remaining criteria pass. |
| **`NOT READY (<failed>)`** (or `--verdict` **`HOLD`**) | **`HOLD`** (`NOT GO`) | One or more criteria in `R N C L Z` is `F` (fail), or `--verdict` fails `failed% >= 1.0%` / `mismatch% >= 0.1%` (or search fails `judged`, `top1`, `degraded`, or `failed`). |
| **`INSUFFICIENT-N (L n=<n> < 30)`** | **`HOLD` / `DEFER`** | No criterion failed, but `L` has `< 30` gateway shadow latency samples in `--lat-window`. Wait for more traffic before deciding. |
| **`UNPROVEN (? <unknown>)`** | **`DEFER`** (`NOT GO`) | No criterion failed, but at least one criterion is `?` (e.g., missing latency histogram, incomplete `Z` refusal breakdown, or uninstrumented metric). A `?` never counts as a pass. |
| **`NO DATA`** | **`DEFER`** (`NOT GO`) | `compared == 0` over `--long` (shadow is off, has no traffic, or emitted only unsupported/failed reads). |
| **`UNREADABLE`** | **`NOT GO (unreadable)`** | Field is structurally ineligible for `match`/`mismatch` comparison in `R` and `N` (both set to `?`):<br>- `gateway.search` and `gateway.searchConnection`: ranked lists judged by top-1 and overlap (`gaia_api_gateway_shadow_search_*`), never `match`/`mismatch`.<br>- `gateway.metas`: lives in derived collection 10 (cursors), served by `gaia` #1831. Despite being listed here, the scorecard script no longer marks it `UNREADABLE`: `gateway.metas` is a normal compare row, so `R` and `N` are read from its `gaia_api_gateway_shadow_total{field="metas"}` `match`/`mismatch` counters. Its `Z` cell is the `derived_scan` per-op row of the `Z` per wire op table (the serve reads collection 10 with one `DerivedScan`, `classOf` is `live` in geo-db `src/server/opcodes.zig`, so refusals appear as `geodb_requests_refused_by_code_total{class="live",op="derived_scan"}`).<br>  - What it compares: each Postgres `metas` row against derived collection 10 (`runMetas`: per-id `get`; `runMetasScan`: one `scan(10, "0", 64)`). Results emitted: `match`, `mismatch`, `unsupported_selection` (with a reason such as `no_geodb_home` or `not_mirrored`), `failed`; geo-db ahead of Postgres is counted uncompared (`mirror_newer`), not as a mismatch.<br>  - Mismatch parts (`gaia_api_gateway_shadow_mismatch_total{field="metas",part}`): only when `GEODB_METAS_SHADOW_COMPARE_V2=1` (code default off; on in `api/k8s/v2/api.yaml`). `meta_block_behind` (geo-db block behind Postgres), `meta_cursor_diff` (same block, different cursor), `meta_rows_extra` (geo-db holds a meta row Postgres does not), `meta_total_count` (row count or selected `totalCount` differs), `meta_order` (id order differs). The last three are serve-parity checks that run only on unfiltered scans of at most 8 rows.<br>  - What drives the counters: not clients (they send `metas` only beside `entitiesConnection`, which this shadow does not count). The sources are the timer sampler `GEODB_META_SHADOW` (`api/src/geodb/metaShadow.ts`, every `GEODB_META_SHADOW_INTERVAL_MS`, 120000 in the manifest) and, when `GATEWAY_PROBE` is on, the probe's `ProbeMetas` operation (`api/src/gateway/probe.ts`, every minute by default). The manifest currently sets `GATEWAY_PROBE=0`. |
| **`N/A (write mirror, nothing to cut over)`** | **N/A** | Write-only row (`outbox mirror (write-only)`, `geodb_outbox_mirror_entered_total`); not a read cutover target. |
