//! Unit tests on the SDK mock host.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects
)]

use super::*;
use bbc_contract_sdk::mock::MockHost;

const VAULT: Addr = [0xC0; 32];
const USER: Addr = [0x11; 32];
const RECIP: Addr = [0x22; 32];
const STRANGER: Addr = [0x33; 32];
const OP1: Addr = TEST_OPERATORS[0];
const OP2: Addr = TEST_OPERATORS[1];
const OP3: Addr = TEST_OPERATORS[2];
const EVM: [u8; 20] = [0xEE; 20];

fn host() -> MockHost {
    MockHost {
        this: VAULT,
        height: 10_000,
        balance: 10_000 * ONE_BBC,
        ..MockHost::default()
    }
}

fn do_lock(h: &mut MockHost, from: Addr, amount: u128) -> Result<()> {
    h.value = amount;
    let r = h.run(from, &EVM, lock);
    h.value = 0;
    r.map(|_| ())
}

fn proposal(burn: u8, to: Addr, amount: u128) -> Vec<u8> {
    let mut v = vec![burn; 32];
    v.extend_from_slice(&to);
    v.extend_from_slice(&amount.to_le_bytes());
    v
}

fn release_as(h: &mut MockHost, op: Addr, p: &[u8]) -> Result<()> {
    h.run(op, p, release).map(|_| ())
}

fn released(h: &mut MockHost, burn: u8, amount: u128) -> Result<()> {
    let p = proposal(burn, RECIP, amount);
    release_as(h, OP1, &p)?;
    release_as(h, OP2, &p)
}

#[test]
fn lock_emits_nonce_sender_evm_amount() {
    let mut h = host();
    do_lock(&mut h, USER, 5 * ONE_BBC).unwrap();
    do_lock(&mut h, USER, ONE_BBC).unwrap();
    assert_eq!(h.events.len(), 2);
    let (t, d) = &h.events[1];
    assert_eq!(*t, LOCKED);
    assert_eq!(d.len(), 76);
    assert_eq!(&d[..8], &1u64.to_le_bytes());
    assert_eq!(&d[8..40], &USER);
    assert_eq!(&d[40..60], &EVM);
    assert_eq!(&d[60..], &ONE_BBC.to_le_bytes());
}

#[test]
fn lock_rejects_zero_over_cap_zero_evm_and_bad_len() {
    let mut h = host();
    assert_eq!(do_lock(&mut h, USER, 0), Err(Error::InvalidArgument));
    assert_eq!(
        do_lock(&mut h, USER, MAX_LOCK + 1),
        Err(Error::InvalidArgument)
    );
    h.value = ONE_BBC;
    assert_eq!(h.run(USER, &[0u8; 20], lock), Err(Error::InvalidArgument));
    assert_eq!(h.run(USER, &EVM[..19], lock), Err(Error::InvalidArgument));
    h.value = 0;
    do_lock(&mut h, USER, MAX_LOCK).unwrap();
    assert!(h.events.len() == 1);
}

#[test]
fn release_needs_two_distinct_operators() {
    let mut h = host();
    let p = proposal(1, RECIP, 3 * ONE_BBC);
    release_as(&mut h, OP1, &p).unwrap();
    assert!(h.transfers.is_empty());
    // Same operator again does not reach the threshold.
    assert_eq!(release_as(&mut h, OP1, &p), Err(Error::AlreadyExists));
    assert!(h.transfers.is_empty());
    release_as(&mut h, OP3, &p).unwrap();
    assert_eq!(h.transfers, vec![(RECIP, 3 * ONE_BBC)]);
    assert!(h.events.iter().any(|(t, d)| *t == RELEASED && d == &p));
}

#[test]
fn double_release_is_refused_even_with_other_recipient_or_amount() {
    let mut h = host();
    released(&mut h, 7, ONE_BBC).unwrap();
    let again = proposal(7, RECIP, ONE_BBC);
    assert_eq!(release_as(&mut h, OP2, &again), Err(Error::AlreadyExists));
    let other = proposal(7, USER, 2 * ONE_BBC);
    assert_eq!(release_as(&mut h, OP1, &other), Err(Error::AlreadyExists));
    assert_eq!(release_as(&mut h, OP3, &other), Err(Error::AlreadyExists));
    assert_eq!(h.transfers.len(), 1);
}

