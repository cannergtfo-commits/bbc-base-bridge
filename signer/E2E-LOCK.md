# e2e-lock

Regtest-only replacement for the `lock` command of the earlier `e2e-bbc-tool`, whose source
was not available. The other commands of that tool are not included.

```text
e2e-lock lock <rpc> <keystore> <password-file> <vault> <evm-address> <amount-base-units> [--dry-run]
```

The tool simulates every lock first. If the simulation fails, it exits non-zero and sends
nothing. `--dry-run` simulates and prints the result, and never broadcasts. The environment variable `BBC_GENESIS_ID` is required, including for dry runs. The tool exits 2 before any RPC
if it is missing, empty, or invalid, and refuses to lock if the node's genesis differs. Only loopback RPCs are accepted.

Exit codes: 0 success or successful dry run; 2 bad arguments or configuration;
3 simulation refused or reverted; 4 RPC failure.
