//! Bridge vault: locks BBC, releases it when enough operators confirm a burn.
//!
//! Entries:
//! - `lock(evm_address[20])`, BBC sent as call value.
//! - `release(burn_id[32] | to[32] | amount u128 LE)` (80 bytes): each operator calls it
//!   with the same data; the second distinct operator executes the payout.
//! - `pause()` / `unpause()`: 2-of-3 operator votes. While paused, `lock` and `release`
//!   are refused (including recording new release votes).
//!
//! Events:
//! - `VaultLocked`   = nonce u64 | sender[32] | evm_address[20] | amount u128 (76 bytes).
//! - `VaultReleased` = the 80-byte release proposal.
//! - `VaultPaused` / `VaultUnpaused` = epoch u64 (8 bytes).
//! - `VaultVote` = kind u8 (1 release, 2 pause, 3 unpause) | operator index u8 | votes u8,
//!   followed for release votes (kind 1) by the burn_id[32], so a UI can match votes to burns
//!   without looking up the transaction (35 bytes; pause/unpause votes stay 3 bytes).
//!
//! Read-only views (call with `bbc_call`; all reject attached value):
//! - `paused()`          -> 1 byte: 1 if paused, else 0.
//! - `daily_remaining()` -> u128 LE: always u128::MAX; the daily release cap is removed.
//! - `day_index()`       -> u64 LE: current day index (block height / 2,880).
//! - `released(burn_id[32])` -> u8: 1 if the burn was released, else 0 (current tip).
//!
//! The first three views reject input; `released` requires exactly 32 bytes.
//!
//! Brakes: operator pause only. The per-transaction and daily caps were removed in round 6
//! by the user's decision; the Base token must be deployed with matching (no) caps.
//!
//! Limits: trusted 2-of-3 custody. Any two operators can release to any address, with no
//! amount cap, and can pause or unpause. There is no upgrade path. Operators are compiled in.
//!
//! Errors: SDK codes (Decode 1, Overflow 2, Unauthorized 3, AlreadyExists 5,
//! InvalidState 7, InvalidArgument 9).
#![cfg_attr(target_arch = "wasm32", no_std)]

use bbc_contract_sdk::codec::{Reader, Writer};
use bbc_contract_sdk::storage::{get_array, get_u64, set_u64};
use bbc_contract_sdk::{Addr, Error, Host, Result, Topic, topic};

/// Lock event topic.
pub const LOCKED: Topic = topic("VaultLocked");
/// Release event topic.
pub const RELEASED: Topic = topic("VaultReleased");
/// Pause event topic.
pub const PAUSED: Topic = topic("VaultPaused");
/// Unpause event topic.
pub const UNPAUSED: Topic = topic("VaultUnpaused");
/// Vote-recorded event topic.
pub const VOTE: Topic = topic("VaultVote");
/// Round 6: emitted once when the 2-of-3 wind-down vote completes.
pub const WOUND_DOWN: Topic = topic("VaultWoundDown");

/// SET BEFORE BUILDING: three separate operator addresses. Fixed in code, so no admin key.
/// While these are the zero placeholder (or not distinct) every entry point refuses.
#[cfg(not(test))]
const OPERATORS: [Addr; 3] = [[0; 32]; 3];
/// Test operators (unit tests only; never compiled into the wasm).
#[cfg(test)]
const TEST_OPERATORS: [Addr; 3] = [[0xA1; 32], [0xA2; 32], [0xA3; 32]];

fn operators() -> [Addr; 3] {
    #[cfg(test)]
    {
        TEST_OPERATORS
    }
    #[cfg(not(test))]
    {
        OPERATORS
    }
}
const THRESHOLD: u32 = 2;

#[cfg(test)]
const ONE_BBC: u128 = 1_000_000_000_000_000_000;

/// Round 6: the per-transaction and daily lock/release caps are removed, per the user's
/// decision that nobody should be unable to move coins on or off the bridge. Locks and
/// releases only require a non-zero amount. Pause (2-of-3 operators) is kept.
/// Blocks per day at the 30 s target block time (used only by the day_index view).
pub const DAY_BLOCKS: u64 = 2_880;

const K_PAUSE_VOTE: u8 = 2;
const K_UNPAUSE_VOTE: u8 = 3;
const K_WIND_DOWN_VOTE: u8 = 4;

/// True when three distinct, non-zero operators are compiled in.
fn operators_configured() -> bool {
    configured(&operators())
}

fn configured(ops: &[Addr; 3]) -> bool {
    let zero = [0u8; 32];
    let [a, b, c] = *ops;
    a != zero && b != zero && c != zero && a != b && a != c && b != c
}

