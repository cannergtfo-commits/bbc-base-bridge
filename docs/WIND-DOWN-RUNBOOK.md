# Wind-down operating procedure

The guardian and every Safe signer **must** use `deploy/winddown-calldata.mjs` to generate every `enterWindDown` and `raiseCutoff` transaction. Do not encode these calls by hand. If the helper refuses, do not send a transaction.

1. Enter wind-down on the BBC vault first with a 2-of-3 operator vote. The vault and Base wind-down are both permanent.
2. With `BBC_RPC` set, run `node deploy/winddown-calldata.mjs <deployment.json> --wait`. The helper checks the pinned chains and vault and waits for finality.
3. Check the output's chain, token address and cutoff against the deployment record and the vault's `wind_down()` view. Send the output's `transaction` from the guardian, or have the Safe schedule and, after the delay, execute the output's `timelock` transactions.
4. Immediately after the Base transaction, run `node deploy/verify.mjs <deployment.json> --post-launch`. It must report that the Base and vault wind-down states and cutoffs are exactly equal.

### Recovery if the Base cutoff is too low

If the guardian enters a cutoff below the vault's `cutoff_nonce`, earlier unclaimed locks cannot be claimed until the cutoff is corrected. The guardian cannot change it. Burns and claims below the current cutoff continue to work.

1. Alert the Safe owners and record both the Base and vault cutoffs. Do not try to re-enter wind-down.
2. Run `node deploy/winddown-calldata.mjs <deployment.json> --raise`. This generates `raiseCutoff` calldata that raises the Base cutoff exactly to the vault's cutoff. Never use a higher value; the helper refuses it. A cutoff cannot be lowered later.
3. Two Safe owners sign the generated `timelock.schedule` transaction. On Base mainnet the delay is at least 48 hours.
4. After the delay, rerun the helper and compare its inner token calldata with the scheduled call. The scheduled salt must remain the original one, so execute the **original** `timelock.executeAfterDelay` transaction.
5. The Safe sends that execution transaction. Then run `node deploy/verify.mjs <deployment.json> --post-launch` and help affected users claim their locks.