#[test]
fn mismatched_votes_never_add_up() {
    let mut h = host();
    let a = proposal(9, RECIP, ONE_BBC);
    let b = proposal(9, USER, ONE_BBC); // same burn, different recipient
    let c = proposal(9, RECIP, 2 * ONE_BBC); // same burn, different amount
    release_as(&mut h, OP1, &a).unwrap();
    release_as(&mut h, OP2, &b).unwrap();
    release_as(&mut h, OP3, &c).unwrap();
    assert!(h.transfers.is_empty());
    // A matching second vote on one proposal still completes it.
    release_as(&mut h, OP2, &a).unwrap();
    assert_eq!(h.transfers, vec![(RECIP, ONE_BBC)]);
}

#[test]
fn unauthorized_callers_cannot_release_pause_or_unpause() {
    let mut h = host();
    let p = proposal(1, RECIP, ONE_BBC);
    assert_eq!(release_as(&mut h, STRANGER, &p), Err(Error::Unauthorized));
    assert_eq!(release_as(&mut h, USER, &p), Err(Error::Unauthorized));
    assert_eq!(h.run(STRANGER, &[], pause), Err(Error::Unauthorized));
    assert_eq!(h.run(STRANGER, &[], unpause), Err(Error::Unauthorized));
    assert!(h.transfers.is_empty());
}

#[test]
fn release_rejects_bad_fields_value_and_length() {
    let mut h = host();
    assert_eq!(
        release_as(&mut h, OP1, &proposal(1, [0; 32], ONE_BBC)),
        Err(Error::InvalidArgument)
    );
    assert_eq!(
        release_as(&mut h, OP1, &proposal(1, VAULT, ONE_BBC)),
        Err(Error::InvalidArgument)
    );
    assert_eq!(
        release_as(&mut h, OP1, &proposal(1, RECIP, 0)),
        Err(Error::InvalidArgument)
    );
    assert_eq!(
        release_as(&mut h, OP1, &proposal(1, RECIP, MAX_RELEASE + 1)),
        Err(Error::InvalidArgument)
    );
    assert_eq!(
        release_as(&mut h, OP1, &proposal(1, RECIP, ONE_BBC)[..79]),
        Err(Error::InvalidArgument)
    );
    h.value = 1;
    assert_eq!(
        release_as(&mut h, OP1, &proposal(1, RECIP, ONE_BBC)),
        Err(Error::InvalidArgument)
    );
    h.value = 0;
}

#[test]
fn per_tx_release_cap_is_100_bbc() {
    let mut h = host();
    released(&mut h, 1, MAX_RELEASE).unwrap();
    assert_eq!(h.transfers, vec![(RECIP, MAX_RELEASE)]);
}

#[test]
fn daily_release_cap_is_1000_bbc_and_resets_next_day() {
    let mut h = host();
    for burn in 0..10u8 {
        released(&mut h, burn, MAX_RELEASE).unwrap();
    }
    assert_eq!(h.transfers.len(), 10);
    // 1,001st BBC is refused; the failed vote is rolled back.
    let p = proposal(50, RECIP, ONE_BBC);
    release_as(&mut h, OP1, &p).unwrap();
    assert_eq!(release_as(&mut h, OP2, &p), Err(Error::InvalidState));
    assert_eq!(h.transfers.len(), 10);
    // Next day (2,880 blocks) the cap resets and the pending proposal can complete.
    h.height += DAY_BLOCKS;
    release_as(&mut h, OP2, &p).unwrap();
    assert_eq!(h.transfers.len(), 11);
}

