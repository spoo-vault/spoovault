/**
 * Runs `cargo-mutants` against the Soroban smart contract crate, defaulting to
 * authorization checks and timeout/release-condition logic (Issue #343).
 *
 * Usage:
 *   npm run test:stellar:mutants                 # scoped auth + timeout suite
 *   npm run test:stellar:mutants -- --list       # list scoped mutants only
 *   npm run test:stellar:mutants -- --all        # run against the full crate
 */
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const crateDir = join(root, "contracts-stellar");
const targetDir = process.env.CARGO_TARGET_DIR || join(tmpdir(), "spoovault-stellar-target");

// Default regex scoping mutation testing to authorization checks, invite/request
// expiry, keeper delegation timeouts, threshold signature expiration, and
// post-death / emergency unlock timing logic.
export const AUTH_AND_TIMEOUT_REGEX = [
  "accept_guardian_invite",
  "approve_access",
  "authorize_keeper",
  "revoke_keeper",
  "prove_life",
  "configure_vault_release",
  "set_emergency_mode",
  "set_emergency_jitter_window",
  "fulfill_emergency_unlock_delay",
  "is_emergency_unlock_mature",
  "is_release_condition_satisfied",
  "deactivate_vault",
  "revoke_access",
  "relay_revoke_access",
  "verify_threshold_signatures_internal",
].join("|");

const rawArgs = process.argv.slice(2);
const runAll = rawArgs.includes("--all");
const passthroughArgs = rawArgs.filter((arg) => arg !== "--all");
const hasCustomFilter = passthroughArgs.some(
  (arg) =>
    arg === "--re" ||
    arg === "-F" ||
    arg.startsWith("--re=") ||
    arg === "--file" ||
    arg === "-f" ||
    arg.startsWith("--file="),
);

const mutantArgs = ["mutants"];
if (!runAll && !hasCustomFilter) {
  mutantArgs.push("--re", `(${AUTH_AND_TIMEOUT_REGEX})`);
}
mutantArgs.push(...passthroughArgs);

const result = spawnSync("cargo", mutantArgs, {
  cwd: crateDir,
  stdio: "inherit",
  env: { ...process.env, CARGO_TARGET_DIR: targetDir },
});

if (result.error) {
  console.error("Failed to run cargo-mutants:", result.error.message);
  console.error("Install it with: cargo install --locked cargo-mutants");
  process.exit(1);
}

process.exit(result.status === null ? 1 : result.status);
