//! Regtest-only tool that locks BBC into the bridge vault.
//!
//! usage: e2e-lock lock <rpc> <keystore> <password-file> <vault> <evm-address> <amount-base-units> [--dry-run]
//!
//! Exit codes: 0 success (including a successful dry run), 2 bad arguments/config,
//! 3 simulation refused or reverted, 4 RPC failure.
#![allow(missing_docs)]

use std::io::{Read, Write};
use std::net::TcpStream;
use std::process::exit;
use std::time::Duration;

use bbc_crypto::{Address, Hash32, Network};
use bbc_sdk::sign;
use bbc_types::encode::Canonical;
use bbc_types::{Action, Amount, TxBody};
use serde_json::{Value, json};
use zeroize::Zeroize;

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

const REGTEST_CHAIN_ID: u32 = 3_149_922_307;
const MAX_DEPOSIT: u128 = 100_000_000_000_000_000;
const USAGE: &str = "usage: e2e-lock lock <rpc> <keystore> <password-file> <vault> <evm-address> <amount-base-units> [--dry-run]";

#[derive(Debug, PartialEq, Eq)]
struct LockArgs {
    rpc: String,
    keystore: String,
    password: String,
    vault: String,
    evm: [u8; 20],
    amount: u128,
    dry_run: bool,
}

type Failure = (i32, String);

fn parse(argv: &[String]) -> Result<LockArgs, Failure> {
    let bad = |m: &str| (2, format!("{m}; {USAGE}"));
    let mut dry_run = false;
    let mut pos: Vec<&str> = Vec::new();
    for a in argv {
        if a == "--dry-run" {
            if dry_run {
                return Err(bad("repeated --dry-run"));
            }
            dry_run = true;
        } else if a.starts_with("--") {
            return Err(bad("unknown option"));
        } else {
            pos.push(a.as_str());
        }
    }
    let [cmd, rpc, keystore, password, vault, evm, amount] = pos.as_slice() else {
        return Err(bad("wrong number of arguments"));
    };
    if *cmd != "lock" {
        return Err(bad("only the lock command is supported"));
    }
    let evm_hex = evm.strip_prefix("0x").unwrap_or(evm);
    let evm: [u8; 20] = hex::decode(evm_hex)
        .ok()
        .and_then(|b| b.try_into().ok())
        .ok_or_else(|| bad("evm address must be 20 bytes"))?;
    if amount.is_empty() || !amount.bytes().all(|b| b.is_ascii_digit()) {
        return Err(bad("amount must be an integer number of base units"));
    }
    let amount = amount
        .parse::<u128>()
        .map_err(|_| bad("amount out of range"))?;
    Ok(LockArgs {
        rpc: (*rpc).to_string(),
        keystore: (*keystore).to_string(),
        password: (*password).to_string(),
        vault: (*vault).to_string(),
        evm,
        amount,
        dry_run,
    })
}

/// Simulate, and broadcast only after a successful simulation when this is not a dry run.
fn simulate_and_send(
    dry_run: bool,
    raw: &str,
    txid: &str,
    mut call: impl FnMut(&str, Value) -> Result<Value, String>,
) -> Result<Value, Failure> {
    let sim = call("bbc_simulate", json!({"tx": raw}))
        .map_err(|e| (4, format!("simulation failed, not sending: {e}")))?;
    let ok = sim.get("ok").and_then(Value::as_bool) == Some(true);
    let status = sim.get("status").and_then(Value::as_str).unwrap_or("");
    if !ok || status != "success" {
        let revert = sim.get("revert_data").and_then(Value::as_str).unwrap_or("");
        return Err((
            3,
            format!("simulate failed: ok={ok} status={status} revert={revert}; not sending"),
        ));
    }
    let needed = sim
        .get("storage_deposit_needed")
        .and_then(Value::as_str)
        .and_then(|s| s.parse::<u128>().ok())
        .ok_or((
            3,
            "simulation has no valid storage deposit; not sending".to_string(),
        ))?;
    if needed > MAX_DEPOSIT {
        return Err((
            3,
            "storage deposit needed exceeds limit; not sending".into(),
        ));
    }
    if dry_run {
        return Ok(
            json!({"dry_run": true, "broadcast": false, "txid": txid, "storage_deposit": needed.to_string()}),
        );
    }
    call("bbc_sendRawTransaction", json!({"tx": raw}))
        .map_err(|e| (4, format!("broadcast failed for txid {txid}: {e}")))?;
    Ok(json!({"txid": txid}))
}