#[test]
fn pause_needs_two_operators_and_blocks_lock_and_release() {
    let mut h = host();
    // One pending release vote before the pause.
    let p = proposal(3, RECIP, ONE_BBC);
    release_as(&mut h, OP1, &p).unwrap();

    h.run(OP1, &[], pause).unwrap();
    assert_eq!(h.run(OP1, &[], pause), Err(Error::AlreadyExists));
    do_lock(&mut h, USER, ONE_BBC).unwrap(); // not paused yet
    h.run(OP2, &[], pause).unwrap();
    assert!(h.events.iter().any(|(t, _)| *t == PAUSED));

    assert_eq!(do_lock(&mut h, USER, ONE_BBC), Err(Error::InvalidState));
    assert_eq!(release_as(&mut h, OP2, &p), Err(Error::InvalidState));
    assert!(h.transfers.is_empty());
    assert_eq!(h.run(OP3, &[], pause), Err(Error::InvalidState));

    // Unpause also needs two distinct operators.
    h.run(OP2, &[], unpause).unwrap();
    assert_eq!(do_lock(&mut h, USER, ONE_BBC), Err(Error::InvalidState));
    assert_eq!(h.run(OP2, &[], unpause), Err(Error::AlreadyExists));
    h.run(OP3, &[], unpause).unwrap();
    assert!(h.events.iter().any(|(t, _)| *t == UNPAUSED));
    do_lock(&mut h, USER, ONE_BBC).unwrap();
    release_as(&mut h, OP2, &p).unwrap();
    assert_eq!(h.transfers, vec![(RECIP, ONE_BBC)]);
}

#[test]
fn pause_votes_from_earlier_cycles_do_not_carry_over() {
    let mut h = host();
    h.run(OP1, &[], pause).unwrap(); // stale? no: completes with OP2
    h.run(OP2, &[], pause).unwrap();
    h.run(OP1, &[], unpause).unwrap();
    h.run(OP2, &[], unpause).unwrap();
    // New cycle: a single OP3 vote must not pause.
    h.run(OP3, &[], pause).unwrap();
    do_lock(&mut h, USER, ONE_BBC).unwrap();
    h.run(OP1, &[], pause).unwrap();
    assert_eq!(do_lock(&mut h, USER, ONE_BBC), Err(Error::InvalidState));
}

#[test]
fn pause_entries_reject_input_and_value() {
    let mut h = host();
    assert_eq!(h.run(OP1, &[1], pause), Err(Error::InvalidArgument));
    h.value = 1;
    assert_eq!(h.run(OP1, &[], pause), Err(Error::InvalidArgument));
    h.value = 0;
    assert_eq!(h.run(OP1, &[], unpause), Err(Error::InvalidState));
}

#[test]
fn placeholder_or_duplicate_operators_are_not_configured() {
    assert!(!configured(&[[0; 32]; 3]));
    assert!(!configured(&[[1; 32], [1; 32], [2; 32]]));
    assert!(!configured(&[[1; 32], [2; 32], [0; 32]]));
    assert!(configured(&TEST_OPERATORS));
}

fn view(
    h: &mut MockHost,
    f: fn(&mut MockHost) -> Result<()>,
    input: &[u8],
    value: u128,
) -> Result<Vec<u8>> {
    h.value = value;
    let r = h.run(USER, input, f);
    h.value = 0;
    r
}

#[test]
fn release_vote_event_carries_burn_id() {
    let mut h = host();
    let p = proposal(7, RECIP, ONE_BBC);
    release_as(&mut h, OP1, &p).unwrap();
    let (topic_, data) = h.events.last().unwrap().clone();
    assert_eq!(topic_, VOTE);
    assert_eq!(data.len(), 35);
    assert_eq!(&data[..3], &[1, 0, 1]);
    assert_eq!(&data[3..], &[7u8; 32]);
    // Pause votes keep the 3-byte layout.
    h.events.clear();
    h.run(OP1, &[], pause).unwrap();
    let (_, data) = h.events.last().unwrap().clone();
    assert_eq!(data, vec![2, 0, 1]);
}

