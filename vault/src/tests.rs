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
fn lock_rejects_zero_zero_evm_and_bad_len_but_has_no_cap() {
    let mut h = host();
    assert_eq!(do_lock(&mut h, USER, 0), Err(Error::InvalidArgument));
    h.value = ONE_BBC;
    assert_eq!(h.run(USER, &[0u8; 20], lock), Err(Error::InvalidArgument));
    assert_eq!(h.run(USER, &EVM[..19], lock), Err(Error::InvalidArgument));
    h.value = 0;
    do_lock(&mut h, USER, 5_000 * ONE_BBC).unwrap();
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

#[test]
fn r6_locks_and_releases_have_no_per_tx_or_daily_cap() {
    let mut h = host();
    // Far above the old 100 BBC per-transaction cap.
    do_lock(&mut h, USER, 5_000 * ONE_BBC).unwrap();
    let big = 1_000 * ONE_BBC;
    released(&mut h, 1, big).unwrap();
    assert_eq!(h.transfers, vec![(RECIP, big)]);
    // Far above the old 1,000 BBC daily cap, within one day and across the old day boundary.
    for burn in 2..8u8 {
        released(&mut h, burn, big).unwrap();
    }
    h.height += DAY_BLOCKS;
    released(&mut h, 8, 2_000 * ONE_BBC).unwrap();
    assert_eq!(h.transfers.len(), 8);
    assert_eq!(h.transfers.last(), Some(&(RECIP, 2_000 * ONE_BBC)));
    // Zero is still refused on both paths.
    assert_eq!(do_lock(&mut h, USER, 0), Err(Error::InvalidArgument));
    assert_eq!(
        release_as(&mut h, OP1, &proposal(9, RECIP, 0)),
        Err(Error::InvalidArgument)
    );
}

#[test]
fn r6_pause_still_blocks_large_locks_and_releases() {
    let mut h = host();
    h.run(OP1, &[], pause).unwrap();
    h.run(OP2, &[], pause).unwrap();
    assert_eq!(
        do_lock(&mut h, USER, 5_000 * ONE_BBC),
        Err(Error::InvalidState)
    );
    let p = proposal(1, RECIP, 5_000 * ONE_BBC);
    assert_eq!(release_as(&mut h, OP1, &p), Err(Error::InvalidState));
    h.run(OP1, &[], unpause).unwrap();
    h.run(OP3, &[], unpause).unwrap();
    do_lock(&mut h, USER, 5_000 * ONE_BBC).unwrap();
    release_as(&mut h, OP1, &p).unwrap();
    release_as(&mut h, OP2, &p).unwrap();
    assert_eq!(h.transfers, vec![(RECIP, 5_000 * ONE_BBC)]);
}

#[test]
fn views_report_paused_unlimited_daily_remaining_and_day_index() {
    let mut h = host();
    assert_eq!(view(&mut h, paused, &[], 0).unwrap(), vec![0]);
    assert_eq!(
        view(&mut h, daily_remaining, &[], 0).unwrap(),
        u128::MAX.to_le_bytes()
    );
    assert_eq!(
        view(&mut h, day_index, &[], 0).unwrap(),
        (10_000u64 / DAY_BLOCKS).to_le_bytes()
    );
    released(&mut h, 1, 3_000 * ONE_BBC).unwrap();
    assert_eq!(
        view(&mut h, daily_remaining, &[], 0).unwrap(),
        u128::MAX.to_le_bytes()
    );
    h.height += DAY_BLOCKS;
    assert_eq!(
        view(&mut h, day_index, &[], 0).unwrap(),
        (10_000u64 / DAY_BLOCKS + 1).to_le_bytes()
    );
    h.run(OP1, &[], pause).unwrap();
    h.run(OP2, &[], pause).unwrap();
    assert_eq!(view(&mut h, paused, &[], 0).unwrap(), vec![1]);
}

#[test]
fn r6_enter_wind_down_needs_two_operators_and_stops_only_locks() {
    let mut h = host();
    assert_eq!(view(&mut h, wind_down, &[], 0).unwrap(), vec![0; 17]);
    // Strangers cannot vote.
    assert_eq!(
        h.run(STRANGER, &[], enter_wind_down),
        Err(Error::Unauthorized)
    );
    h.run(OP1, &[], enter_wind_down).unwrap();
    // One vote is not enough, and the same operator cannot vote twice.
    assert_eq!(h.run(OP1, &[], enter_wind_down), Err(Error::AlreadyExists));
    assert_eq!(view(&mut h, wind_down, &[], 0).unwrap(), vec![0; 17]);
    do_lock(&mut h, USER, ONE_BBC).unwrap();
    let (_, data) = h.events.last().unwrap().clone();
    assert_eq!(data[60..], ONE_BBC.to_le_bytes());

    h.run(OP3, &[], enter_wind_down).unwrap();
    assert_eq!(view(&mut h, wind_down, &[], 0).unwrap()[0], 1);
    // Event: cutoff nonce u64 LE (1, after one lock) | cutoff height u64 LE (10,000).
    let mut ev = 1u64.to_le_bytes().to_vec();
    ev.extend_from_slice(&10_000u64.to_le_bytes());
    assert!(h.events.iter().any(|(t, d)| *t == WOUND_DOWN && *d == ev));
    let mut expect = vec![1u8];
    expect.extend_from_slice(&ev);
    assert_eq!(view(&mut h, wind_down, &[], 0).unwrap(), expect);
    // New locks are refused; releases still work, including large ones.
    assert_eq!(do_lock(&mut h, USER, ONE_BBC), Err(Error::InvalidState));
    released(&mut h, 1, 2_000 * ONE_BBC).unwrap();
    assert_eq!(h.transfers, vec![(RECIP, 2_000 * ONE_BBC)]);
    // One-way: further wind-down votes are refused and it stays on.
    assert_eq!(h.run(OP2, &[], enter_wind_down), Err(Error::InvalidState));
    // Pause and unpause still work and do not clear wind-down.
    h.run(OP1, &[], pause).unwrap();
    h.run(OP2, &[], pause).unwrap();
    assert_eq!(
        release_as(&mut h, OP1, &proposal(2, RECIP, ONE_BBC)),
        Err(Error::InvalidState)
    );
    h.run(OP2, &[], unpause).unwrap();
    h.run(OP3, &[], unpause).unwrap();
    released(&mut h, 2, ONE_BBC).unwrap();
    assert_eq!(view(&mut h, wind_down, &[], 0).unwrap()[0], 1);
    assert_eq!(do_lock(&mut h, USER, ONE_BBC), Err(Error::InvalidState));
}

#[test]
fn r6_enter_wind_down_vote_event_and_input_checks() {
    let mut h = host();
    h.run(OP2, &[], enter_wind_down).unwrap();
    let (t, data) = h.events.last().unwrap().clone();
    assert_eq!(t, VOTE);
    assert_eq!(data, vec![4, 1, 2]);
    assert_eq!(
        h.run(OP1, &[1], enter_wind_down),
        Err(Error::InvalidArgument)
    );
    h.value = 1;
    assert_eq!(
        h.run(OP1, &[], enter_wind_down),
        Err(Error::InvalidArgument)
    );
    h.value = 0;
    assert_eq!(
        view(&mut h, wind_down, &[1], 0),
        Err(Error::InvalidArgument)
    );
}

#[test]
fn r6_wind_down_view_reports_cutoff_nonce_and_height() {
    let mut h = host();
    // Three locks before wind-down get nonces 0, 1 and 2.
    for _ in 0..3 {
        do_lock(&mut h, USER, ONE_BBC).unwrap();
    }
    h.run(OP1, &[], enter_wind_down).unwrap();
    // The cutoff is fixed by the completing vote, not the first vote.
    h.height = 12_345;
    h.run(OP2, &[], enter_wind_down).unwrap();
    let out = view(&mut h, wind_down, &[], 0).unwrap();
    assert_eq!(out.len(), 17);
    assert_eq!(out[0], 1);
    assert_eq!(u64::from_le_bytes(out[1..9].try_into().unwrap()), 3);
    assert_eq!(u64::from_le_bytes(out[9..17].try_into().unwrap()), 12_345);
    // Locks with nonce 0, 1, 2 are pre-cutoff; nonce 3 was never issued.
    // Later blocks do not change the recorded cutoff.
    h.height = 20_000;
    assert_eq!(view(&mut h, wind_down, &[], 0).unwrap(), out);
    // Pause wins: while paused, releases are refused even in wind-down.
    h.run(OP1, &[], pause).unwrap();
    h.run(OP2, &[], pause).unwrap();
    assert_eq!(
        release_as(&mut h, OP1, &proposal(7, RECIP, ONE_BBC)),
        Err(Error::InvalidState)
    );
    assert_eq!(do_lock(&mut h, USER, ONE_BBC), Err(Error::InvalidState));
}

#[test]
fn r6_wind_down_with_no_locks_has_cutoff_nonce_zero() {
    let mut h = host();
    h.run(OP2, &[], enter_wind_down).unwrap();
    h.run(OP3, &[], enter_wind_down).unwrap();
    let out = view(&mut h, wind_down, &[], 0).unwrap();
    assert_eq!(out[0], 1);
    assert_eq!(u64::from_le_bytes(out[1..9].try_into().unwrap()), 0);
    assert_eq!(u64::from_le_bytes(out[9..17].try_into().unwrap()), 10_000);
}

fn pending_vote_view(h: &mut MockHost) -> (u8, u64, u64) {
    let out = view(h, wind_down_vote, &[], 0).unwrap();
    assert_eq!(out.len(), 17);
    (
        out[0],
        u64::from_le_bytes(out[1..9].try_into().unwrap()),
        u64::from_le_bytes(out[9..17].try_into().unwrap()),
    )
}

#[test]
fn wind_down_vote_is_valid_until_the_last_block_before_expiry() {
    let mut h = host();
    assert_eq!(pending_vote_view(&mut h), (0, 0, 0));
    h.run(OP1, &[], enter_wind_down).unwrap();
    assert_eq!(pending_vote_view(&mut h), (1, 10_000, 12_880));
    h.height = 10_000 + WIND_DOWN_VOTE_EXPIRY_BLOCKS - 1;
    h.run(OP2, &[], enter_wind_down).unwrap();
    assert_eq!(view(&mut h, wind_down, &[], 0).unwrap()[0], 1);
    assert_eq!(pending_vote_view(&mut h), (0, 0, 0));
}

#[test]
fn expired_wind_down_vote_does_not_combine_with_a_later_vote() {
    let mut h = host();
    h.height = 0;
    h.run(OP1, &[], enter_wind_down).unwrap();
    assert_eq!(pending_vote_view(&mut h), (1, 0, 2_880));
    h.height = WIND_DOWN_VOTE_EXPIRY_BLOCKS;
    assert_eq!(pending_vote_view(&mut h), (0, 0, 0));
    h.run(OP2, &[], enter_wind_down).unwrap();
    assert_eq!(view(&mut h, wind_down, &[], 0).unwrap(), vec![0; 17]);
    assert_eq!(pending_vote_view(&mut h), (2, 2_880, 5_760));
    assert_eq!(h.events.last().unwrap(), &(VOTE, vec![4, 1, 2]));
    do_lock(&mut h, USER, ONE_BBC).unwrap();

    h.height = 5_760;
    h.run(OP2, &[], enter_wind_down).unwrap();
    assert_eq!(pending_vote_view(&mut h), (2, 5_760, 8_640));
    h.run(OP1, &[], enter_wind_down).unwrap();
    let out = view(&mut h, wind_down, &[], 0).unwrap();
    assert_eq!(out[0], 1);
    assert_eq!(u64::from_le_bytes(out[1..9].try_into().unwrap()), 1);
}

#[test]
fn operator_can_cancel_only_its_own_pending_wind_down_vote() {
    let mut h = host();
    assert_eq!(
        h.run(OP1, &[], cancel_wind_down_vote),
        Err(Error::InvalidState)
    );
    h.run(OP1, &[], enter_wind_down).unwrap();
    assert_eq!(
        h.run(STRANGER, &[], cancel_wind_down_vote),
        Err(Error::Unauthorized)
    );
    assert_eq!(
        h.run(OP2, &[], cancel_wind_down_vote),
        Err(Error::InvalidState)
    );
    assert_eq!(
        h.run(OP1, &[1], cancel_wind_down_vote),
        Err(Error::InvalidArgument)
    );
    h.value = 1;
    assert_eq!(
        h.run(OP1, &[], cancel_wind_down_vote),
        Err(Error::InvalidArgument)
    );
    h.value = 0;
    assert_eq!(pending_vote_view(&mut h).0, 1);

    h.run(OP1, &[], cancel_wind_down_vote).unwrap();
    assert_eq!(
        h.events.last().unwrap(),
        &(WIND_DOWN_VOTE_CANCELLED, vec![0])
    );
    assert_eq!(pending_vote_view(&mut h), (0, 0, 0));

    h.run(OP2, &[], enter_wind_down).unwrap();
    assert_eq!(view(&mut h, wind_down, &[], 0).unwrap()[0], 0);
    assert_eq!(pending_vote_view(&mut h).0, 2);
    h.run(OP1, &[], enter_wind_down).unwrap();
    assert_eq!(view(&mut h, wind_down, &[], 0).unwrap()[0], 1);

    assert_eq!(
        h.run(OP1, &[], cancel_wind_down_vote),
        Err(Error::InvalidState)
    );
    assert_eq!(view(&mut h, wind_down, &[], 0).unwrap()[0], 1);
}

#[test]
fn wind_down_vote_can_be_cancelled_while_paused_and_view_rejects_input() {
    let mut h = host();
    h.run(OP1, &[], pause).unwrap();
    h.run(OP2, &[], pause).unwrap();
    h.run(OP3, &[], enter_wind_down).unwrap();
    assert_eq!(
        view(&mut h, wind_down_vote, &[1], 0),
        Err(Error::InvalidArgument)
    );
    assert_eq!(
        view(&mut h, wind_down_vote, &[], 1),
        Err(Error::InvalidArgument)
    );
    h.run(OP3, &[], cancel_wind_down_vote).unwrap();
    assert_eq!(pending_vote_view(&mut h), (0, 0, 0));

    h.run(OP3, &[], enter_wind_down).unwrap();
    h.height += WIND_DOWN_VOTE_EXPIRY_BLOCKS;
    assert_eq!(
        h.run(OP3, &[], cancel_wind_down_vote),
        Err(Error::InvalidState)
    );
}
