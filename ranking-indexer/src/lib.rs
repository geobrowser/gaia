//! ranking-indexer: consumes `knowledge.edits` and `space.membership`,
//! maintains the private `ranks` working schema (including its own view of
//! space membership), and projects aggregated `RANK_POSITION` relations back
//! into the public graph.

pub mod account_exclusions_compute;
pub mod account_exclusions_mirror;
pub mod account_vote_weight;
pub mod account_weights_compute;
pub mod account_weights_mirror;
pub mod agenda_listings_compute;
pub mod agenda_listings_mirror;
pub mod agenda_rescore_compute;
pub mod anchor_select;
pub mod claim_overlap;
pub mod clickhouse;
pub mod consumer;
pub mod debate_watch_compute;
pub mod dedup;
pub mod derived_mirror;
pub mod detect;
pub mod eligibility;
pub mod entity_ranking_score_compute;
pub mod entity_scores_mirror;
pub mod entity_topic_ranking_reconcile;
pub mod error;
pub mod external_interest_mirror;
pub mod featured_topic_claims;
pub mod feed_composition;
pub mod feed_composition_mirror;
pub mod feed_signal_runs_mirror;
pub mod feed_signals;
pub mod feed_signals_compute;
pub mod feed_signals_mirror;
pub mod feed_user_seen_mirror;
pub mod job_lease;
pub mod job_metrics;
pub mod lease;
pub mod membership;
pub mod metrics;
pub mod models;
pub mod not_interested;
pub mod pg_bin_writes;
pub mod position;
pub mod primer_claims_mirror;
pub mod primer_mirror;
pub mod primer_stats;
pub mod private_snapshot;
pub mod publish;
pub mod ranking_config;
pub mod ranking_places_compute;
pub mod ranking_property;
pub mod ranks_reads_shadow;
pub mod recompute;
pub mod refresh_state;
pub mod scoring;
pub mod scoring_reference;
pub mod sql_helpers;
pub mod stance_graph;
pub mod stance_map;
pub mod state_mirror;
pub mod storage;
pub mod topic_cooccurrence_compute;
pub mod topic_cooccurrence_mirror;
pub mod topic_interest;
pub mod topic_ranking_compute;
pub mod topic_ranking_mirror;
pub mod topic_suggestions_compute;
pub mod topic_suggestions_mirror;
pub mod type_ranking_mirror;
pub mod user_interest;
pub mod user_interest_shadow;
pub mod user_topic_signals_mirror;
pub mod user_topic_signals_reconcile;
pub mod verify_blocks;
pub mod wallet_hash;

#[cfg(test)]
mod pg_bin_writes_off_tests;
#[cfg(test)]
mod pg_writes_off_tests;