fn operator_index(caller: &Addr) -> Result<u8> {
    if !operators_configured() {
        return Err(Error::InvalidState);
    }
    operators()
        .iter()
        .position(|o| o == caller)
        .and_then(|i| u8::try_from(i).ok())
        .ok_or(Error::Unauthorized)
}

fn is_paused(h: &impl Host) -> Result<bool> {
    Ok(get_array::<1>(h, b"paused")?.is_some_and(|v| v[0] == 1))
}

/// Round 6 wind-down: once set by a 2-of-3 operator vote, new locks are refused while
/// releases keep working. One-way: there is no entry point that clears it.
fn is_winding_down(h: &impl Host) -> Result<bool> {
    Ok(get_array::<1>(h, b"winddown")?.is_some_and(|v| v[0] == 1))
}

fn no_input_no_value(h: &impl Host) -> Result<()> {
    if h.input_len() != 0 || h.value() != 0 {
        return Err(Error::InvalidArgument);
    }
    Ok(())
}

/// `lock(evm_address[20])`, sending the BBC as call value.
pub fn lock(h: &mut impl Host) -> Result<()> {
    if !operators_configured() {
        return Err(Error::InvalidState);
    }
    if is_paused(h)? || is_winding_down(h)? {
        return Err(Error::InvalidState);
    }
    let mut to = [0u8; 20];
    if h.input_len() != 20 || h.input(&mut to)? != 20 || to == [0; 20] {
        return Err(Error::InvalidArgument);
    }
    let amount = h.value();
    if amount == 0 {
        return Err(Error::InvalidArgument);
    }
    let nonce = get_u64(h, b"nonce")?;
    set_u64(h, b"nonce", nonce.checked_add(1).ok_or(Error::Overflow)?);
    let mut ev = [0u8; 76];
    let mut w = Writer::new(&mut ev);
    w.u64(nonce)?;
    w.put(&h.caller())?;
    w.put(&to)?;
    w.u128(amount)?;
    h.emit(&LOCKED, &ev);
    Ok(())
}

/// `release(burn_id[32] to[32] amount u128)`: each operator calls this with the same data.
pub fn release(h: &mut impl Host) -> Result<()> {
    let mut buf = [0u8; 80];
    if h.input_len() != 80 || h.input(&mut buf)? != 80 {
        return Err(Error::InvalidArgument);
    }
    // Value sent here would be stuck in the vault.
    if h.value() != 0 {
        return Err(Error::InvalidArgument);
    }
    let bit = operator_index(&h.caller())?;
    if is_paused(h)? {
        return Err(Error::InvalidState);
    }
    let mut r = Reader::new(&buf);
    let burn_id = r.addr()?;
    let to = r.addr()?;
    let amount = r.u128()?;
    if to == [0; 32] || to == h.self_address() || amount == 0 {
        return Err(Error::InvalidArgument);
    }

    // One release per burn, whatever recipient or amount is proposed later.
    let mut done = [0u8; 33];
    let mut w = Writer::new(&mut done);
    w.u8(b'D')?;
    w.put(&burn_id)?;
    if get_array::<1>(h, &done)?.is_some() {
        return Err(Error::AlreadyExists);
    }
    // Votes are keyed by the whole proposal, so mismatched ones never add up.
    let digest = h.hash(&buf);
    let mut vote = [0u8; 33];
    vote[0] = b'R';
    vote[1..].copy_from_slice(&digest);
    let prev = get_array::<1>(h, &vote)?.map_or(0, |v| v[0]);
    let mask = 1u8.checked_shl(u32::from(bit)).ok_or(Error::Overflow)?;
    if prev & mask != 0 {
        // Same operator voting twice changes nothing.
        return Err(Error::AlreadyExists);
    }
    let votes = prev | mask;
    if votes.count_ones() < THRESHOLD {
        h.storage_write(&vote, &[votes]);
        let mut ev = [0u8; 35];
        ev[0] = 1;
        ev[1] = bit;
        ev[2] = votes;
        ev[3..].copy_from_slice(&burn_id);
        h.emit(&VOTE, &ev);
        return Ok(());
    }
    h.storage_write(&done, &[1]);
    h.storage_remove(&vote);
    h.emit(&RELEASED, &buf);
    h.transfer(&to, amount)
}

