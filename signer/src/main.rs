//! Operator signer for the BBC bridge vault.
//!
//! Usage (the payload is the only positional argument, as the relayer's RELEASE_CMD passes it):
//!
//! ```text
//! bbc-bridge-signer <release-payload-hex>   # burn_id[32] | bbc_to[32] | amount u128 LE (80 bytes)
//! bbc-bridge-signer --manual <release-payload-hex> --yes   # manual release (docs/MANUAL-REVIEW.md)
//! bbc-bridge-signer pause --yes
//! bbc-bridge-signer unpause --yes
//! ```
//!
//! Configuration comes from the environment (see .env.example):
//! KEYSTORE_FILE, KEYSTORE_PASSWORD_FILE, VAULT, BBC_RPC (default http://127.0.0.1:8645/rpc),
//! BBC_NETWORK (mainnet|testnet|regtest, default mainnet), GAS_LIMIT (default 3000000),
//! MAX_STORAGE_DEPOSIT (base units, default 100000000000000000 = 0.1 BBC), DRY_RUN=1,
//! BBC_CHAIN_ID (default 3149922305 = mainnet), BBC_GENESIS_ID (default mainnet genesis),
//! BBC_MIN_CONFIRMATIONS (default 120, never below 120), CONFIRM_WAIT_SECS (default 600),
//!
//! CONFIRM_POLL_SECS (default 10).
//!
//! The node must report exactly the pinned BBC_CHAIN_ID and BBC_GENESIS_ID, otherwise the
//! signer refuses to sign. KEYSTORE_FILE and KEYSTORE_PASSWORD_FILE must not be readable or
//! writable by group/other (mode 0600 or stricter) on Unix.
//!
//! Machine-readable stdout lines for the relayer (RELEASE_CMD):
//! `txid <hex>` (printed only immediately before a broadcast is attempted), `valid_until <height>`,
//! `broadcast none` (this invocation did not broadcast; the relayer may retry next loop),
//! `release_status confirmed|already_released|pending|failed|dry_run|rejected`.
//!
//! Secrets are read from files only, never from argv, and are never printed. Output is the
//! operator address, the txid and the simulation status.
//!
//! Exit codes: 0 only when the transaction is included with a `success` receipt at
//! at least BBC_MIN_CONFIRMATIONS, or a release is proven done by a confirmed `VaultReleased` log
//! for the same burn id; 2 bad input/config; 3 simulation refused or reverted;
//! 4 RPC failure; 5 pending (broadcast but not confirmed within CONFIRM_WAIT_SECS, or the
//! wait hit an RPC error); 6 included but failed (retryable); 10 dry run ok (nothing sent);
//! 11 manual pause/unpause or manual release without --yes.

use std::io::{Read, Write};
use std::net::TcpStream;
use std::process::exit;
use std::time::Duration;

use bbc_crypto::sig::signing::MlDsa65Keypair;
use bbc_crypto::{Address, Hash32, Network};
use bbc_sdk::sign;
use bbc_types::encode::Canonical;
use bbc_types::{Action, Amount, TxBody};
use serde_json::{Value, json};
use zeroize::Zeroize;

fn fail(code: i32, msg: &str) -> ! {
    eprintln!("error: {msg}");
    exit(code)
}

fn env_or(name: &str, default: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| default.to_string())
}

fn env_req(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| fail(2, &format!("missing env {name}")))
}

/// Largest HTTP response accepted from the node (M-5).
const MAX_RESPONSE_BYTES: u64 = 4 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const IO_TIMEOUT: Duration = Duration::from_secs(60);

/// Split `host[:port]` or `[v6]:port` into (host, dial address). Bracketed IPv6 keeps its
/// brackets in the dial address, which `ToSocketAddrs` understands (L-1).
fn split_host(hostport: &str) -> Result<(String, String), String> {
    if let Some(rest) = hostport.strip_prefix('[') {
        let (host, after) = rest
            .split_once(']')
            .ok_or("BBC_RPC: unterminated IPv6 host")?;
        if !(after.is_empty() || after.starts_with(':')) {
            return Err("BBC_RPC: bad IPv6 host".into());
        }
        let dial = if after.is_empty() {
            format!("[{host}]:80")
        } else {
            hostport.to_string()
        };
        return Ok((host.to_ascii_lowercase(), dial));
    }
    if hostport.matches(':').count() > 1 {
        return Err("BBC_RPC: IPv6 hosts must be bracketed".into());
    }
    let (host, port) = match hostport.split_once(':') {
        Some((h, p)) => (h, p),
        None => (hostport, "80"),
    };
    if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
        return Err("BBC_RPC: bad port".into());
    }
    Ok((host.to_ascii_lowercase(), format!("{host}:{port}")))
}

/// True only for loopback hosts: localhost, ::1, or 127.0.0.0/8.
fn is_loopback_host(host: &str) -> bool {
    if host == "localhost" || host == "::1" {
        return true;
    }
    host.parse::<std::net::Ipv4Addr>()
        .map(|ip| ip.is_loopback())
        .unwrap_or(false)
}

/// Minimal HTTP/1.1 JSON-RPC client for a loopback node (plain http only).
fn rpc_envelope(url: &str, method: &str, params: Value) -> Result<Value, String> {
    use std::net::ToSocketAddrs;
    let rest = url
        .strip_prefix("http://")
        .ok_or("BBC_RPC must be http:// on loopback")?;
    let (hostport, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    let (host, dial) = split_host(hostport)?;
    if !is_loopback_host(&host) {
        return Err("BBC_RPC must be loopback (use an SSH tunnel for a remote node)".into());
    }
    let addr = dial
        .to_socket_addrs()
        .map_err(|e| format!("resolve: {e}"))?
        .find(|a| a.ip().is_loopback())
        .ok_or("BBC_RPC did not resolve to a loopback address")?;
    let body = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).to_string();
    let mut s =
        TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT).map_err(|e| format!("connect: {e}"))?;
    s.set_read_timeout(Some(IO_TIMEOUT)).ok();
    s.set_write_timeout(Some(IO_TIMEOUT)).ok();
    let req = format!(
        "POST {path} HTTP/1.1\r\nHost: {hostport}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    s.write_all(req.as_bytes())
        .map_err(|e| format!("write: {e}"))?;
    let mut raw = Vec::new();
    s.take(MAX_RESPONSE_BYTES.saturating_add(1))
        .read_to_end(&mut raw)
        .map_err(|e| format!("read: {e}"))?;
    if raw.len() as u64 > MAX_RESPONSE_BYTES {
        return Err(format!(
            "{method}: response larger than {MAX_RESPONSE_BYTES} bytes"
        ));
    }
    let text = String::from_utf8_lossy(&raw);
    let (head, payload) = text.split_once("\r\n\r\n").ok_or("bad HTTP response")?;
    let status_line = head.lines().next().unwrap_or("");
    let mut parts = status_line.split_whitespace();
    let proto_ok = parts
        .next()
        .map(|p| p.starts_with("HTTP/1."))
        .unwrap_or(false);
    let code = parts.next().unwrap_or("");
    if !proto_ok || code != "200" {
        return Err(format!(
            "{method}: HTTP status {}",
            if code.is_empty() { "missing" } else { code }
        ));
    }
    let payload = if head
        .to_ascii_lowercase()
        .contains("transfer-encoding: chunked")
    {
        dechunk(payload)?
    } else {
        payload.to_string()
    };
    serde_json::from_str(payload.trim()).map_err(|_| "bad JSON-RPC response".into())
}

fn rpc_result(method: &str, v: Value) -> Result<Value, String> {
    if let Some(e) = v.get("error") {
        return Err(format!(
            "{method}: {}",
            e.get("message")
                .and_then(Value::as_str)
                .unwrap_or("rpc error")
        ));
    }
    v.get("result")
        .cloned()
        .ok_or_else(|| "missing result".into())
}

fn rpc(url: &str, method: &str, params: Value) -> Result<Value, String> {
    rpc_result(method, rpc_envelope(url, method, params)?)
}

/// CW-1: `Ok(None)` only for the node's explicit not-found error (-32004). Every other
/// failure, including transport errors and timeouts, is an error.
fn lookup_tx(url: &str, txid: &str) -> Result<Option<Value>, String> {
    let v = rpc_envelope(url, "bbc_getTransaction", json!({"txid": txid}))?;
    if let Some(e) = v.get("error")
        && e.get("code").and_then(Value::as_i64) == Some(-32004)
        && e.get("message").and_then(Value::as_str) == Some("not found")
        && v.get("result").is_none()
        && v.get("id").is_none_or(|id| id.as_u64() == Some(1))
    {
        return Ok(None);
    }
    let tx = rpc_result("bbc_getTransaction", v)?;
    if !tx.is_object() {
        return Err("bbc_getTransaction: malformed response".into());
    }
    match tx.get("height") {
        Some(Value::Null) => {}
        Some(h) if h.as_u64().is_some() => {}
        _ => return Err("bbc_getTransaction: malformed height".into()),
    }
    Ok(Some(tx))
}