fn load_key(
    keystore: &str,
    password: &str,
) -> Result<bbc_crypto::sig::signing::MlDsa65Keypair, Failure> {
    check_private_file(keystore, "keystore").map_err(|e| (2, e))?;
    check_private_file(password, "password file").map_err(|e| (2, e))?;
    let blob = std::fs::read(keystore).map_err(|_| (2, "cannot read keystore".to_string()))?;
    let mut pass = zeroize::Zeroizing::new(
        std::fs::read(password).map_err(|_| (2, "cannot read password file".to_string()))?,
    );
    while matches!(pass.last(), Some(b'\n' | b'\r')) {
        pass.pop();
    }
    let seed = bbc_crypto::keystore::decrypt_seed(&blob, &pass);
    pass.zeroize();
    let seed = seed.map_err(|_| (2, "keystore rejected".to_string()))?;
    Ok(bbc_crypto::sig::signing::MlDsa65Keypair::from_secret_seed(
        &seed,
    ))
}

fn required_genesis(pin: Result<String, std::env::VarError>) -> Result<String, Failure> {
    let pin = pin.map_err(|_| (2, "BBC_GENESIS_ID is required; refusing".to_string()))?;
    let pin = pin.trim();
    if pin.is_empty() {
        return Err((2, "BBC_GENESIS_ID is required; refusing".into()));
    }
    Ok(pin.to_string())
}

fn check_genesis(pin: &str, genesis: &str) -> Result<Hash32, Failure> {
    let expected = hex32(pin).ok_or((2, "BBC_GENESIS_ID is not a valid genesis id".to_string()))?;
    let actual = hex32(genesis).ok_or((4, "chainInfo: bad genesis_id".to_string()))?;
    if expected != actual {
        return Err((2, "node genesis does not match BBC_GENESIS_ID".into()));
    }
    Ok(actual)
}

fn run(argv: &[String]) -> Result<Value, Failure> {
    let a = parse(argv)?;
    let pin = required_genesis(std::env::var("BBC_GENESIS_ID"))?;
    let rpc_err = |e: String| (4, e);
    let vault = Address::decode(&a.vault, Network::Regtest)
        .map_err(|_| (2, "vault is not a regtest address".to_string()))?;
    let info = rpc(&a.rpc, "bbc_chainInfo", json!({})).map_err(rpc_err)?;
    if info.get("network").and_then(Value::as_str) != Some("regtest")
        || info.get("chain_id").and_then(Value::as_u64) != Some(u64::from(REGTEST_CHAIN_ID))
    {
        return Err((2, "node is not BBC regtest; refusing".into()));
    }
    let genesis = info
        .get("genesis_id")
        .and_then(Value::as_str)
        .ok_or((4, "chainInfo: no genesis_id".to_string()))?;
    let genesis = check_genesis(&pin, genesis)?;
    let best = info
        .get("best_height")
        .and_then(Value::as_u64)
        .ok_or((4, "chainInfo: no best_height".to_string()))?;
    let kp = load_key(&a.keystore, &a.password)?;
    let me = sign::address(&kp);
    let acct = rpc(
        &a.rpc,
        "bbc_getAccount",
        json!({"address": me.encode(Network::Regtest)}),
    )
    .map_err(rpc_err)?;
    let nonce = acct
        .get("next_nonce")
        .and_then(Value::as_u64)
        .ok_or((4, "account: no next_nonce".to_string()))?;
    let include_pk = acct.get("key_scheme").map(Value::is_null).unwrap_or(true);
    let fee = rpc(&a.rpc, "bbc_estimateFee", json!({})).map_err(rpc_err)?;
    let dec = |k: &str| -> Result<u128, Failure> {
        fee.get(k)
            .and_then(Value::as_str)
            .and_then(|s| s.parse().ok())
            .ok_or((4, format!("estimateFee: bad field {k}")))
    };
    let body = TxBody {
        chain_id: REGTEST_CHAIN_ID,
        sender: me,
        nonce,
        valid_until: best.saturating_add(500),
        gas_limit: 3_000_000,
        max_fee_per_gas: dec("max_fee_per_gas")?,
        max_priority_fee_per_gas: dec("tip_normal")?,
        action: Action::CallContract {
            contract: vault,
            value: Amount(a.amount),
            entry: b"lock".to_vec(),
            args: a.evm.to_vec(),
        },
        max_storage_deposit: MAX_DEPOSIT,
    };
    let txid = body.txid().to_hex();
    let signed = sign::sign(&kp, body, &genesis, include_pk)
        .map_err(|_| (2, "signing failed".to_string()))?;
    let raw = hex::encode(signed.to_canonical_bytes());
    simulate_and_send(a.dry_run, &raw, &txid, |m, p| rpc(&a.rpc, m, p))
}

fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    match run(&argv) {
        Ok(v) => println!("{v}"),
        Err((code, msg)) => {
            eprintln!("error: {msg}");
            exit(code);
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::indexing_slicing)]
mod tests {
    use super::*;

