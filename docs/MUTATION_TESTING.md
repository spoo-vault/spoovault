# Soroban Mutation Testing (`cargo-mutants`)

This document describes the `cargo-mutants` integration for the Stellar Soroban
smart contract crate (`contracts-stellar/`), introduced for issue #343 to catch
untested edge cases in authorization checks and timeout/release-condition paths.

## Overview

Code coverage shows which lines execute during tests, but not whether test
assertions fail when a guard condition, comparison boundary, or boolean operator
is subtly broken. `cargo-mutants` automatically applies small syntactic mutations
(e.g., flipping `&&` to `||`, changing `>` to `>=`, or replacing function bodies)
and verifies that the Soroban test suite rejects every mutant.

### Configuration & Entry Points

- **Crate config:** [`contracts-stellar/.cargo/mutants.toml`](../contracts-stellar/.cargo/mutants.toml)
  - Excludes test harness files (`src/test.rs`, `src/fuzz_test.rs`).
  - Passes `-- --skip fuzz_test:: --skip zk_verifier::tests::` to `cargo test`
    so each mutated build validates against the fast deterministic contract suite
    rather than 256-case `proptest` sequences or BN254 pairing micro-tests.
- **Local runner:** `npm run test:stellar:mutants` (`scripts/mutate-stellar.mjs`)
  - Defaults to the auth check and timeout/release-condition paths in
    `contracts-stellar/src/lib.rs` and `contracts-stellar/src/threshold_sig.rs`.
  - Pass `-- --list` to inspect targeted mutants without compiling.
  - Pass `-- --all` to run against the entire `contracts-stellar` crate.
- **CI workflow:** [`.github/workflows/mutation-testing.yml`](../.github/workflows/mutation-testing.yml)
  - Runs the auth & timeout mutation suite on pull requests touching
    `contracts-stellar/` and runs the full crate suite weekly or via manual
    `workflow_dispatch` (`full_suite: true`).
  - Uploads `contracts-stellar/mutants.out` as a workflow artifact.

## Running Locally

Install `cargo-mutants` once:

```sh
cargo install --locked cargo-mutants
```

List the scoped auth and timeout mutants:

```sh
npm run test:stellar:mutants -- --list
```

Run the scoped auth and timeout mutation suite:

```sh
npm run test:stellar:mutants
```

Run against a single function or file (for fast local iteration):

```sh
cd contracts-stellar
cargo mutants --in-place --re 'accept_guardian_invite'
cargo mutants --in-place --file src/threshold_sig.rs
```

## Scoped Auth & Timeout Paths

The default mutation filter covers:

- **Guardian & access authorization:** `accept_guardian_invite`,
  `approve_access`, `approve_access_threshold`, `approve_access_bls`,
  `approve_access_fhe`, `deactivate_vault`, `revoke_access`,
  `relay_revoke_access`, `verify_threshold_signatures_internal`
- **Keeper delegation & heartbeat expiry:** `authorize_keeper`,
  `revoke_keeper`, `prove_life`, `prove_life_by_keeper`
- **Inactivity timeouts & emergency unlock delays:** `configure_vault_release`,
  `set_emergency_mode`, `set_emergency_jitter_window`,
  `fulfill_emergency_unlock_delay`, `is_emergency_unlock_mature`,
  `is_release_condition_satisfied`

## Documented Mutant Survivors & Targeted Regression Tests

Running `cargo-mutants` against the pre-PR baseline exposed the following
surviving mutants and untested timeout boundaries, each now covered by targeted
regression tests in `contracts-stellar/src/test.rs`:

| Location | Surviving Mutant | Root Cause / Risk | Targeted Test Added |
| --- | --- | --- | --- |
| `src/lib.rs:848` (`accept_guardian_invite`) | `replace && with \|\|` in `invite.vault_id == vault_id && !invite.accepted` | No test exercised a guardian with an unaccepted invite for vault A attempting to accept an invite for an unrelated vault B, or verified multi-vault invite isolation. With `\|\|`, any pending invite for vault A satisfied the branch for vault B. | `mutation_regression_tests::test_accept_guardian_invite_rejects_uninvited_vault_when_other_invite_pending`, `test_accept_guardian_invite_marks_only_target_vault_accepted` |
| `src/lib.rs:1318` (`approve_access_bls`) | `replace < with ==` and `replace < with >` in `if i < encrypted_shares.len()` | `test_approve_access_bls_threshold_success` checked request status and `has_access`, but never asserted that the beneficiary shares passed to `approve_access_bls` were actually written to `DataKey::BShare`. | Storage assertions added in `fhe_aggregation::test_approve_access_bls_threshold_success` verifying every guardian's `DataKey::BShare` entry |
| `src/threshold_sig.rs:66` (`verify_threshold_signatures_internal`) | `replace > with >=` in `if current_ledger > expiration_ledger` | Existing tests only checked `current_ledger < expiration_ledger` (100 < 500) and `current_ledger > expiration_ledger` (600 > 500), never the inclusive boundary `current_ledger == expiration_ledger`. | `fhe_aggregation::test_threshold_signature_exact_expiration_ledger_succeeds` (plus `test_threshold_signature_zero_threshold_reverts` and `test_threshold_signature_length_mismatch_reverts`) |
| `src/lib.rs:850`, `1031`, `1630` (expiry boundaries) | Boundary checks on invite expiry, request expiry, and keeper `expires_at == now` | No unit tests asserted rejection at exact expiration timestamps (`timestamp == invite.expires_at`, `timestamp == request.expires_at`, `expires_at == timestamp`). | `mutation_regression_tests::test_accept_guardian_invite_rejects_expired_invite`, `test_approve_access_rejects_expired_request`, `test_authorize_keeper_rejects_expiry_equal_to_now` |
| `src/lib.rs:2175-2198` (`is_release_condition_satisfied`) | Dual-bound post-death checks (`timestamp_expired && sequence_elapsed`) and `LiveOnly` / `PostDeathOnly` / `EmergencyOnly` arms | Prior tests exercised `EmergencyOnly` with PRNG delay, leaving `PostDeathOnly` dual-bound checks, `LiveOnly` post-death lockout, and `EmergencyOnly` dead-override uncovered. | `mutation_regression_tests::test_release_condition_post_death_requires_both_timestamp_and_sequence`, `test_release_condition_live_only_blocks_after_inactivity_death`, `test_release_condition_emergency_only_unlocks_when_dead_without_emergency_mode` |