/// True only when the chain is past `valid_until` and the node explicitly reports the
/// transaction as not found. RPC errors never prove expiry.
fn tx_expired_unknown(url: &str, txid: &str, valid_until: u64, chain: u32, genesis: &str) -> bool {
    let Ok(tip) = rpc(url, "bbc_chainInfo", json!({})) else {
        return false;
    };
    check_pinned_chain(&tip, chain, genesis).is_ok()
        && tip
            .get("best_height")
            .and_then(Value::as_u64)
            .is_some_and(|h| h > valid_until)
        && matches!(lookup_tx(url, txid), Ok(None))
}

fn dechunk(mut s: &str) -> Result<String, String> {
    let mut out = String::new();
    loop {
        let (size, rest) = s.split_once("\r\n").ok_or("bad chunk")?;
        let n = usize::from_str_radix(size.trim().split(';').next().unwrap_or(""), 16)
            .map_err(|_| "bad chunk size")?;
        if n == 0 {
            return Ok(out);
        }
        let chunk = rest.get(..n).ok_or("short chunk")?;
        out.push_str(chunk);
        let tail = rest.get(n..).unwrap_or("");
        s = tail.strip_prefix("\r\n").unwrap_or(tail);
    }
}

fn hex32(s: &str) -> Option<Hash32> {
    let b = hex::decode(s.strip_prefix("0x").unwrap_or(s)).ok()?;
    Some(Hash32(b.try_into().ok()?))
}

/// M-3: refuse secret files that group or others can read or write. On Unix the file must
/// be a regular file owned-readable with no permission bits for group/other (0600, 0400).
fn check_private_file(path: &str, label: &str) -> Result<(), String> {
    let meta = std::fs::metadata(path).map_err(|_| format!("cannot stat {label}"))?;
    if !meta.is_file() {
        return Err(format!("{label} is not a regular file"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = meta.permissions().mode() & 0o777;
        if mode & 0o077 != 0 {
            return Err(format!(
                "{label} has mode {mode:04o}; it must be 0600 (chmod 600 it)"
            ));
        }
    }
    #[cfg(not(unix))]
    let _ = meta;
    Ok(())
}

fn load_key() -> MlDsa65Keypair {
    let path = env_req("KEYSTORE_FILE");
    let pass_path = env_req("KEYSTORE_PASSWORD_FILE");
    check_private_file(&path, "KEYSTORE_FILE").unwrap_or_else(|e| fail(2, &e));
    check_private_file(&pass_path, "KEYSTORE_PASSWORD_FILE").unwrap_or_else(|e| fail(2, &e));
    let blob = std::fs::read(&path).unwrap_or_else(|_| fail(2, "cannot read KEYSTORE_FILE"));
    let mut pass =
        std::fs::read(&pass_path).unwrap_or_else(|_| fail(2, "cannot read KEYSTORE_PASSWORD_FILE"));
    while matches!(pass.last(), Some(b'\n' | b'\r')) {
        pass.pop();
    }
    let seed = bbc_crypto::keystore::decrypt_seed(&blob, &pass);
    pass.zeroize();
    // CW-6: SecretSeed implements ZeroizeOnDrop; dropping it wipes the decrypted seed.
    let seed: bbc_crypto::secret::SecretSeed =
        seed.unwrap_or_else(|_| fail(2, "keystore rejected (wrong password or corrupt file)"));
    keypair_from_seed(seed)
}

fn keypair_from_seed(mut seed: bbc_crypto::secret::SecretSeed) -> MlDsa65Keypair {
    let kp = MlDsa65Keypair::from_secret_seed(&seed);
    seed.zeroize();
    kp
}

struct Call {
    entry: &'static str,
    args: Vec<u8>,
}

fn parse_call(arg: &str) -> Result<Call, &'static str> {
    match arg {
        "pause" => Ok(Call {
            entry: "pause",
            args: vec![],
        }),
        "unpause" => Ok(Call {
            entry: "unpause",
            args: vec![],
        }),
        // Round 6: one-way wind-down vote (stops new locks, releases keep working).
        "enter_wind_down" => Ok(Call {
            entry: "enter_wind_down",
            args: vec![],
        }),
        "cancel_wind_down_vote" => Ok(Call {
            entry: "cancel_wind_down_vote",
            args: vec![],
        }),
        payload => {
            let bytes = hex::decode(payload.strip_prefix("0x").unwrap_or(payload))
                .map_err(|_| "payload is not hex")?;
            if bytes.len() != 80 {
                return Err(
                    "release payload must be 80 bytes (burn_id[32] | to[32] | amount u128 LE)",
                );
            }
            let to = bytes.get(32..64).unwrap_or(&[]);
            let amount = bytes
                .get(64..80)
                .and_then(|b| <[u8; 16]>::try_from(b).ok())
                .map(u128::from_le_bytes)
                .unwrap_or(0);
            if to == [0u8; 32] || amount == 0 {
                return Err("payload has zero recipient or zero amount");
            }
            Ok(Call {
                entry: "release",
                args: bytes,
            })
        }
    }
}

const MAINNET_CHAIN_ID: u32 = 3_149_922_305;
const MAINNET_GENESIS_ID: &str = "738bb68601a098ef8b43da612ea0ffd414ddccbb2d5372c822780c050f2991bd";
/// Local confirmation floor; the configured value can raise it but never lower it.
const MIN_CONFIRMATIONS_FLOOR: u64 = 120;
/// Exit codes (see module docs).
const EXIT_PENDING: i32 = 5;
const EXIT_FAILED: i32 = 6;
const EXIT_DRY_RUN: i32 = 10;
const EXIT_NEEDS_YES: i32 = 11;

fn norm_hex(s: &str) -> String {
    s.trim().trim_start_matches("0x").to_ascii_lowercase()
}

/// Pinned BBC chain id and genesis id (H-2). Defaults are BBC mainnet.
fn pinned_chain() -> (u32, String) {
    let chain_id: u32 = env_or("BBC_CHAIN_ID", &MAINNET_CHAIN_ID.to_string())
        .trim()
        .parse()
        .unwrap_or_else(|_| fail(2, "bad BBC_CHAIN_ID"));
    let genesis = match std::env::var("BBC_GENESIS_ID") {
        Ok(g) if !g.trim().is_empty() => norm_hex(&g),
        _ if chain_id == MAINNET_CHAIN_ID => MAINNET_GENESIS_ID.to_string(),
        _ => fail(
            2,
            "BBC_GENESIS_ID must be set when BBC_CHAIN_ID is not mainnet",
        ),
    };
    if genesis.len() != 64 || !genesis.bytes().all(|b| b.is_ascii_hexdigit()) {
        fail(2, "BBC_GENESIS_ID must be 64 hex chars");
    }
    (chain_id, genesis)
}

/// Fail closed unless the node reports exactly the pinned chain id and genesis id.
fn check_pinned_chain(info: &Value, want_chain: u32, want_genesis: &str) -> Result<(), String> {
    let got_chain = info.get("chain_id").and_then(Value::as_u64);
    if got_chain != Some(u64::from(want_chain)) {
        return Err(format!(
            "node chain_id {got_chain:?} does not match pinned BBC_CHAIN_ID {want_chain}"
        ));
    }
    let got_genesis = info
        .get("genesis_id")
        .and_then(Value::as_str)
        .map(norm_hex)
        .unwrap_or_default();
    if got_genesis != want_genesis {
        return Err("node genesis_id does not match pinned BBC_GENESIS_ID".into());
    }
    Ok(())
}

fn min_confirmations() -> u64 {
    env_or("BBC_MIN_CONFIRMATIONS", "120")
        .trim()
        .parse::<u64>()
        .unwrap_or_else(|_| fail(2, "bad BBC_MIN_CONFIRMATIONS"))
        .max(MIN_CONFIRMATIONS_FLOOR)
}

fn topic_hex(name: &str) -> String {
    let mut s = String::new();
    for b in name.bytes() {
        s.push_str(&format!("{b:02x}"));
    }
    while s.len() < 64 {
        s.push('0');
    }
    s
}

#[derive(Debug, PartialEq, Eq)]
enum Released {
    Yes,
    No,
    Unknown,
}

/// CW-5: maximum number of confirmed blocks scanned when the view is unavailable.
const DEFAULT_RELEASE_LOOKBACK: u64 = 10_000;

fn release_lookback() -> Result<u64, String> {
    let v: u64 = env_or(
        "BBC_RELEASE_LOOKBACK_BLOCKS",
        &DEFAULT_RELEASE_LOOKBACK.to_string(),
    )
    .trim()
    .parse()
    .map_err(|_| "bad BBC_RELEASE_LOOKBACK_BLOCKS".to_string())?;
    if !(1..=100_000).contains(&v) {
        return Err("BBC_RELEASE_LOOKBACK_BLOCKS must be from 1 to 100000".into());
    }
    Ok(v)
}

/// Height of a `VaultReleased` log of `vault` for `burn_id` in the inclusive range.
/// `Ok(Err(()))` means some logs are unavailable.
fn find_release_log(
    url: &str,
    vault: &str,
    burn_id_hex: &str,
    from: u64,
    to: u64,
) -> Result<Result<Option<u64>, ()>, String> {
    let topic = topic_hex("VaultReleased");
    let mut hi = to;
    while hi >= from {
        let lo = hi.saturating_sub(999).max(from);
        let mut cursor: Option<String> = None;
        let mut pages = 0u32;
        loop {
            pages = pages.saturating_add(1);
            if pages > 1000 {
                return Err("bbc_getLogs: too many pages".into());
            }
            let mut params = json!({
                "from_height": lo,
                "to_height": hi,
                "contract": vault,
                "topic": topic,
                "limit": 256,
            });
            if let (Some(c), Some(obj)) = (&cursor, params.as_object_mut()) {
                obj.insert("cursor".into(), Value::String(c.clone()));
            }
            let page = rpc(url, "bbc_getLogs", params)?;
            let items = page
                .get("items")
                .and_then(Value::as_array)
                .ok_or("bbc_getLogs: malformed page")?;
            let missing = page
                .get("unavailable_blocks")
                .or_else(|| page.get("unavailable_heights"));
            if let Some(m) = missing
                && m.as_array().map(|a| !a.is_empty()).unwrap_or(true)
            {
                return Ok(Err(()));
            }
            for log in items {
                let data = log.get("data").and_then(Value::as_str).map(norm_hex);
                if data.as_deref().is_some_and(|d| d.starts_with(burn_id_hex)) {
                    let height = log
                        .get("height")
                        .and_then(Value::as_u64)
                        .ok_or("bbc_getLogs: release log has no height")?;
                    if height < lo || height > hi {
                        return Err("bbc_getLogs: release log outside requested range".into());
                    }
                    return Ok(Ok(Some(height)));
                }
            }
            cursor = page
                .get("next_cursor")
                .and_then(Value::as_str)
                .map(str::to_string);
            if cursor.is_none() {
                break;
            }
        }
        if lo == from || lo == 0 {
            break;
        }
        hi = lo.saturating_sub(1);
    }
    Ok(Ok(None))
}

enum ViewError {
    Unavailable(String),
    Malformed(String),
}

fn released_view(url: &str, vault: &str, burn_id_hex: &str) -> Result<bool, ViewError> {
    let v = rpc(
        url,
        "bbc_call",
        json!({
            "address": vault,
            "entry": "released",
            "args": burn_id_hex,
            "gas_limit": 1_000_000,
        }),
    )
    .map_err(ViewError::Unavailable)?;
    if v.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(ViewError::Unavailable(format!(
            "vault released view unavailable: {}",
            v.get("error")
                .and_then(Value::as_str)
                .unwrap_or("malformed response")
        )));
    }
    match v
        .get("output")
        .and_then(Value::as_str)
        .map(norm_hex)
        .as_deref()
    {
        Some("00") => Ok(false),
        Some("01") => Ok(true),
        _ => Err(ViewError::Malformed(
            "vault released view returned malformed output".into(),
        )),
    }
}