#[test]
fn views_report_paused_daily_remaining_and_day_index() {
    let mut h = host();
    assert_eq!(view(&mut h, paused, &[], 0).unwrap(), vec![0]);
    assert_eq!(
        view(&mut h, daily_remaining, &[], 0).unwrap(),
        DAILY_RELEASE_LIMIT.to_le_bytes()
    );
    assert_eq!(
        view(&mut h, day_index, &[], 0).unwrap(),
        (10_000u64 / DAY_BLOCKS).to_le_bytes()
    );
    // Three releases of 100 BBC today: 700 BBC left.
    for burn in 0..3u8 {
        released(&mut h, burn, MAX_RELEASE).unwrap();
    }
    assert_eq!(
        view(&mut h, daily_remaining, &[], 0).unwrap(),
        (DAILY_RELEASE_LIMIT - 3 * MAX_RELEASE).to_le_bytes()
    );
    // Next day the allowance is full again.
    h.height += DAY_BLOCKS;
    assert_eq!(
        view(&mut h, daily_remaining, &[], 0).unwrap(),
        DAILY_RELEASE_LIMIT.to_le_bytes()
    );
    assert_eq!(
        view(&mut h, day_index, &[], 0).unwrap(),
        (10_000u64 / DAY_BLOCKS + 1).to_le_bytes()
    );
    // Pause shows up.
    h.run(OP1, &[], pause).unwrap();
    h.run(OP2, &[], pause).unwrap();
    assert_eq!(view(&mut h, paused, &[], 0).unwrap(), vec![1]);
}

#[test]
fn views_reject_input_and_value_and_change_nothing() {
    let mut h = host();
    let before = h.storage.clone();
    for f in [
        paused as fn(&mut MockHost) -> Result<()>,
        daily_remaining,
        day_index,
    ] {
        assert_eq!(view(&mut h, f, &[1], 0), Err(Error::InvalidArgument));
        assert_eq!(view(&mut h, f, &[], 1), Err(Error::InvalidArgument));
    }
    assert_eq!(h.storage, before);
    assert!(h.events.is_empty());
}
#[test]
fn cw5_released_view_reads_release_record() {
    let mut h = host();
    let view = |h: &mut MockHost, burn: u8| h.run(STRANGER, &[burn; 32], super::released);
    assert_eq!(view(&mut h, 9).unwrap(), vec![0]);
    let p = proposal(9, RECIP, ONE_BBC);
    release_as(&mut h, OP1, &p).unwrap();
    // One vote is not a release.
    assert_eq!(view(&mut h, 9).unwrap(), vec![0]);
    release_as(&mut h, OP2, &p).unwrap();
    let mut key = vec![b'D'];
    key.extend_from_slice(&[9; 32]);
    assert_eq!(h.storage.get(&key), Some(&vec![1]));
    let before = h.storage.clone();
    assert_eq!(view(&mut h, 9).unwrap(), vec![1]);
    assert_eq!(view(&mut h, 8).unwrap(), vec![0]);
    assert_eq!(h.storage, before);

    for len in [0, 31, 33] {
        assert_eq!(
            h.run(STRANGER, &vec![9; len], super::released),
            Err(Error::InvalidArgument)
        );
    }
    h.value = 1;
    assert_eq!(
        h.run(STRANGER, &[9; 32], super::released),
        Err(Error::InvalidArgument)
    );
    h.value = 0;
}

fn remaining(h: &mut MockHost) -> u128 {
    let out = view(h, daily_remaining, &[], 0).unwrap();
    u128::from_le_bytes(out.try_into().unwrap())
}

#[test]
fn day0_releases_accumulate_toward_daily_cap() {
    let mut h = host();
    h.height = 0;
    assert_eq!(remaining(&mut h), DAILY_RELEASE_LIMIT);
    do_lock(&mut h, USER, 3 * ONE_BBC).unwrap();
    assert_eq!(remaining(&mut h), DAILY_RELEASE_LIMIT);
    released(&mut h, 1, 10 * ONE_BBC).unwrap();
    assert_eq!(remaining(&mut h), DAILY_RELEASE_LIMIT - 10 * ONE_BBC);
    h.height = 127;
    released(&mut h, 2, 20 * ONE_BBC).unwrap();
    assert_eq!(remaining(&mut h), DAILY_RELEASE_LIMIT - 30 * ONE_BBC);
    h.height = DAY_BLOCKS - 1;
    released(&mut h, 3, 30 * ONE_BBC).unwrap();
    assert_eq!(remaining(&mut h), DAILY_RELEASE_LIMIT - 60 * ONE_BBC);
}

