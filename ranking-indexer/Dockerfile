FROM rust:1.94-bookworm as builder

# Install build dependencies for rdkafka and protobuf
RUN apt-get update && \
    apt-get install -y \
    cmake \
    libclang-dev \
    libssl-dev \
    pkg-config \
    protobuf-compiler \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy only required crates (no workspace Cargo.toml - build standalone)
COPY hermes-schema ./hermes-schema
COPY hermes-instrumentation ./hermes-instrumentation
COPY hermes-kafka ./hermes-kafka
COPY geodb-cursor ./geodb-cursor
COPY indexer_utils ./indexer_utils
COPY sdk ./sdk
# Only a dev-dependency (tests/delete_entity_ranks.rs), but cargo resolves the path
# to read the manifest even for a release build, so it must be present.
COPY kg-indexer ./kg-indexer
COPY ranking-indexer ./ranking-indexer

# Build from the crate directory (standalone, not as workspace member)
# Pin dependency versions to the workspace lockfile. Without it every image
# build re-resolves crates from scratch and drifts with crates.io (e.g.
# sentry-types 0.46.2 vs time 0.3.48 broke all Rust image builds, 2026-06-12).
COPY Cargo.lock ./ranking-indexer/Cargo.lock

WORKDIR /app/ranking-indexer
ENV SQLX_OFFLINE=true
RUN cargo build --release

FROM debian:bookworm-slim

RUN apt-get update && \
    apt-get install -y ca-certificates libssl3 && \
    rm -rf /var/lib/apt/lists/*

COPY --from=builder /app/ranking-indexer/target/release/ranking-indexer /usr/local/bin/ranking-indexer
COPY --from=builder /app/ranking-indexer/target/release/backfill_blocks /usr/local/bin/backfill_blocks
COPY --from=builder /app/ranking-indexer/target/release/rolling_sweep /usr/local/bin/rolling_sweep
COPY --from=builder /app/ranking-indexer/target/release/feed_composition_sample /usr/local/bin/feed_composition_sample
COPY --from=builder /app/ranking-indexer/target/release/topic_suggestions_refresh /usr/local/bin/topic_suggestions_refresh
COPY --from=builder /app/ranking-indexer/target/release/account_weights_refresh /usr/local/bin/account_weights_refresh
COPY --from=builder /app/ranking-indexer/target/release/topic_ranking_reconcile /usr/local/bin/topic_ranking_reconcile
COPY --from=builder /app/ranking-indexer/target/release/topic_interest /usr/local/bin/topic_interest
COPY --from=builder /app/ranking-indexer/target/release/ranking_scores_backfill /usr/local/bin/ranking_scores_backfill
COPY --from=builder /app/ranking-indexer/target/release/account_exclusions_sync /usr/local/bin/account_exclusions_sync
COPY --from=builder /app/ranking-indexer/target/release/primer_claims_refresh /usr/local/bin/primer_claims_refresh
COPY --from=builder /app/ranking-indexer/target/release/not_interested_sync /usr/local/bin/not_interested_sync
COPY --from=builder /app/ranking-indexer/target/release/stance_map_shadow /usr/local/bin/stance_map_shadow
COPY --from=builder /app/ranking-indexer/target/release/feed_signals_sync /usr/local/bin/feed_signals_sync
COPY --from=builder /app/ranking-indexer/target/release/agenda_listings_refresh /usr/local/bin/agenda_listings_refresh
COPY --from=builder /app/ranking-indexer/target/release/private_mirror_snapshot /usr/local/bin/private_mirror_snapshot
COPY --from=builder /app/ranking-indexer/target/release/user_topic_signals_reconcile /usr/local/bin/user_topic_signals_reconcile
COPY --from=builder /app/ranking-indexer/target/release/entity_topic_ranking_reconcile /usr/local/bin/entity_topic_ranking_reconcile

CMD ["ranking-indexer"]