/// CW2-1: tip height plus block id, so a reorg at the same height is visible.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Tip {
    height: u64,
    id: String,
}

fn read_tip(url: &str) -> Result<Tip, String> {
    let info = rpc(url, "bbc_chainInfo", json!({}))?;
    let height = info
        .get("best_height")
        .and_then(Value::as_u64)
        .ok_or("chainInfo: no best_height")?;
    let id = info
        .get("best_id")
        .and_then(Value::as_str)
        .map(norm_hex)
        .unwrap_or_default();
    if id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("chainInfo: missing or malformed best_id".into());
    }
    Ok(Tip { height, id })
}

/// Is the burn released with at least min_confs confirmations? Uses the vault's
/// released view. Since bbc_call reads the current tip, a positive view is compared
/// with the short unconfirmed tail. Only if the view is unavailable does it scan logs,
/// and then only the last BBC_RELEASE_LOOKBACK_BLOCKS confirmed blocks.
///
/// CW2-1: the tip (height and block id) is recorded before the first view read and again
/// after the tail scan and the final view read. "Released and not in the tail" counts as
/// confirmed only if the tip did not change in between. If it changed, blocks added after
/// the scanned tail are scanned, and the result is Unknown (pending) unless that scan
/// finds the release log itself. A located log decides by its own depth, and only if the
/// tip is unchanged since that log was located.
fn burn_released(
    url: &str,
    vault: &str,
    burn_id_hex: &str,
    best: u64,
    min_confs: u64,
) -> Result<Released, String> {
    let min_confs = min_confs.max(MIN_CONFIRMATIONS_FLOOR);
    let lookback = release_lookback()?;
    let start = read_tip(url)?;
    if start.height < best {
        // CW2-1: the chain rolled back since the caller read the tip.
        return Ok(Released::Unknown);
    }
    // Confirmed boundary from the caller's tip, as before. A lower caller tip only moves
    // the boundary down, which widens the scanned tail (conservative).
    let Some(tip) = best.checked_sub(min_confs.saturating_sub(1)) else {
        return Ok(Released::No);
    };
    match released_view(url, vault, burn_id_hex) {
        Ok(false) => return Ok(Released::No),
        Ok(true) => {
            let after = read_tip(url)?;
            if after.height < start.height {
                return Ok(Released::Unknown);
            }
            let from = tip.checked_add(1).ok_or("height overflow")?;
            let mut tail_to = after.height;
            let mut scanned_tip = after.clone();
            let width = tail_to.saturating_sub(from).saturating_add(1);
            if width > lookback.max(min_confs) {
                return Ok(Released::Unknown);
            }
            let mut recent = if tail_to >= from {
                match find_release_log(url, vault, burn_id_hex, from, tail_to)? {
                    Err(()) => return Ok(Released::Unknown),
                    Ok(h) => h,
                }
            } else {
                None
            };
            if recent.is_none() {
                // Not in the unconfirmed tail: released at or below tip, unless a reorg removed it.
                let again = match released_view(url, vault, burn_id_hex) {
                    Ok(v) => v,
                    Err(ViewError::Unavailable(e) | ViewError::Malformed(e)) => return Err(e),
                };
                let end = read_tip(url)?;
                if !again {
                    return Ok(Released::No);
                }
                if start == after && after == end {
                    return Ok(Released::Yes);
                }
                // CW2-1: the tip moved. Scan anything added after the tail.
                if end.height > tail_to {
                    if end.height.saturating_sub(from).saturating_add(1) > lookback.max(min_confs) {
                        return Ok(Released::Unknown);
                    }
                    recent = match find_release_log(
                        url,
                        vault,
                        burn_id_hex,
                        tail_to.saturating_add(1),
                        end.height,
                    )? {
                        Err(()) => return Ok(Released::Unknown),
                        Ok(h) => h,
                    };
                    tail_to = end.height;
                    scanned_tip = end;
                }
                if recent.is_none() {
                    eprintln!("release {burn_id_hex}: tip changed during release check; pending");
                    return Ok(Released::Unknown);
                }
            }
            let Some(height) = recent else {
                return Ok(Released::Unknown);
            };
            let latest = read_tip(url)?;
            let _ = tail_to;
            if latest != scanned_tip || latest.height < height {
                return Ok(Released::Unknown);
            }
            return Ok(
                if latest.height.saturating_sub(height).saturating_add(1) >= min_confs {
                    Released::Yes
                } else {
                    Released::No
                },
            );
        }
        Err(ViewError::Malformed(e)) => return Err(e),
        Err(ViewError::Unavailable(e)) => {
            eprintln!("{e}; using bounded log scan");
        }
    }

    let from = tip.saturating_sub(lookback.saturating_sub(1));
    match find_release_log(url, vault, burn_id_hex, from, tip)? {
        Err(()) => Ok(Released::Unknown),
        Ok(Some(_)) => Ok(Released::Yes),
        Ok(None) if from == 0 => Ok(Released::No),
        Ok(None) => Ok(Released::Unknown),
    }
}

/// Round 3: decision right before broadcasting a release vote.
#[derive(Debug, PartialEq, Eq)]
enum PreBroadcast {
    /// The burn is not released at the current tip: broadcast.
    Send,
    /// A confirmed VaultReleased exists for this burn: nothing to send.
    AlreadyReleased,
    /// The view says released, but not with 120 confirmations yet: do not send, retry later.
    ReleasedUnconfirmed,
}