#[test]
fn daily_cap_is_enforced_at_exactly_1000_bbc_on_every_day() {
    for start in [0, 1, DAY_BLOCKS] {
        let mut h = host();
        h.height = start;
        let mut burn = 0u8;
        for _ in 0..9 {
            burn += 1;
            released(&mut h, burn, MAX_RELEASE).unwrap();
        }
        assert_eq!(remaining(&mut h), 100 * ONE_BBC);
        let over = proposal(50, RECIP, MAX_RELEASE);
        released(&mut h, 20, 100 * ONE_BBC - 1).unwrap();
        assert_eq!(remaining(&mut h), 1);
        let two = proposal(51, RECIP, 2);
        release_as(&mut h, OP1, &two).unwrap();
        assert_eq!(release_as(&mut h, OP2, &two), Err(Error::InvalidState));
        assert_eq!(remaining(&mut h), 1);
        released(&mut h, 21, 1).unwrap();
        assert_eq!(remaining(&mut h), 0);
        assert_eq!(
            h.transfers.iter().map(|(_, a)| *a).sum::<u128>(),
            DAILY_RELEASE_LIMIT
        );
        let one = proposal(52, RECIP, 1);
        release_as(&mut h, OP1, &one).unwrap();
        assert_eq!(release_as(&mut h, OP2, &one), Err(Error::InvalidState));
        release_as(&mut h, OP1, &over).unwrap();
        assert_eq!(release_as(&mut h, OP2, &over), Err(Error::InvalidState));
        assert_eq!(
            h.transfers.iter().map(|(_, a)| *a).sum::<u128>(),
            DAILY_RELEASE_LIMIT
        );
    }

    // Ten full 100 BBC releases reach the cap exactly; an eleventh is refused.
    let mut h = host();
    h.height = 5;
    for burn in 0..10u8 {
        released(&mut h, burn, MAX_RELEASE).unwrap();
    }
    assert_eq!(remaining(&mut h), 0);
    let p = proposal(50, RECIP, 1);
    release_as(&mut h, OP1, &p).unwrap();
    assert_eq!(release_as(&mut h, OP2, &p), Err(Error::InvalidState));
}

#[test]
fn day0_rollover_resets_daily_cap() {
    let mut h = host();
    h.height = 0;
    for burn in 0..10u8 {
        released(&mut h, burn, MAX_RELEASE).unwrap();
    }
    h.height = DAY_BLOCKS - 1;
    assert_eq!(remaining(&mut h), 0);
    let p = proposal(50, RECIP, 40 * ONE_BBC);
    release_as(&mut h, OP1, &p).unwrap();
    assert_eq!(release_as(&mut h, OP2, &p), Err(Error::InvalidState));

    h.height = DAY_BLOCKS;
    assert_eq!(remaining(&mut h), DAILY_RELEASE_LIMIT);
    release_as(&mut h, OP2, &p).unwrap();
    assert_eq!(remaining(&mut h), DAILY_RELEASE_LIMIT - 40 * ONE_BBC);
    released(&mut h, 51, 10 * ONE_BBC).unwrap();
    assert_eq!(remaining(&mut h), DAILY_RELEASE_LIMIT - 50 * ONE_BBC);

    h.height = 2 * DAY_BLOCKS;
    assert_eq!(remaining(&mut h), DAILY_RELEASE_LIMIT);
    released(&mut h, 52, MAX_RELEASE).unwrap();
    assert_eq!(remaining(&mut h), DAILY_RELEASE_LIMIT - MAX_RELEASE);
}

#[test]
fn day0_legacy_storage_without_rday_still_counts() {
    let mut h = host();
    h.height = 10;
    released(&mut h, 1, 30 * ONE_BBC).unwrap();
    // Simulate storage written by the old vault during day 0.
    h.storage_remove(b"rday");
    assert_eq!(remaining(&mut h), DAILY_RELEASE_LIMIT - 30 * ONE_BBC);
    released(&mut h, 2, 20 * ONE_BBC).unwrap();
    assert_eq!(remaining(&mut h), DAILY_RELEASE_LIMIT - 50 * ONE_BBC);
    assert_eq!(h.storage_read(b"rday", &mut [0u8; 8]).unwrap(), Some(8));
}
