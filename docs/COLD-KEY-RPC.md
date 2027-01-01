# Cold-key RPC access

### Cold-key RPC access (R6-3)

The current `bbc-bridge-signer` needs live loopback `BBC_RPC` access: it reads the chain info, nonce and fees, simulates the call, broadcasts it and waits for confirmation. A USB-only transfer cannot complete a BBC vault transaction with this signer. The cold machine is normally offline; connect it only for the signing session.

Preferred procedure: use a temporary SSH tunnel to a trusted BBC node controlled by the user.

1. On the cold machine, verify the reviewed signer hash, wrapper, vault address and `EXPECTED_OPERATOR_ADDRESS`. Keep the cold key only on that machine.
2. Connect the cold machine to the network and open a local-only tunnel:
   `ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -L 127.0.0.1:18997:127.0.0.1:<TRUSTED_NODE_RPC_PORT> <OPERATOR>@<TRUSTED_BBC_NODE>`
   Use a dedicated, restricted SSH account, check the node's previously verified SSH host key, and leave the node RPC bound to loopback.
3. Set the cold wrapper to `BBC_RPC=http://127.0.0.1:18997/rpc`. Verify the chain id, genesis id and vault code hash independently against the pinned values.
4. Run the wrapper with `--dry-run` first. Check the operator, payload, recipient and amount, then run the actual operation without `--dry-run` and without changing the payload.
5. Record the txid. A pending result means the transaction may already have been broadcast: check that txid before retrying.
6. Close the tunnel, confirm that the local port is closed, and disconnect the cold machine, including after an error.
7. If the tunnel or node is unavailable, or the chain checks fail, do not sign. Do not fall back to a public RPC.

**Dry runs and pending results.** The wrapper template accepts --dry-run:
`release-opN.sh --dry-run --manual <payload> --yes` or `release-opN.sh --dry-run pause --yes`.
The option runs the signer with DRY_RUN=1; remove it to send the same operation. Setting DRY_RUN=1 in the shell before calling the original wrapper does not work, because that wrapper overwrites it with DRY_RUN=0.
A successful signer dry run exits **10**. Exit **5** means the result is pending. If it includes a txid, record that txid and check the receipt through the node before retrying. Exit **5** can also occur without a txid, with `broadcast none`, for example when a dry run finds that a previous release is unresolved. In that case, this invocation broadcast nothing; resolve the previous transaction before retrying. A dry run for a burn that was already released can exit **0** with `release_status already_released`, without broadcasting anything.
The signer checks the chain id and genesis id, but it does not read or verify the vault's code hash. Verify that hash separately with bbc_getAccount before every cold signing session. A different vault requires a different wrapper or an updated VAULT value.

**Tunnel requirements.** The signer needs nonce and fee data from a live node, so keep the tunnel open through the dry run and the actual operation. Use a dedicated SSH key and restrict the SSH account to forwarding to the trusted node's loopback RPC port (AllowTcpForwarding local, PermitOpen 127.0.0.1:<TRUSTED_NODE_RPC_PORT>). Save the tunnel process id and close it in a cleanup handler.

Fully offline alternative: this would require a new split workflow in which the offline signer produces a signed transaction and a separate online machine broadcasts it. The current `bbc-bridge-signer` does not implement that workflow, so do not plan to use it until it is implemented, reviewed and rehearsed.

**Regtest rehearsal plan (performed on an isolated regtest chain; see result below):**

1. Use a separate BBC regtest deployment and throwaway regtest keys, with the final candidate vault and signer builds. Do not use the running round 4 relayers or mainnet keys. Record the commit and binary hashes.
2. Prepare a finalized Base Sepolia burn, or use the regtest manual-release path with a recorded test payload, and cast a first vote from one hot operator.
3. Open the temporary tunnel from the cold rehearsal machine. Verify regtest chain id 3149922307, its genesis id and the vault code hash.
4. Close the tunnel and run the cold signer once with `DRY_RUN=1`: it must fail without sending. Reopen it and check that a wrong chain id/genesis and a wrong `EXPECTED_OPERATOR_ADDRESS` are each refused.
5. Run a successful dry run, then complete a pause vote through the tunnel. Mine confirmations and verify `paused()` is 1; unpause with two votes.
6. Complete one release through the tunnel, mine confirmations and verify the txid, receipt, released view and balance changes.
7. On a separate vault, cast a first `enter_wind_down` vote, verify the pending-vote alert and `wind_down_vote()`, cancel it, then cast two fresh votes and verify the cutoff.
8. Close the tunnel and verify that the cold machine is offline again. Record timings, txids and any failures. Treat the cold procedure as ready only if every step passes.

**Cold-key regtest rehearsal result:** Completed on an isolated BBC regtest chain with op3 as the cold key and a temporary SSH tunnel. A closed tunnel, wrong chain id, wrong genesis and wrong expected operator were refused without changing the operator nonce. Through the tunnel, two operators completed a pause, an unpause, a 0.5 BBC manual release and a wind-down; the first wind-down vote was cancelled and two fresh votes completed it. The tunnel was closed at the end, including after errors in the rehearsal harness.
This rehearsal ran the cold signer, SSH server and node on one machine, used a synthetic manual-release payload and sent no Base transaction. It did not test physically disconnecting a separate cold machine, a finalized Base burn, or cold EIP-712 claim signing. Repeat the procedure with the actual cold machine before relying on it for mainnet.
The default vault build contains placeholder operators and refuses every call. A deployed rehearsal vault must be rebuilt and pinned with its own throwaway operator addresses. A new pin for another regtest chain must not replace earlier pins; scripts/vault-pin.mjs selects among regtest pins by genesis id.
The temporary SSH server configuration (authorized_keys options and sshd settings) was removed after this rehearsal and could not be recovered. The saved SSH log confirms that the server listened only on loopback, but it does not show the forwarding restrictions. No saved record shows a test of a forbidden forwarding destination, so the restriction to a single port could not be independently verified.
Monitoring: this rehearsal emitted its pending-vote alert from the rehearsal script after reading wind_down_vote() and the VaultVote event. Operators still need to configure monitoring that raises an actual notification.