fn vote_pause(h: &mut impl Host, kind: u8) -> Result<()> {
    no_input_no_value(h)?;
    let bit = operator_index(&h.caller())?;
    let now_paused = is_paused(h)?;
    if (kind == K_PAUSE_VOTE && now_paused) || (kind == K_UNPAUSE_VOTE && !now_paused) {
        return Err(Error::InvalidState);
    }
    // Votes are keyed by kind and epoch, so votes from an earlier pause cycle never carry over.
    let epoch = get_u64(h, b"pepoch")?;
    let mut key = [0u8; 10];
    key[0] = b'V';
    key[1] = kind;
    key[2..].copy_from_slice(&epoch.to_le_bytes());
    let prev = get_array::<1>(h, &key)?.map_or(0, |v| v[0]);
    let mask = 1u8.checked_shl(u32::from(bit)).ok_or(Error::Overflow)?;
    if prev & mask != 0 {
        return Err(Error::AlreadyExists);
    }
    let votes = prev | mask;
    if votes.count_ones() < THRESHOLD {
        h.storage_write(&key, &[votes]);
        h.emit(&VOTE, &[kind, bit, votes]);
        return Ok(());
    }
    h.storage_remove(&key);
    let next = epoch.checked_add(1).ok_or(Error::Overflow)?;
    set_u64(h, b"pepoch", next);
    let mut ev = [0u8; 8];
    ev.copy_from_slice(&next.to_le_bytes());
    if kind == K_PAUSE_VOTE {
        h.storage_write(b"paused", &[1]);
        h.emit(&PAUSED, &ev);
    } else {
        h.storage_write(b"paused", &[0]);
        h.emit(&UNPAUSED, &ev);
    }
    Ok(())
}

/// `pause()`: 2-of-3 operator vote to pause locks and releases.
pub fn pause(h: &mut impl Host) -> Result<()> {
    vote_pause(h, K_PAUSE_VOTE)
}

/// `unpause()`: 2-of-3 operator vote to resume.
pub fn unpause(h: &mut impl Host) -> Result<()> {
    vote_pause(h, K_UNPAUSE_VOTE)
}

/// Lifetime of an incomplete wind-down vote: 2,880 blocks (about 24 hours).
pub const WIND_DOWN_VOTE_EXPIRY_BLOCKS: u64 = 2_880;
/// Emitted when an operator revokes their own pending wind-down vote: operator index u8.
pub const WIND_DOWN_VOTE_CANCELLED: Topic = topic("VaultWindDownVoteCancelled");

/// Pending wind-down vote mask and the height at which it was cast.
fn pending_wind_down(h: &impl Host) -> Result<(u8, u64)> {
    let key = [b'V', K_WIND_DOWN_VOTE];
    let votes = get_array::<1>(h, &key)?.map_or(0, |v| v[0]);
    if votes == 0 {
        return Ok((0, 0));
    }
    let Some(start) = get_array::<8>(h, b"wdstart")? else {
        return Ok((0, 0));
    };
    let start = u64::from_le_bytes(start);
    match h.block_height().checked_sub(start) {
        Some(age) if age < WIND_DOWN_VOTE_EXPIRY_BLOCKS => Ok((votes, start)),
        _ => Ok((0, 0)),
    }
}

/// Two distinct operators vote to stop new locks permanently. An incomplete vote expires.
pub fn enter_wind_down(h: &mut impl Host) -> Result<()> {
    no_input_no_value(h)?;
    let bit = operator_index(&h.caller())?;
    if is_winding_down(h)? {
        return Err(Error::InvalidState);
    }
    let key = [b'V', K_WIND_DOWN_VOTE];
    let (prev, _) = pending_wind_down(h)?;
    let mask = 1u8.checked_shl(u32::from(bit)).ok_or(Error::Overflow)?;
    if prev & mask != 0 {
        return Err(Error::AlreadyExists);
    }
    let votes = prev | mask;
    if votes.count_ones() < THRESHOLD {
        h.storage_write(&key, &[votes]);
        h.storage_write(b"wdstart", &h.block_height().to_le_bytes());
        h.emit(&VOTE, &[K_WIND_DOWN_VOTE, bit, votes]);
        return Ok(());
    }
    h.storage_remove(&key);
    h.storage_remove(b"wdstart");
    // Record the cutoff: the next lock nonce, and the height of the completing vote.
    // Every lock with nonce < cutoff nonce was made before wind-down.
    let cutoff_nonce = get_u64(h, b"nonce")?;
    let cutoff_height = h.block_height();
    h.storage_write(b"winddown", &[1]);
    h.storage_write(b"wdnonce", &cutoff_nonce.to_le_bytes());
    h.storage_write(b"wdheight", &cutoff_height.to_le_bytes());
    let mut ev = [0u8; 16];
    ev[..8].copy_from_slice(&cutoff_nonce.to_le_bytes());
    ev[8..].copy_from_slice(&cutoff_height.to_le_bytes());
    h.emit(&WOUND_DOWN, &ev);
    Ok(())
}

