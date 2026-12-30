//! R5-6: the signer refuses to sign unless the decrypted keystore's BBC address equals
//! EXPECTED_OPERATOR_ADDRESS. Uses a throwaway test keystore and a closed loopback port,
//! so nothing can be broadcast.
#![allow(missing_docs)]
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::Command;

use bbc_crypto::Network;
use bbc_crypto::secret::SecretSeed;
use bbc_crypto::sig::signing::MlDsa65Keypair;
use bbc_sdk::sign;

struct Fixture {
    dir: PathBuf,
    mine: String,
    other: String,
}

fn fixture(tag: &str) -> Fixture {
    use bbc_crypto::keystore::{KdfParams, encrypt_seed};
    let dir = std::env::temp_dir().join(format!("bbc-signer-r56-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let params = KdfParams {
        m_cost_kib: 8 * 1024,
        t_cost: 1,
        p_cost: 1,
    };
    let seed = SecretSeed::from_bytes([21u8; 32]);
    let blob = encrypt_seed(&seed, b"test-only-password", params).unwrap();
    std::fs::write(dir.join("op.bbckeys"), blob).unwrap();
    std::fs::write(dir.join("op.pass"), b"test-only-password\n").unwrap();
    for f in ["op.bbckeys", "op.pass"] {
        std::fs::set_permissions(dir.join(f), std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    let mine = sign::address(&MlDsa65Keypair::from_secret_seed(&seed)).encode(Network::Regtest);
    let other = sign::address(&MlDsa65Keypair::from_secret_seed(&SecretSeed::from_bytes(
        [22u8; 32],
    )))
    .encode(Network::Regtest);
    Fixture { dir, mine, other }
}

fn run(f: &Fixture, args: &[&str], expected: Option<&str>) -> (i32, String, String) {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_bbc-bridge-signer"));
    cmd.env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("KEYSTORE_FILE", f.dir.join("op.bbckeys"))
        .env("KEYSTORE_PASSWORD_FILE", f.dir.join("op.pass"))
        .env("BBC_NETWORK", "regtest")
        .env("BBC_CHAIN_ID", "3149922307")
        .env(
            "BBC_GENESIS_ID",
            "f1bf1c872a1dab376f182713cbd709759e9328e381027442f30eb0de056a5104",
        )
        .env(
            "VAULT",
            "rbbc1qq4txgctck7x8c4768s8a7039rphevjtmwrhesn42h5z2a7xjwx4c3uvtrq",
        )
        // Closed port: any run that gets past the address check fails with an RPC error.
        .env("BBC_RPC", "http://127.0.0.1:9/rpc")
        .env("DRY_RUN", "0")
        .args(args);
    if let Some(e) = expected {
        cmd.env("EXPECTED_OPERATOR_ADDRESS", e);
    }
    let out = cmd.output().unwrap();
    (
        out.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

const PAYLOAD: &str = "1111111111111111111111111111111111111111111111111111111111111111222222222222222222222222222222222222222222222222222222222222222201000000000000000000000000000000";

fn assert_refused(r: (i32, String, String), why: &str) {
    let (code, out, err) = r;
    assert_eq!(code, 2, "stdout: {out}\nstderr: {err}");
    assert!(err.contains(why), "stderr: {err}");
    assert!(!out.contains("txid"), "txid printed: {out}");
    assert!(!out.contains("operator "), "operator printed: {out}");
}

#[test]
fn r5_6_match_passes_the_address_check_on_release_and_pause() {
    let f = fixture("match");
    for args in [
        &[PAYLOAD][..],
        &["pause", "--yes"][..],
        &["unpause", "--yes"][..],
    ] {
        let (code, out, err) = run(&f, args, Some(&f.mine));
        // Past the check: the closed RPC port gives exit 4, and the operator line is printed.
        assert_eq!(code, 4, "{args:?} stdout: {out}\nstderr: {err}");
        assert!(out.contains(&format!("operator {}", f.mine)), "{out}");
        assert!(!err.contains("EXPECTED_OPERATOR_ADDRESS"), "{err}");
        assert!(!out.contains("txid"), "{out}");
    }
    std::fs::remove_dir_all(&f.dir).unwrap();
}

#[test]
fn r5_6_mismatch_refuses_before_signing() {
    let f = fixture("mismatch");
    for args in [
        &[PAYLOAD][..],
        &["--manual", PAYLOAD, "--yes"][..],
        &["pause", "--yes"][..],
        &["unpause", "--yes"][..],
    ] {
        assert_refused(
            run(&f, args, Some(&f.other)),
            "does not match EXPECTED_OPERATOR_ADDRESS",
        );
    }
    std::fs::remove_dir_all(&f.dir).unwrap();
}

#[test]
fn r5_6_unset_or_empty_expected_address_refuses() {
    let f = fixture("unset");
    for args in [&[PAYLOAD][..], &["pause", "--yes"][..]] {
        assert_refused(run(&f, args, None), "EXPECTED_OPERATOR_ADDRESS is required");
        assert_refused(
            run(&f, args, Some("")),
            "EXPECTED_OPERATOR_ADDRESS is required",
        );
    }
    std::fs::remove_dir_all(&f.dir).unwrap();
}
