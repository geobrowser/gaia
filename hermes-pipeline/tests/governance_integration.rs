//! Integration tests for the governance pipeline, through the public `transform`.
//!
//! PROPOSAL_CREATED + PROPOSAL_SETTINGS_SELECTED are squashed into one HermesProposalCreated. The helpers
//! below build the raw `Action`s the relay emits (ABI-encoded data, proposal id in the first 16 topic bytes).

use std::collections::HashMap;

use ethabi::{Token, ethereum_types::U256};
use hermes_pipeline::BlockMetadata;
use hermes_pipeline::pipelines::governance::transform;
use hermes_relay::{Action, actions};
use hermes_schema::pb::governance::{ProposalVoteOption, VotingMode};

const PROPOSAL: [u8; 16] = [0xAB; 16];

fn meta(block_number: u64) -> BlockMetadata {
    BlockMetadata {
        cursor: format!("cursor-{block_number}"),
        block_number,
        timestamp: "1234567890".to_string(),
    }
}

fn topic(proposal_id: [u8; 16]) -> Vec<u8> {
    proposal_id.iter().copied().chain([0; 16]).collect()
}

fn created(proposal_id: [u8; 16], proposer: u8, space: u8, voting_mode: u8) -> Action {
    let action_tuple = Token::Tuple(vec![
        Token::Address(ethabi::Address::zero()),
        Token::FixedBytes(vec![0u8; 16]),
        Token::Uint(U256::zero()),
        Token::Bytes(vec![]),
    ]);
    Action {
        from_id: vec![proposer; 16],
        to_id: vec![space; 16],
        action: actions::PROPOSAL_CREATED.to_vec(),
        topic: topic(proposal_id),
        data: ethabi::encode(&[
            Token::FixedBytes(proposal_id.to_vec()),
            Token::Uint(U256::from(voting_mode)),
            Token::Array(vec![action_tuple]),
        ]),
    }
}

/// V2 `ProposalParameters` order: votingMode, partial, universal, flat, quorum, startDate, lastDate, executeBy.
fn settings(proposal_id: [u8; 16], space: u8, voting_mode: u8, flat: u64, quorum: u64) -> Action {
    Action {
        from_id: vec![space; 16],
        to_id: vec![space; 16],
        action: actions::PROPOSAL_SETTINGS_SELECTED.to_vec(),
        topic: topic(proposal_id),
        data: ethabi::encode(&[
            Token::Uint(U256::from(voting_mode)),
            Token::Uint(U256::zero()),
            Token::Uint(U256::zero()),
            Token::Uint(U256::from(flat)),
            Token::Uint(U256::from(quorum)),
            Token::Uint(U256::from(1000u64)),
            Token::Uint(U256::from(2000u64)),
            Token::Uint(U256::zero()),
        ]),
    }
}

fn vote(proposal_id: [u8; 16], voter: u8, space: u8, option: u8) -> Action {
    let mut data = vec![0u8; 96];
    data[..16].copy_from_slice(&proposal_id);
    data[63] = 1; // proposal version
    data[95] = option;
    Action {
        from_id: vec![voter; 16],
        to_id: vec![space; 16],
        action: actions::PROPOSAL_VOTED.to_vec(),
        topic: topic(proposal_id),
        data,
    }
}

fn executed(proposal_id: [u8; 16], space: u8) -> Action {
    Action {
        from_id: vec![space; 16],
        to_id: vec![space; 16],
        action: actions::PROPOSAL_EXECUTED.to_vec(),
        topic: topic(proposal_id),
        data: vec![],
    }
}

#[test]
fn create_and_settings_squash_into_one_event_in_either_order() {
    for in_order in [true, false] {
        let mut block = vec![
            created(PROPOSAL, 1, 2, 1),
            settings(PROPOSAL, 2, 1, 50, 100),
        ];
        if !in_order {
            block.reverse();
        }
        let result = transform(&block, &meta(10), &HashMap::new()).unwrap();

        assert_eq!(
            result.total(),
            1,
            "one squashed event, nothing else (in_order={in_order})"
        );
        let event = &result.proposals_created[0];
        assert_eq!(event.proposal_id, PROPOSAL.to_vec());
        assert_eq!(event.proposer_id, vec![1; 16]);
        assert_eq!(event.space_id, vec![2; 16]);
        assert_eq!(event.voting_mode, VotingMode::Fast as i32);
        let s = event
            .settings
            .as_ref()
            .expect("a squashed event carries settings");
        assert_eq!((s.start_date, s.last_date), (1000, 2000));
        assert_eq!(s.flat_support_threshold, 50);
        assert_eq!(s.quorum, 100);
    }
}

#[test]
fn a_vote_and_the_execution_after_create_each_become_their_own_event() {
    // Block 10 creates the proposal; block 11 votes; block 12 executes.
    let created_block = transform(
        &[
            created(PROPOSAL, 1, 2, 1),
            settings(PROPOSAL, 2, 1, 50, 100),
        ],
        &meta(10),
        &HashMap::new(),
    )
    .unwrap();
    let voted_block = transform(&[vote(PROPOSAL, 7, 2, 1)], &meta(11), &HashMap::new()).unwrap();
    let executed_block = transform(&[executed(PROPOSAL, 2)], &meta(12), &HashMap::new()).unwrap();

    assert_eq!(created_block.proposals_created.len(), 1);
    assert_eq!(voted_block.total(), 1);
    let v = &voted_block.proposals_voted[0];
    assert_eq!(v.proposal_id, PROPOSAL.to_vec());
    assert_eq!(v.voter_id, vec![7; 16]);
    assert_eq!(v.space_id, vec![2; 16]);
    assert_eq!(v.vote, ProposalVoteOption::VoteOptionYes as i32);
    assert_eq!(v.meta.as_ref().unwrap().block_number, 11);

    assert_eq!(executed_block.total(), 1);
    let e = &executed_block.proposals_executed[0];
    assert_eq!(e.proposal_id, PROPOSAL.to_vec());
    assert_eq!(e.space_id, vec![2; 16]);
}

#[test]
fn a_vote_in_the_block_that_creates_the_proposal_does_not_disturb_the_squash() {
    let block = [
        created(PROPOSAL, 1, 2, 1),
        vote(PROPOSAL, 7, 2, 2),
        settings(PROPOSAL, 2, 1, 50, 100),
    ];
    let result = transform(&block, &meta(10), &HashMap::new()).unwrap();
    assert_eq!(result.proposals_created.len(), 1);
    assert_eq!(result.proposals_voted.len(), 1);
    assert_eq!(
        result.proposals_voted[0].vote,
        ProposalVoteOption::VoteOptionNo as i32
    );
    assert_eq!(result.total(), 2);
}

/// Pins today's behaviour: the pair squashes only within one block's actions. A created whose settings arrive in a
/// later block (or never) emits nothing; the late settings alone come out as a settings update, never as a created
/// event, so the proposal itself is not revived.
#[test]
fn a_created_with_no_settings_in_its_block_is_discarded_and_late_settings_do_not_create_it() {
    let first = transform(&[created(PROPOSAL, 1, 2, 0)], &meta(10), &HashMap::new()).unwrap();
    assert_eq!(first.total(), 0, "created alone is discarded");

    let later = transform(
        &[settings(PROPOSAL, 2, 0, 50, 100)],
        &meta(11),
        &HashMap::new(),
    )
    .unwrap();
    assert_eq!(
        later.proposals_created.len(),
        0,
        "late settings never create the proposal"
    );
    assert_eq!(
        later.proposals_settings_updated.len(),
        1,
        "they surface as a settings update"
    );
}