/// Round 3: re-check `released(burn_id)` via bbc_call immediately before broadcasting a
/// release vote, so a vote that lost the race to another operator's release is not sent
/// only to revert on chain. The view reads the current tip, so a positive view is only
/// reported as already released when the existing confirmed check (120 confirmations,
/// CW2-1 tip-stable) agrees. A view error fails closed: nothing is broadcast.
fn prebroadcast_release_check(
    url: &str,
    vault: &str,
    burn_id_hex: &str,
    min_confs: u64,
) -> Result<PreBroadcast, String> {
    match released_view(url, vault, burn_id_hex) {
        Ok(false) => Ok(PreBroadcast::Send),
        Ok(true) => {
            let best = read_tip(url)?.height;
            match burn_released(url, vault, burn_id_hex, best, min_confs)? {
                Released::Yes => Ok(PreBroadcast::AlreadyReleased),
                Released::No | Released::Unknown => Ok(PreBroadcast::ReleasedUnconfirmed),
            }
        }
        Err(ViewError::Unavailable(e) | ViewError::Malformed(e)) => {
            Err(format!("released view before broadcast failed: {e}"))
        }
    }
}

enum SendError {
    AlreadyReleased,
    Unsent(i32, String),
    Broadcast(String),
}

/// Round 3: re-check released(burn_id) immediately before broadcasting a release vote.
/// R3-S1: tracking lines are printed only after that check passes, right before the broadcast.
fn prebroadcast_send(
    url: &str,
    vault: &str,
    (entry, burn_id_hex): (&str, &str),
    min_confs: u64,
    (txid, valid_until): (&str, u64),
    out: &mut dyn Write,
    broadcast: impl FnOnce() -> Result<Value, String>,
) -> Result<(), SendError> {
    let output = |result: std::io::Result<()>| {
        result.map_err(|e| SendError::Unsent(4, format!("cannot write signer output: {e}")))
    };
    if entry == "release" {
        match prebroadcast_release_check(url, vault, burn_id_hex, min_confs) {
            Ok(PreBroadcast::Send) => {}
            Ok(PreBroadcast::AlreadyReleased) => return Err(SendError::AlreadyReleased),
            Ok(PreBroadcast::ReleasedUnconfirmed) => {
                output(writeln!(out, "broadcast none\nrelease_status pending"))?;
                return Err(SendError::Unsent(
                    EXIT_PENDING,
                    "released view is positive but no confirmed VaultReleased yet; not broadcasting, retry later".into(),
                ));
            }
            Err(e) => {
                output(writeln!(out, "broadcast none\nrelease_status pending"))?;
                return Err(SendError::Unsent(4, format!("not broadcasting: {e}")));
            }
        }
    }
    output(writeln!(out, "txid {txid}\nvalid_until {valid_until}").and_then(|()| out.flush()))?;
    broadcast().map(|_| ()).map_err(SendError::Broadcast)
}

enum Outcome {
    Confirmed,
    AlreadyReleased,
    Failed(String),
}

/// Check one txid once. `Ok(None)` means still waiting.
fn check_tx(
    url: &str,
    txid: &str,
    min_confs: u64,
    released: &dyn Fn() -> Result<Released, String>,
) -> Result<Option<Outcome>, String> {
    // Unknown to the node (not yet propagated, dropped, or reorged out): keep waiting.
    // Other errors are returned so the caller logs them and keeps waiting as well.
    let Some(tx) = lookup_tx(url, txid)? else {
        return Ok(None);
    };
    let Some(height) = tx.get("height").and_then(Value::as_u64) else {
        return Ok(None);
    };
    let confs = tx.get("confirmations").and_then(Value::as_u64).unwrap_or(0);
    if confs < min_confs {
        return Ok(None);
    }
    let rcpt = rpc(url, "bbc_getReceipt", json!({"txid": txid}))?;
    let status = rcpt.get("status").and_then(Value::as_str).unwrap_or("");
    if status == "success" {
        return Ok(Some(Outcome::Confirmed));
    }
    // Included but failed: reverted, out of gas, storage_deposit_limit, ...
    match released()? {
        Released::Yes => Ok(Some(Outcome::AlreadyReleased)),
        Released::No | Released::Unknown => Ok(Some(Outcome::Failed(format!(
            "tx {txid} included at height {height} with status {status:?}"
        )))),
    }
}

/// CW-3: parse CLI arguments. `--manual <payload>` is an explicit operator release and,
/// like pause/unpause, needs `--yes`. The plain `<payload>` form stays available to the
/// relayer. Returns (call, manual).
fn parse_args(argv: &[String]) -> Result<(Call, bool), (i32, String)> {
    let usage = "usage: bbc-bridge-signer <release-payload-hex> | --manual <release-payload-hex> --yes | pause --yes | unpause --yes | enter_wind_down --yes | cancel_wind_down_vote --yes";
    let bad = || (2, usage.to_string());
    let mut yes = false;
    let mut manual = false;
    let mut positional: Vec<&str> = Vec::new();
    for a in argv {
        match a.as_str() {
            "--yes" if !yes => yes = true,
            "--manual" if !manual => manual = true,
            x if x.starts_with("--") => return Err(bad()),
            x => positional.push(x.trim()),
        }
    }
    let [arg] = positional.as_slice() else {
        return Err(bad());
    };
    let call = parse_call(arg).map_err(|e| (2, e.to_string()))?;
    if manual {
        if call.entry != "release" {
            return Err((2, "--manual requires a release payload".into()));
        }
        let amount = call
            .args
            .get(64..80)
            .and_then(|b| <[u8; 16]>::try_from(b).ok())
            .map(u128::from_le_bytes)
            .unwrap_or(0);
        // Round 6: no per-transaction cap on manual releases (user decision). amount > 0 is
        // already checked by parse_call.
        eprintln!(
            "manual release: burn_id {} recipient {} amount_base_units {}",
            hex::encode(call.args.get(..32).unwrap_or(&[])),
            hex::encode(call.args.get(32..64).unwrap_or(&[])),
            amount
        );
    }
    if (manual || call.entry != "release") && !yes {
        return Err((EXIT_NEEDS_YES, format!("manual {} needs --yes", call.entry)));
    }
    Ok((call, manual))
}

/// R5-6: the address derived from the decrypted keystore must equal EXPECTED_OPERATOR_ADDRESS.
/// Required on every path (release, manual release, pause and unpause). Returns the
/// normalised expected address, or an error. Never includes key material.
fn check_expected_operator(
    expected: Option<&str>,
    derived: &Address,
    network: Network,
) -> Result<String, String> {
    let raw = expected.map(str::trim).unwrap_or("");
    if raw.is_empty() {
        return Err(
            "EXPECTED_OPERATOR_ADDRESS is required (the BBC address of this operator's keystore); refusing to sign"
                .into(),
        );
    }
    let want = Address::decode(&raw.to_ascii_lowercase(), network).map_err(|_| {
        "EXPECTED_OPERATOR_ADDRESS is not a valid address for BBC_NETWORK; refusing to sign"
            .to_string()
    })?;
    if want != *derived {
        return Err(format!(
            "keystore address {} does not match EXPECTED_OPERATOR_ADDRESS {}; refusing to sign",
            derived.encode(network),
            want.encode(network)
        ));
    }
    Ok(want.encode(network))
}

fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let (call, _manual) = parse_args(&argv).unwrap_or_else(|(code, e)| fail(code, &e));

    let network_name = env_or("BBC_NETWORK", "mainnet");
    let network = match network_name.as_str() {
        "mainnet" => Network::Mainnet,
        "testnet" => Network::Testnet,
        "regtest" => Network::Regtest,
        _ => fail(2, "BBC_NETWORK must be mainnet, testnet or regtest"),
    };
    let vault_str = env_req("VAULT").trim().to_ascii_lowercase();
    let vault = Address::decode(&vault_str, network)
        .unwrap_or_else(|_| fail(2, "VAULT is not a valid address for BBC_NETWORK"));
    // H-3: the vault refuses a release to itself, so never sign one.
    if call.entry == "release" && call.args.get(32..64) == Some(&vault.0[..]) {
        fail(
            2,
            "release recipient is the vault itself; needs manual handling",
        );
    }
    let url = env_or("BBC_RPC", "http://127.0.0.1:8645/rpc");
    let gas_limit: u64 = env_or("GAS_LIMIT", "3000000")
        .parse()
        .unwrap_or_else(|_| fail(2, "bad GAS_LIMIT"));
    let max_deposit: u128 = env_or("MAX_STORAGE_DEPOSIT", "100000000000000000")
        .parse()
        .unwrap_or_else(|_| fail(2, "bad MAX_STORAGE_DEPOSIT"));
    let dry_run = env_or("DRY_RUN", "0") == "1";
    let (pin_chain, pin_genesis) = pinned_chain();
    let min_confs = min_confirmations();
    let wait_secs: u64 = env_or("CONFIRM_WAIT_SECS", "600")
        .parse()
        .unwrap_or_else(|_| fail(2, "bad CONFIRM_WAIT_SECS"));
    let poll_secs: u64 = env_or("CONFIRM_POLL_SECS", "10")
        .parse::<u64>()
        .unwrap_or_else(|_| fail(2, "bad CONFIRM_POLL_SECS"))
        .max(1);

    // Validate the fallback bound before loading the key or signing anything.
    release_lookback().unwrap_or_else(|e| fail(2, &e));

    let kp = load_key();
    let me = sign::address(&kp);
    // R5-6: bind the key that signs to the operator address the wrapper expects, before any
    // RPC call, signature or broadcast.
    let expected_operator = std::env::var("EXPECTED_OPERATOR_ADDRESS").ok();
    check_expected_operator(expected_operator.as_deref(), &me, network)
        .unwrap_or_else(|e| fail(2, &e));
    println!("operator {}", me.encode(network));

    let info = rpc(&url, "bbc_chainInfo", json!({})).unwrap_or_else(|e| fail(4, &e));
    check_pinned_chain(&info, pin_chain, &pin_genesis).unwrap_or_else(|e| fail(2, &e));
    let chain_id = pin_chain;
    let genesis = hex32(&pin_genesis).unwrap_or_else(|| fail(2, "bad pinned genesis"));
    let best = info
        .get("best_height")
        .and_then(Value::as_u64)
        .unwrap_or_else(|| fail(4, "chainInfo: no best_height"));
    if info.get("network").and_then(Value::as_str) != Some(network_name.as_str()) {
        fail(2, "node network does not match BBC_NETWORK");
    }

    let burn_id_hex = if call.entry == "release" {
        hex::encode(call.args.get(..32).unwrap_or(&[]))
    } else {
        String::new()
    };
    let released = || -> Result<Released, String> {
        if call.entry != "release" {
            return Ok(Released::No);
        }
        let tip = rpc(&url, "bbc_chainInfo", json!({}))?;
        let best_now = tip
            .get("best_height")
            .and_then(Value::as_u64)
            .ok_or("chainInfo: no best_height")?;
        burn_released(&url, &vault_str, &burn_id_hex, best_now, min_confs)
    };

    let acct = rpc(
        &url,
        "bbc_getAccount",
        json!({"address": me.encode(network)}),
    )
    .unwrap_or_else(|e| fail(4, &e));
    let nonce = acct
        .get("next_nonce")
        .and_then(Value::as_u64)
        .unwrap_or_else(|| fail(4, "account: no next_nonce"));
    // The public key is revealed only by the account's first transaction.
    let include_pk = acct.get("key_scheme").map(Value::is_null).unwrap_or(true);

    let fee = rpc(&url, "bbc_estimateFee", json!({})).unwrap_or_else(|e| fail(4, &e));
    let dec = |k: &str| -> u128 {
        fee.get(k)
            .and_then(Value::as_str)
            .and_then(|s| s.parse().ok())
            .unwrap_or_else(|| fail(4, "estimateFee: bad field"))
    };
    let max_fee = dec("max_fee_per_gas");
    let tip = dec("tip_normal");

    let valid_until = best.saturating_add(500);
    // H-1: sign the full MAX_STORAGE_DEPOSIT allowance, never the exact simulated `needed`,
    // so a concurrent operator creating the same new slots cannot make this tx fail with
    // storage_deposit_limit. The chain only charges the bytes actually written.
    let body = TxBody {
        chain_id,
        sender: me,
        nonce,
        valid_until,
        gas_limit,
        max_fee_per_gas: max_fee,
        max_priority_fee_per_gas: tip,
        action: Action::CallContract {
            contract: vault,
            value: Amount(0),
            entry: call.entry.as_bytes().to_vec(),
            args: call.args.clone(),
        },
        max_storage_deposit: max_deposit,
    };
    let txid = body.txid().to_hex();
    let signed =
        sign::sign(&kp, body, &genesis, include_pk).unwrap_or_else(|_| fail(2, "signing failed"));
    let raw = hex::encode(signed.to_canonical_bytes());
    let sim = rpc(&url, "bbc_simulate", json!({"tx": raw})).unwrap_or_else(|e| fail(4, &e));
    let ok = sim.get("ok").and_then(Value::as_bool).unwrap_or(false);
    let status = sim.get("status").and_then(Value::as_str).unwrap_or("");
    if !ok || status != "success" {
        let revert = sim.get("revert_data").and_then(Value::as_str).unwrap_or("");
        eprintln!("simulation: ok={ok} status={status} revert={revert}");
        // AlreadyExists (5) is ambiguous: the burn may be released, or this operator may
        // already have voted while the release is still pending a second vote. Only a
        // confirmed VaultReleased log for this burn proves the release is final.
        if call.entry == "release"
            && status == "reverted"
            && revert.trim_start_matches("0x") == "05000000"
        {
            match released().unwrap_or_else(|e| fail(4, &e)) {
                Released::Yes => {
                    println!("release_status already_released");
                    println!("already released (confirmed VaultReleased); nothing to do");
                    return;
                }
                Released::No | Released::Unknown => {
                    println!("broadcast none");
                    println!("release_status pending");
                    fail(
                        EXIT_PENDING,
                        "AlreadyExists but no confirmed VaultReleased for this burn; retry later",
                    );
                }
            }
        }
        // Maybe our earlier transaction is still pending or was included meanwhile.
        if let Ok(Some(o)) = check_tx(&url, &txid, min_confs, &released) {
            finish(o);
        }
        println!("release_status rejected");
        fail(3, "not sending: simulation did not succeed");
    }
    let needed = sim
        .get("storage_deposit_needed")
        .and_then(Value::as_str)
        .unwrap_or("0");
    if needed
        .parse::<u128>()
        .map(|n| n > max_deposit)
        .unwrap_or(false)
    {
        fail(3, "storage deposit needed exceeds MAX_STORAGE_DEPOSIT");
    }
    if dry_run {
        println!("release_status dry_run");
        println!(
            "dry run ok: {} storage_deposit {needed} (nothing sent)",
            call.entry
        );
        // H-1: a dry run must never look like a completed release to the relayer.
        exit(EXIT_DRY_RUN);
    }
    // R3-S1: txid and valid_until are printed only when a broadcast is attempted.
    let sent = prebroadcast_send(
        &url,
        &vault_str,
        (call.entry, burn_id_hex.as_str()),
        min_confs,
        (&txid, valid_until),
        &mut std::io::stdout().lock(),
        || rpc(&url, "bbc_sendRawTransaction", json!({"tx": raw})),
    );
    match sent {
        Ok(()) => {}
        Err(SendError::AlreadyReleased) => {
            println!("release_status already_released");
            println!("already released (confirmed VaultReleased); nothing to do");
            return;
        }
        Err(SendError::Unsent(code, message)) => fail(code, &message),
        Err(SendError::Broadcast(e)) => {
            // The node may have accepted it anyway; report pending so the caller tracks txid.
            println!("release_status pending");
            fail(EXIT_PENDING, &format!("broadcast failed: {e}"));
        }
    }
    println!("sent {} txid {txid}", call.entry);

    let deadline = std::time::Instant::now()
        .checked_add(Duration::from_secs(wait_secs))
        .unwrap_or_else(|| fail(2, "CONFIRM_WAIT_SECS too large"));
    loop {
        match check_tx(&url, &txid, min_confs, &released) {
            Ok(Some(o)) => finish(o),
            Ok(None) => {}
            Err(e) => eprintln!("waiting: {e}"),
        }
        if std::time::Instant::now() >= deadline {
            // If it can no longer be included and never was, it is a retryable failure.
            if tx_expired_unknown(&url, &txid, valid_until, chain_id, &pin_genesis) {
                if matches!(released(), Ok(Released::Yes)) {
                    println!("release_status already_released");
                    return;
                }
                println!("release_status failed");
                fail(EXIT_FAILED, "transaction expired without inclusion");
            }
            println!("release_status pending");
            fail(
                EXIT_PENDING,
                "not confirmed within CONFIRM_WAIT_SECS; track the txid",
            );
        }
        std::thread::sleep(Duration::from_secs(poll_secs));
    }
}