    fn args(extra: &[&str]) -> Vec<String> {
        let mut v: Vec<String> = [
            "lock",
            "http://127.0.0.1:1/rpc",
            "k",
            "p",
            "v",
            "0x5359aC55DD476fc044122abeE0cfcc9FF63cB548",
            "250000000000000000",
        ]
        .iter()
        .map(|s| (*s).to_string())
        .collect();
        v.extend(extra.iter().map(|s| (*s).to_string()));
        v
    }

    #[test]
    fn parses_lock_and_dry_run_and_rejects_extra_arguments() {
        assert!(!parse(&args(&[])).unwrap().dry_run);
        assert!(parse(&args(&["--dry-run"])).unwrap().dry_run);
        let mut front = vec!["--dry-run".to_string()];
        front.extend(args(&[]));
        assert!(parse(&front).unwrap().dry_run);
        for extra in [&["dry"][..], &["--dryrun"], &["--dry-run", "--dry-run"]] {
            assert_eq!(parse(&args(extra)).unwrap_err().0, 2);
        }
    }

    fn run_with(dry: bool, sim: Result<Value, String>) -> (Result<Value, Failure>, Vec<String>) {
        let mut calls = Vec::new();
        let r = simulate_and_send(dry, "00", "abcd", |m, _| {
            calls.push(m.to_string());
            if m == "bbc_simulate" {
                sim.clone()
            } else {
                Ok(json!({"txid": "abcd"}))
            }
        });
        (r, calls)
    }

    #[test]
    fn simulation_failure_is_an_error_and_never_broadcasts() {
        for dry in [false, true] {
            for sim in [
                json!({"ok": true, "status": "reverted", "revert_data": "09000000"}),
                json!({"ok": false, "status": "success"}),
                json!({"ok": true}),
                json!(null),
                json!({"ok": true, "status": "success"}),
                json!({"ok": true, "status": "success", "storage_deposit_needed": "100000000000000001"}),
            ] {
                let (r, calls) = run_with(dry, Ok(sim));
                assert_eq!(r.unwrap_err().0, 3);
                assert_eq!(calls, vec!["bbc_simulate"]);
            }
            let (r, calls) = run_with(dry, Err("transport".into()));
            assert_eq!(r.unwrap_err().0, 4);
            assert_eq!(calls, vec!["bbc_simulate"]);
        }
    }

    #[test]
    fn dry_run_never_broadcasts_and_normal_run_broadcasts_once() {
        let sim = json!({"ok": true, "status": "success", "storage_deposit_needed": "5"});
        let (r, calls) = run_with(true, Ok(sim.clone()));
        assert_eq!(r.unwrap()["broadcast"], false);
        assert_eq!(calls, vec!["bbc_simulate"]);
        let (r, calls) = run_with(false, Ok(sim));
        assert_eq!(r.unwrap()["txid"], "abcd");
        assert_eq!(calls, vec!["bbc_simulate", "bbc_sendRawTransaction"]);
    }

    #[test]
    fn genesis_pin_is_required_and_must_match() {
        if let Ok(mode) = std::env::var("E2E_LOCK_GENESIS_TEST_CHILD") {
            for dry in [false, true] {
                let mut a = args(if dry { &["--dry-run"] } else { &[] });
                a[4] = "rbbc1qqg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zjep2tt".into();
                let (code, message) = run(&a).unwrap_err();
                if mode == "missing" || mode == "empty" {
                    assert_eq!(code, 2);
                    assert!(message.contains("BBC_GENESIS_ID is required"), "{message}");
                } else {
                    // With a pin, the tool proceeds to RPC (unreachable local port).
                    assert_eq!(code, 4, "{message}");
                }
            }
            return;
        }
        let genesis = "f1bf1c872a1dab376f182713cbd709759e9328e381027442f30eb0de056a5104";
        for (mode, value) in [
            ("missing", None),
            ("empty", Some(" ")),
            ("present", Some(genesis)),
        ] {
            let mut cmd = std::process::Command::new(std::env::current_exe().unwrap());
            cmd.args([
                "--exact",
                "tests::genesis_pin_is_required_and_must_match",
                "--nocapture",
            ])
            .env("E2E_LOCK_GENESIS_TEST_CHILD", mode)
            .env_remove("BBC_GENESIS_ID");
            if let Some(value) = value {
                cmd.env("BBC_GENESIS_ID", value);
            }
            let out = cmd.output().unwrap();
            assert!(
                out.status.success(),
                "{mode}: {}\n{}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            );
            assert!(String::from_utf8_lossy(&out.stdout).contains("1 passed"));
        }
        assert!(required_genesis(Err(std::env::VarError::NotUnicode("x".into()))).is_err());
        assert!(check_genesis(genesis, genesis).is_ok());
        assert!(check_genesis(&format!("0x{}", genesis.to_uppercase()), genesis).is_ok());
        assert_eq!(check_genesis(&"11".repeat(32), genesis).unwrap_err().0, 2);
        assert_eq!(check_genesis("bad", genesis).unwrap_err().0, 2);
    }
}
