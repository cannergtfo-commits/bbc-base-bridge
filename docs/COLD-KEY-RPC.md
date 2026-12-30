# Cold-key RPC access

### Cold-key RPC access (R6-3)

The current `bbc-bridge-signer` needs live loopback `BBC_RPC` access: it reads the chain info, nonce and fees, simulates the call, broadcasts it and waits for confirmation. A USB-only transfer cannot complete a BBC vault transaction with this signer. The cold machine is normally offline; connect it only for the signing session.

Preferred procedure: use a temporary SSH tunnel to a trusted BBC node controlled by the user.

1. On the cold machine, verify the reviewed signer hash, wrapper, vault address and `EXPECTED_OPERATOR_ADDRESS`. Keep the cold key only on that machine.
2. Connect the cold machine to the network and open a local-only tunnel:
   `ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -L 127.0.0.1:18997:127.0.0.1:<TRUSTED_NODE_RPC_PORT> <OPERATOR>@<TRUSTED_BBC_NODE>`
   Use a dedicated, restricted SSH account, check the node's previously verified SSH host key, and leave the node RPC bound to loopback.
3. Set the cold wrapper to `BBC_RPC=http://127.0.0.1:18997/rpc`. Verify the chain id, genesis id and vault code hash independently against the pinned values.
4. Run the signer with `DRY_RUN=1` first. Check the operator, payload, recipient and amount, then run the actual operation without changing the payload.
5. Record the txid. A pending result means the transaction may already have been broadcast: check that txid before retrying.
6. Close the tunnel, confirm that the local port is closed, and disconnect the cold machine, including after an error.
7. If the tunnel or node is unavailable, or the chain checks fail, do not sign. Do not fall back to a public RPC.

Fully offline alternative: this would require a new split workflow in which the offline signer produces a signed transaction and a separate online machine broadcasts it. The current `bbc-bridge-signer` does not implement that workflow, so do not plan to use it until it is implemented, reviewed and rehearsed.

**Regtest rehearsal plan (not yet performed):**

1. Use a separate BBC regtest deployment and throwaway regtest keys, with the final candidate vault and signer builds. Do not use the running round 4 relayers or mainnet keys. Record the commit and binary hashes.
2. Prepare a finalized Base Sepolia burn, or use the regtest manual-release path with a recorded test payload, and cast a first vote from one hot operator.
3. Open the temporary tunnel from the cold rehearsal machine. Verify regtest chain id 3149922307, its genesis id and the vault code hash.
4. Close the tunnel and run the cold signer once with `DRY_RUN=1`: it must fail without sending. Reopen it and check that a wrong chain id/genesis and a wrong `EXPECTED_OPERATOR_ADDRESS` are each refused.
5. Run a successful dry run, then complete a pause vote through the tunnel. Mine confirmations and verify `paused()` is 1; unpause with two votes.
6. Complete one release through the tunnel, mine confirmations and verify the txid, receipt, released view and balance changes.
7. On a separate vault, cast a first `enter_wind_down` vote, verify the pending-vote alert and `wind_down_vote()`, cancel it, then cast two fresh votes and verify the cutoff.
8. Close the tunnel and verify that the cold machine is offline again. Record timings, txids and any failures. Treat the cold procedure as ready only if every step passes.