fn finish(o: Outcome) -> ! {
    match o {
        Outcome::Confirmed => {
            println!("release_status confirmed");
            exit(0)
        }
        Outcome::AlreadyReleased => {
            println!("release_status already_released");
            exit(0)
        }
        Outcome::Failed(m) => {
            println!("release_status failed");
            fail(EXIT_FAILED, &m)
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn parses_release_payload() {
        let mut p = vec![1u8; 32];
        p.extend_from_slice(&[2u8; 32]);
        p.extend_from_slice(&5u128.to_le_bytes());
        let c = parse_call(&hex::encode(&p)).unwrap();
        assert_eq!(c.entry, "release");
        assert_eq!(c.args, p);
        assert_eq!(parse_call("pause").unwrap().entry, "pause");
        assert_eq!(parse_call("unpause").unwrap().entry, "unpause");
        assert!(parse_args(&["cancel_wind_down_vote".to_string()]).is_err());
        let (cancel, manual) =
            parse_args(&["cancel_wind_down_vote".to_string(), "--yes".to_string()]).unwrap();
        assert_eq!(cancel.entry, "cancel_wind_down_vote");
        assert!(cancel.args.is_empty());
        assert!(!manual);
    }

    #[test]
    fn rejects_bad_payloads() {
        assert!(parse_call("zz").is_err());
        assert!(parse_call("00").is_err());
        let mut p = vec![1u8; 32];
        p.extend_from_slice(&[0u8; 32]);
        p.extend_from_slice(&5u128.to_le_bytes());
        assert!(parse_call(&hex::encode(&p)).is_err());
        let mut q = vec![1u8; 64];
        q.extend_from_slice(&0u128.to_le_bytes());
        assert!(parse_call(&hex::encode(&q)).is_err());
    }

    #[test]
    fn dechunks() {
        assert_eq!(
            dechunk("4\r\nabcd\r\n3\r\nefg\r\n0\r\n\r\n").unwrap(),
            "abcdefg"
        );
    }

    #[test]
    fn refuses_non_loopback_rpc() {
        assert!(rpc("http://example.com/rpc", "bbc_chainInfo", json!({})).is_err());
        assert!(rpc("https://127.0.0.1/rpc", "bbc_chainInfo", json!({})).is_err());
    }

    #[test]
    fn l1_parses_bracketed_ipv6_loopback() {
        assert_eq!(
            split_host("[::1]:8645").unwrap(),
            ("::1".into(), "[::1]:8645".into())
        );
        assert_eq!(
            split_host("[::1]").unwrap(),
            ("::1".into(), "[::1]:80".into())
        );
        assert_eq!(split_host("127.0.0.1:8645").unwrap().0, "127.0.0.1");
        assert!(split_host("::1:8645").is_err());
        assert!(is_loopback_host("::1"));
        assert!(is_loopback_host("127.0.0.2"));
        assert!(!is_loopback_host("10.0.0.1"));
        assert!(!is_loopback_host("::2"));
    }

    #[test]
    fn l1_ipv6_loopback_url_passes_the_loopback_check() {
        // Nothing listens on port 1, so a loopback URL fails at connect, not at the check.
        let e = rpc("http://[::1]:1/rpc", "bbc_chainInfo", json!({})).unwrap_err();
        assert!(!e.contains("loopback"), "{e}");
        let e = rpc("http://[::2]:1/rpc", "bbc_chainInfo", json!({})).unwrap_err();
        assert!(e.contains("loopback"), "{e}");
    }

    #[test]
    fn h2_pinned_chain_must_match_exactly() {
        let g = MAINNET_GENESIS_ID;
        let ok = json!({"chain_id": MAINNET_CHAIN_ID, "genesis_id": g});
        assert!(check_pinned_chain(&ok, MAINNET_CHAIN_ID, g).is_ok());
        let upper =
            json!({"chain_id": MAINNET_CHAIN_ID, "genesis_id": format!("0x{}", g.to_uppercase())});
        assert!(check_pinned_chain(&upper, MAINNET_CHAIN_ID, g).is_ok());
        let regtest = json!({"chain_id": 3_149_922_307u32, "genesis_id": g});
        assert!(check_pinned_chain(&regtest, MAINNET_CHAIN_ID, g).is_err());
        let other_genesis = json!({"chain_id": MAINNET_CHAIN_ID, "genesis_id": "00".repeat(32)});
        assert!(check_pinned_chain(&other_genesis, MAINNET_CHAIN_ID, g).is_err());
        assert!(check_pinned_chain(&json!({}), MAINNET_CHAIN_ID, g).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn m3_refuses_group_or_world_accessible_secret_files() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("bbc-signer-perm-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("k");
        std::fs::write(&f, b"x").unwrap();
        let p = f.to_str().unwrap();
        for (mode, ok) in [
            (0o600, true),
            (0o400, true),
            (0o640, false),
            (0o604, false),
            (0o644, false),
            (0o660, false),
        ] {
            std::fs::set_permissions(&f, std::fs::Permissions::from_mode(mode)).unwrap();
            assert_eq!(
                check_private_file(p, "KEYSTORE_FILE").is_ok(),
                ok,
                "mode {mode:o}"
            );
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn topic_hex_is_zero_padded_ascii() {
        assert_eq!(
            topic_hex("VaultReleased"),
            format!("{}{}", hex::encode("VaultReleased"), "0".repeat(64 - 26))
        );
    }

    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    type Handler = dyn Fn(&str, &Value) -> Option<(u16, Value)> + Send + Sync + 'static;

    struct FakeNode {
        url: String,
        state: Arc<Mutex<Box<Handler>>>,
        calls: Arc<Mutex<Vec<(String, Value)>>>,
        stop: Arc<std::sync::atomic::AtomicBool>,
    }

    impl FakeNode {
        fn new(h: impl Fn(&str, &Value) -> Option<(u16, Value)> + Send + Sync + 'static) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}/rpc", listener.local_addr().unwrap());
            let state: Arc<Mutex<Box<Handler>>> = Arc::new(Mutex::new(Box::new(h)));
            let calls = Arc::new(Mutex::new(Vec::new()));
            let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let (st, cl, sp) = (state.clone(), calls.clone(), stop.clone());
            std::thread::spawn(move || {
                for conn in listener.incoming() {
                    if sp.load(std::sync::atomic::Ordering::SeqCst) {
                        break;
                    }
                    let Ok(mut conn) = conn else { continue };
                    let mut reader = BufReader::new(conn.try_clone().unwrap());
                    let mut len = 0usize;
                    loop {
                        let mut line = String::new();
                        if reader.read_line(&mut line).unwrap_or(0) == 0 {
                            break;
                        }
                        if line == "\r\n" {
                            break;
                        }
                        if let Some((k, v)) = line.split_once(':')
                            && k.eq_ignore_ascii_case("content-length")
                        {
                            len = v.trim().parse().unwrap();
                        }
                    }
                    if len == 0 {
                        continue;
                    }
                    let mut body = vec![0u8; len];
                    reader.read_exact(&mut body).unwrap();
                    let req: Value = serde_json::from_slice(&body).unwrap();
                    let method = req
                        .get("method")
                        .and_then(Value::as_str)
                        .unwrap()
                        .to_string();
                    let params = req.get("params").cloned().unwrap_or(Value::Null);
                    cl.lock().unwrap().push((method.clone(), params.clone()));
                    let reply = (st.lock().unwrap())(&method, &params);
                    if let Some((status, v)) = reply {
                        let body = v.to_string();
                        let _ = write!(
                            conn,
                            "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                    }
                }
            });
            Self {
                url,
                state,
                calls,
                stop,
            }
        }

        fn count(&self, method: &str) -> usize {
            self.calls
                .lock()
                .unwrap()
                .iter()
                .filter(|(m, _)| m == method)
                .count()
        }
    }

    impl Drop for FakeNode {
        fn drop(&mut self) {
            self.stop.store(true, std::sync::atomic::Ordering::SeqCst);
            let addr = self
                .url
                .strip_prefix("http://")
                .unwrap()
                .split('/')
                .next()
                .unwrap();
            let _ = TcpStream::connect(addr);
        }
    }

    fn ok(result: Value) -> Option<(u16, Value)> {
        Some((200, json!({"jsonrpc":"2.0","id":1,"result":result})))
    }

    fn not_found() -> Option<(u16, Value)> {
        Some((
            200,
            json!({"jsonrpc":"2.0","id":1,"error":{"code":-32004,"message":"not found"}}),
        ))
    }

    fn chain(best: u64) -> Value {
        json!({"chain_id": MAINNET_CHAIN_ID, "genesis_id": MAINNET_GENESIS_ID, "best_height": best,
              "best_id": format!("{best:064x}")})
    }

    #[test]
    fn cw1_only_explicit_not_found_means_unknown_transaction() {
        let txid = "11".repeat(32);
        let node = FakeNode::new(|m, _| match m {
            "bbc_chainInfo" => ok(chain(2000)),
            _ => not_found(),
        });
        let check = |n: &FakeNode| {
            tx_expired_unknown(&n.url, &txid, 1000, MAINNET_CHAIN_ID, MAINNET_GENESIS_ID)
        };
        assert_eq!(lookup_tx(&node.url, &txid).unwrap(), None);
        assert!(check(&node));
        assert!(!tx_expired_unknown(
            &node.url,
            &txid,
            2000,
            MAINNET_CHAIN_ID,
            MAINNET_GENESIS_ID
        ));
        assert!(!tx_expired_unknown(
            &node.url,
            &txid,
            1000,
            MAINNET_CHAIN_ID,
            &"00".repeat(32)
        ));

        let nf = json!({"jsonrpc":"2.0","id":1,"error":{"code":-32004,"message":"not found"}});
        let failures: Vec<Option<(u16, Value)>> = vec![
            None, // connection closed without a response
            Some((500, nf.clone())),
            Some((503, json!({}))),
            Some((
                200,
                json!({"error":{"code":-32007,"message":"unavailable"}}),
            )),
            Some((200, json!({"error":{"code":-32008,"message":"not found"}}))),
            Some((200, json!({"error":{"message":"not found"}}))),
            Some((
                200,
                json!({"result":null,"error":{"code":-32004,"message":"not found"}}),
            )),
            Some((200, json!({"result":null}))),
            Some((200, json!({}))),
            Some((200, json!({"result":{"height":"bad"}}))),
        ];
        for f in failures {
            let label = format!("{f:?}");
            *node.state.lock().unwrap() = Box::new(move |m, _| match m {
                "bbc_chainInfo" => ok(chain(2000)),
                _ => f.clone(),
            });
            assert!(lookup_tx(&node.url, &txid).is_err(), "{label}");
            assert!(!check(&node), "{label}");
            assert!(
                check_tx(&node.url, &txid, 120, &|| Ok(Released::No)).is_err(),
                "{label}"
            );
        }

        *node.state.lock().unwrap() = Box::new(|m, _| match m {
            "bbc_chainInfo" => ok(chain(2000)),
            "bbc_getReceipt" => ok(json!({"status":"success"})),
            _ => ok(json!({"height":100,"confirmations":1901})),
        });
        assert!(!check(&node));
        assert!(matches!(
            check_tx(&node.url, &txid, 120, &|| Ok(Released::No)),
            Ok(Some(Outcome::Confirmed))
        ));

        // Nothing listening: a connection failure is not "unknown".
        let closed = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/rpc", closed.local_addr().unwrap());
        drop(closed);
        assert!(lookup_tx(&url, &txid).is_err());
        assert!(!tx_expired_unknown(
            &url,
            &txid,
            1000,
            MAINNET_CHAIN_ID,
            MAINNET_GENESIS_ID
        ));
    }

    fn manual_payload(amount: u128) -> String {
        let mut p = vec![1u8; 32];
        p.extend_from_slice(&[2u8; 32]);
        p.extend_from_slice(&amount.to_le_bytes());
        hex::encode(p)
    }

    fn args(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn cw3_manual_release_requires_confirmation() {
        let p = manual_payload(5);
        let e = parse_args(&args(&["--manual", &p])).err().unwrap();
        assert_eq!(e.0, EXIT_NEEDS_YES);

        let (c, manual) = parse_args(&args(&["--manual", &p, "--yes"])).unwrap();
        assert!(manual);
        assert_eq!(c.entry, "release");
        assert_eq!(hex::encode(c.args), p);

        // The relayer's automatic form is unchanged.
        let (c, manual) = parse_args(&args(&[&p])).unwrap();
        assert!(!manual);
        assert_eq!(c.entry, "release");

        assert_eq!(
            parse_args(&args(&["pause"])).err().unwrap().0,
            EXIT_NEEDS_YES
        );
        assert!(parse_args(&args(&["pause", "--yes"])).is_ok());
        assert_eq!(
            parse_args(&args(&["--manual", "pause", "--yes"]))
                .err()
                .unwrap()
                .0,
            2
        );
        assert_eq!(
            parse_args(&args(&["--manual", "--manual", &p, "--yes"]))
                .err()
                .unwrap()
                .0,
            2
        );
        // Round 6: the 100 BBC manual-release cap is removed; a large amount is accepted.
        let large = manual_payload(100 * 1_000_000_000_000_000_000 + 1);
        assert!(parse_args(&args(&["--manual", &large, "--yes"])).is_ok());
        let zero = manual_payload(0);
        assert_eq!(
            parse_args(&args(&["--manual", &zero, "--yes"]))
                .err()
                .unwrap()
                .0,
            2
        );
    }

    fn chain_with_release(release_at: Option<u64>, legacy: Option<&'static str>) -> FakeNode {
        FakeNode::new(move |m, p| {
            let burn = "aa".repeat(32);
            match m {
                "bbc_chainInfo" => ok(chain(50_000)),
                "bbc_call" => {
                    assert_eq!(p["entry"], "released");
                    assert_eq!(p["args"], burn);
                    match legacy {
                        Some("bad-entry") => ok(json!({"ok":false,"output":"","error":"BadEntry"})),
                        Some("transport") => None,
                        Some("malformed") => ok(json!({"ok":true,"output":"02"})),
                        _ => ok(
                            json!({"ok":true,"output": if release_at.is_some() {"01"} else {"00"}}),
                        ),
                    }
                }
                "bbc_getLogs" => {
                    let from = p["from_height"].as_u64().unwrap();
                    let to = p["to_height"].as_u64().unwrap();
                    assert!(to >= from && to.saturating_sub(from) < 1000);
                    let items: Vec<Value> = release_at
                        .filter(|h| *h >= from && *h <= to)
                        .map(|h| json!({"height":h,"data":format!("{burn}{}", "00".repeat(48))}))
                        .into_iter()
                        .collect();
                    ok(json!({"items":items,"next_cursor":null}))
                }
                _ => None,
            }
        })
    }

    #[test]
    fn cw5_released_view_preserves_confirmation_depth() {
        let burn = "aa".repeat(32);
        let run = |n: &FakeNode| burn_released(&n.url, "bbc1vault", &burn, 50_000, 120);

        let n = chain_with_release(None, None);
        assert_eq!(run(&n).unwrap(), Released::No);
        assert_eq!(n.count("bbc_call"), 1);
        assert_eq!(n.count("bbc_getLogs"), 0);

        let n = chain_with_release(Some(3), None);
        assert_eq!(run(&n).unwrap(), Released::Yes);
        assert_eq!(n.count("bbc_getLogs"), 1);

        let n = chain_with_release(Some(50_000 - 118), None);
        assert_eq!(run(&n).unwrap(), Released::No);
        let n = chain_with_release(Some(50_000 - 119), None);
        assert_eq!(run(&n).unwrap(), Released::Yes);

        let n = chain_with_release(Some(3), Some("malformed"));
        assert!(run(&n).is_err());
        assert_eq!(n.count("bbc_getLogs"), 0);
    }

    #[test]
    fn cw5_unavailable_view_falls_back_to_bounded_logs() {
        let burn = "aa".repeat(32);
        let tip = 50_000 - 119;
        for legacy in ["bad-entry", "transport"] {
            let n = chain_with_release(Some(tip - 9_999), Some(legacy));
            assert_eq!(
                burn_released(&n.url, "bbc1vault", &burn, 50_000, 120).unwrap(),
                Released::Yes
            );

            let n = chain_with_release(Some(tip - 10_000), Some(legacy));
            assert_eq!(
                burn_released(&n.url, "bbc1vault", &burn, 50_000, 120).unwrap(),
                Released::Unknown
            );
            let calls = n.calls.lock().unwrap();
            let logs: Vec<_> = calls
                .iter()
                .filter(|(m, _)| m == "bbc_getLogs")
                .map(|(_, p)| p.clone())
                .collect();
            assert_eq!(logs.len(), 10);
            assert_eq!(logs.first().unwrap()["to_height"], tip);
            assert_eq!(logs.last().unwrap()["from_height"], tip - 9_999);
        }

        let n = chain_with_release(None, Some("bad-entry"));
        assert_eq!(
            burn_released(&n.url, "bbc1vault", &burn, 500, 120).unwrap(),
            Released::No
        );
    }

    #[test]
    fn cw6_decrypted_seed_zeroizes_on_drop() {
        use bbc_crypto::keystore::{KdfParams, decrypt_seed, encrypt_seed};
        use bbc_crypto::secret::SecretSeed;

        fn assert_zeroize_on_drop<T: zeroize::ZeroizeOnDrop>(_: &T) {}

        let password = b"test-only-password";
        let blob = encrypt_seed(
            &SecretSeed::from_bytes([7u8; 32]),
            password,
            KdfParams {
                m_cost_kib: 8 * 1024,
                t_cost: 1,
                p_cost: 1,
            },
        )
        .unwrap();
        let mut seed = decrypt_seed(&blob, password).unwrap();
        assert_zeroize_on_drop(&seed);
        assert!(std::mem::needs_drop::<SecretSeed>());
        assert_eq!(seed.expose(), &[7u8; 32]);
        seed.zeroize();
        assert_eq!(seed.expose(), &[0u8; 32]);

        let kp = keypair_from_seed(decrypt_seed(&blob, password).unwrap());
        let expected = MlDsa65Keypair::from_secret_seed(&SecretSeed::from_bytes([7u8; 32]));
        assert_eq!(sign::address(&kp), sign::address(&expected));
    }

    /// CW2-1 fake chain whose tip and release move as calls are made.
    struct DynChain {
        best: u64,
        id_salt: u64,
        released: bool,
        log_at: Option<u64>,
        info_calls: u32,
        view_calls: u32,
        log_calls: u32,
    }

    fn dyn_node(
        shared: std::sync::Arc<std::sync::Mutex<DynChain>>,
        on_call: fn(&mut DynChain, &str, u32),
    ) -> FakeNode {
        FakeNode::new(move |m, p| {
            let mut c = shared.lock().unwrap();
            let n = match m {
                "bbc_chainInfo" => {
                    c.info_calls = c.info_calls.saturating_add(1);
                    c.info_calls
                }
                "bbc_call" => {
                    c.view_calls = c.view_calls.saturating_add(1);
                    c.view_calls
                }
                "bbc_getLogs" => {
                    c.log_calls = c.log_calls.saturating_add(1);
                    c.log_calls
                }
                _ => 0,
            };
            on_call(&mut c, m, n);
            match m {
                "bbc_chainInfo" => ok(json!({
                    "chain_id": MAINNET_CHAIN_ID, "genesis_id": MAINNET_GENESIS_ID,
                    "best_height": c.best,
                    "best_id": format!("{:064x}", c.best ^ (c.id_salt << 48)),
                })),
                "bbc_call" => ok(json!({"ok": true, "output": if c.released {"01"} else {"00"}})),
                "bbc_getLogs" => {
                    let from = p["from_height"].as_u64().unwrap();
                    let to = p["to_height"].as_u64().unwrap();
                    let burn = "aa".repeat(32);
                    let items: Vec<Value> = c
                        .log_at
                        .filter(|h| *h >= from && *h <= to)
                        .map(|h| json!({"height": h, "data": format!("{burn}{}", "00".repeat(48))}))
                        .into_iter()
                        .collect();
                    ok(json!({"items": items, "next_cursor": null}))
                }
                _ => None,
            }
        })
    }

    fn dyn_chain(
        released: bool,
        log_at: Option<u64>,
    ) -> std::sync::Arc<std::sync::Mutex<DynChain>> {
        std::sync::Arc::new(std::sync::Mutex::new(DynChain {
            best: 50_000,
            id_salt: 0,
            released,
            log_at,
            info_calls: 0,
            view_calls: 0,
            log_calls: 0,
        }))
    }

    #[test]
    fn cw21_reorg_between_view_and_tail_scan_is_pending() {
        let burn = "aa".repeat(32);
        // HoS probe: first view sees a recent release; a reorg removes it before the tail
        // scan; it is re-included above the scanned tail; the second view sees it again.
        let c = dyn_chain(true, Some(49_995));
        let n = dyn_node(c.clone(), |c, m, k| {
            if m == "bbc_getLogs" && k == 1 {
                c.released = false;
                c.log_at = None;
                c.id_salt = 1;
            }
            if m == "bbc_call" && k == 2 {
                c.best = c.best.saturating_add(2);
                c.released = true;
                c.log_at = Some(c.best);
            }
        });
        // Not confirmed: the re-included release is found at the new tip with 1 confirmation.
        assert_eq!(
            burn_released(&n.url, "bbc1vault", &burn, 50_000, 120).unwrap(),
            Released::No
        );

        // Control: stable tip, deep release, confirmed.
        let c = dyn_chain(true, Some(10));
        let n = dyn_node(c, |_, _, _| {});
        assert_eq!(
            burn_released(&n.url, "bbc1vault", &burn, 50_000, 120).unwrap(),
            Released::Yes
        );
    }

    #[test]
    fn cw21_same_height_reorg_is_pending() {
        let burn = "aa".repeat(32);
        let c = dyn_chain(true, Some(10));
        let n = dyn_node(c, |c, m, k| {
            if m == "bbc_chainInfo" && k == 3 {
                c.id_salt = 2; // same height, different block id
            }
        });
        assert_eq!(
            burn_released(&n.url, "bbc1vault", &burn, 50_000, 120).unwrap(),
            Released::Unknown
        );
    }

    #[test]
    fn cw21_tip_growth_during_check_is_pending_unless_log_found() {
        let burn = "aa".repeat(32);
        let c = dyn_chain(true, Some(10));
        let n = dyn_node(c, |c, m, k| {
            if m == "bbc_chainInfo" && k == 2 {
                c.best = c.best.saturating_add(3);
            }
        });
        assert_eq!(
            burn_released(&n.url, "bbc1vault", &burn, 50_000, 120).unwrap(),
            Released::Unknown
        );

        // Missing best_id fails closed.
        let n = FakeNode::new(|m, _| match m {
            "bbc_chainInfo" => ok(json!({"chain_id": MAINNET_CHAIN_ID,
                "genesis_id": MAINNET_GENESIS_ID, "best_height": 50_000})),
            "bbc_call" => ok(json!({"ok": true, "output": "01"})),
            _ => ok(json!({"items": [], "next_cursor": null})),
        });
        assert!(burn_released(&n.url, "bbc1vault", &burn, 50_000, 120).is_err());
    }
    #[test]
    fn r3_prebroadcast_recheck_skips_released_burn() {
        let burn = "aa".repeat(32);
        let run = |n: &FakeNode| prebroadcast_release_check(&n.url, "bbc1vault", &burn, 120);

        // Not released: broadcast.
        let n = chain_with_release(None, None);
        assert_eq!(run(&n).unwrap(), PreBroadcast::Send);

        // Released deep (log at height 3, tip 50,000): already released, do not broadcast.
        let n = chain_with_release(Some(3), None);
        assert_eq!(run(&n).unwrap(), PreBroadcast::AlreadyReleased);

        // Released, but only 2 confirmations deep: do not broadcast, stay pending.
        let n = chain_with_release(Some(50_000 - 1), None);
        assert_eq!(run(&n).unwrap(), PreBroadcast::ReleasedUnconfirmed);

        // View unavailable or malformed: error, so the caller does not broadcast.
        for legacy in ["bad-entry", "transport", "malformed"] {
            let n = chain_with_release(None, Some(legacy));
            assert!(run(&n).is_err(), "{legacy}");
        }
    }

    #[test]
    fn r3s1_shallow_release_prints_no_txid_and_reorg_out_then_broadcasts() {
        let c = dyn_chain(true, Some(49_998));
        let n = dyn_node(c.clone(), |_, _, _| {});
        let burn = "aa".repeat(32);
        let txid = "bb".repeat(32);
        let broadcasts = std::cell::Cell::new(0);
        let run = |ambiguous: bool| {
            let mut out = Vec::new();
            let result = prebroadcast_send(
                &n.url,
                "bbc1vault",
                ("release", &burn),
                120,
                (&txid, 50_500),
                &mut out,
                || {
                    broadcasts.set(broadcasts.get() + 1);
                    if ambiguous {
                        Err("broadcast response lost".into())
                    } else {
                        Ok(json!({}))
                    }
                },
            );
            (result, String::from_utf8(out).unwrap())
        };

        // Shallow release: exit 5 without txid or valid_until, and no broadcast.
        let (result, out) = run(false);
        assert!(matches!(result, Err(SendError::Unsent(EXIT_PENDING, _))));
        assert_eq!(out, "broadcast none\nrelease_status pending\n");
        assert_eq!(broadcasts.get(), 0);

        // A deep release: already released, still nothing identifying a transaction.
        c.lock().unwrap().log_at = Some(10);
        let (result, out) = run(false);
        assert!(matches!(result, Err(SendError::AlreadyReleased)));
        assert_eq!(out, "");
        assert_eq!(broadcasts.get(), 0);

        // The shallow release disappears in a reorg: the next run broadcasts.
        {
            let mut c = c.lock().unwrap();
            c.released = false;
            c.log_at = None;
            c.id_salt = 1;
        }
        let (result, out) = run(false);
        assert!(result.is_ok());
        assert_eq!(out, format!("txid {txid}\nvalid_until 50500\n"));
        assert_eq!(broadcasts.get(), 1);

        // An ambiguous broadcast error keeps the tracking lines.
        let (result, out) = run(true);
        assert!(matches!(result, Err(SendError::Broadcast(_))));
        assert_eq!(out, format!("txid {txid}\nvalid_until 50500\n"));
    }

    #[test]
    fn r5_6_expected_operator_address_must_match_derived_key() {
        let kp = MlDsa65Keypair::from_secret_seed(&bbc_crypto::secret::SecretSeed::from_bytes(
            [9u8; 32],
        ));
        let me = sign::address(&kp);
        let other = sign::address(&MlDsa65Keypair::from_secret_seed(
            &bbc_crypto::secret::SecretSeed::from_bytes([10u8; 32]),
        ));
        let mine = me.encode(Network::Regtest);
        assert_eq!(
            check_expected_operator(Some(&mine), &me, Network::Regtest).unwrap(),
            mine
        );
        // Uppercase input is normalised.
        assert!(
            check_expected_operator(Some(&mine.to_ascii_uppercase()), &me, Network::Regtest)
                .is_ok()
        );
        for unset in [None, Some(""), Some("   ")] {
            let e = check_expected_operator(unset, &me, Network::Regtest).unwrap_err();
            assert!(e.contains("EXPECTED_OPERATOR_ADDRESS is required"), "{e}");
        }
        let e =
            check_expected_operator(Some(&other.encode(Network::Regtest)), &me, Network::Regtest)
                .unwrap_err();
        assert!(
            e.contains("does not match EXPECTED_OPERATOR_ADDRESS"),
            "{e}"
        );
        // A mainnet-prefixed address is not valid on regtest.
        let e = check_expected_operator(Some(&me.encode(Network::Mainnet)), &me, Network::Regtest)
            .unwrap_err();
        assert!(e.contains("not a valid address"), "{e}");
        assert!(check_expected_operator(Some("not-an-address"), &me, Network::Regtest).is_err());
    }
}