/// Revoke the caller's own pending wind-down vote. Cannot undo completed wind-down.
/// Allowed while paused.
pub fn cancel_wind_down_vote(h: &mut impl Host) -> Result<()> {
    no_input_no_value(h)?;
    let bit = operator_index(&h.caller())?;
    if is_winding_down(h)? {
        return Err(Error::InvalidState);
    }
    let (prev, _) = pending_wind_down(h)?;
    let mask = 1u8.checked_shl(u32::from(bit)).ok_or(Error::Overflow)?;
    if prev & mask == 0 {
        return Err(Error::InvalidState);
    }
    let rest = prev & !mask;
    let key = [b'V', K_WIND_DOWN_VOTE];
    if rest == 0 {
        h.storage_remove(&key);
        h.storage_remove(b"wdstart");
    } else {
        h.storage_write(&key, &[rest]);
    }
    h.emit(&WIND_DOWN_VOTE_CANCELLED, &[bit]);
    Ok(())
}

/// View: pending vote mask u8 | start height u64 LE | expiry height u64 LE.
/// All zero when there is no active pending vote.
pub fn wind_down_vote(h: &mut impl Host) -> Result<()> {
    no_input_no_value(h)?;
    let mut out = [0u8; 17];
    if !is_winding_down(h)? {
        let (votes, start) = pending_wind_down(h)?;
        if votes != 0 {
            out[0] = votes;
            out[1..9].copy_from_slice(&start.to_le_bytes());
            out[9..17].copy_from_slice(
                &start
                    .saturating_add(WIND_DOWN_VOTE_EXPIRY_BLOCKS)
                    .to_le_bytes(),
            );
        }
    }
    h.set_return(&out);
    Ok(())
}

/// View: `wind_down()` -> 17 bytes:
///   active u8 | cutoff_nonce u64 LE | cutoff_height u64 LE.
/// active is 1 once the 2-of-3 wind-down vote has completed, else 0.
/// cutoff_nonce is the vault's next lock nonce when wind-down was entered, so every lock
/// with nonce < cutoff_nonce was made before wind-down. cutoff_height is the BBC block
/// height of the vote that completed wind-down. Both are 0 while active is 0.
pub fn wind_down(h: &mut impl Host) -> Result<()> {
    no_input_no_value(h)?;
    let mut out = [0u8; 17];
    if is_winding_down(h)? {
        out[0] = 1;
        out[1..9].copy_from_slice(&get_u64(h, b"wdnonce")?.to_le_bytes());
        out[9..17].copy_from_slice(&get_u64(h, b"wdheight")?.to_le_bytes());
    }
    h.set_return(&out);
    Ok(())
}

/// View: `released(burn_id[32])` -> u8: 1 if `D || burn_id` exists, else 0.
pub fn released(h: &mut impl Host) -> Result<()> {
    let mut burn_id = [0u8; 32];
    if h.value() != 0 || h.input_len() != 32 || h.input(&mut burn_id)? != 32 {
        return Err(Error::InvalidArgument);
    }
    let mut key = [0u8; 33];
    key[0] = b'D';
    key[1..].copy_from_slice(&burn_id);
    let v = u8::from(get_array::<1>(h, &key)?.is_some());
    h.set_return(&[v]);
    Ok(())
}

/// View: `paused()` -> 1 byte (1 paused, 0 not).
pub fn paused(h: &mut impl Host) -> Result<()> {
    no_input_no_value(h)?;
    h.set_return(&[u8::from(is_paused(h)?)]);
    Ok(())
}

fn current_day(h: &impl Host) -> Result<u64> {
    h.block_height()
        .checked_div(DAY_BLOCKS)
        .ok_or(Error::InvalidState)
}

/// View: `daily_remaining()` -> u128 LE. Kept for compatibility. The daily release cap is
/// removed, so this always returns u128::MAX (no daily limit).
pub fn daily_remaining(h: &mut impl Host) -> Result<()> {
    no_input_no_value(h)?;
    h.set_return(&u128::MAX.to_le_bytes());
    Ok(())
}

/// View: `day_index()` -> u64 LE, block height / 2,880.
pub fn day_index(h: &mut impl Host) -> Result<()> {
    no_input_no_value(h)?;
    h.set_return(&current_day(h)?.to_le_bytes());
    Ok(())
}

#[cfg(target_arch = "wasm32")]
bbc_contract_env::export!(
    lock,
    release,
    pause,
    unpause,
    paused,
    enter_wind_down,
    cancel_wind_down_vote,
    wind_down,
    wind_down_vote,
    daily_remaining,
    day_index,
    released
);

#[cfg(test)]
mod tests;
