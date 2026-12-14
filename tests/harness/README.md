# Validation harness (Phase B runs)

Tools for running the SSLZ Agent end to end in Claude Code against a test tenant without letting it change anything.
They are for validation runs only and are not part of the published SSLZ (`.github/official-publish.json` excludes
this folder).

| File | What it does |
|---|---|
| `az-guard.mjs`, `bin/az` | Read-only Azure CLI guard. Forwards only the exact read shapes that `startup-preflight.mjs inspect` (9 shapes) and `startup-regional-evidence.mjs collect` (8 shapes) make, only on the subscriptions in `SSLZ_GUARD_ALLOWED`. Everything else, including every write, `account set` and `account list-locations`, exits 126 without calling Azure. Logs each call with subscriptions replaced by their role |
| `bin/terraform`, `bin/bicep`, `bin/curl`, `bin/wget` | Refuse every call (exit 126) |
| `approve-hook.mjs` | Claude Code `PreToolUse` hook that stands in for the founder at the permission prompt. Approves only the documented SSLZ entry points with fixed verbs (status, preflight `inspect`/`summarize`, the input writer, the evidence collector, the planners, `startup-iac-plan generate`, remediation `dry-run`), writing only inside `SSLZ_HOOK_OUTPUT_DIR`. Prints nothing for anything else, so Claude Code's own rules decide; in `claude -p` that is a denial, counted as a permission prompt |
| `harness.test.mjs` | Proves a write is refused before Azure is called, a 5 MB response passes through a pipe whole, exit codes are forwarded and the hook approves only the right commands. No Azure call |
| `scenarios/` | **Synthetic** source-cloud inputs for the next rerun: the AWS RDS and ECR source of scenario 2, and both sides of the HA VPN plus measured latency for scenario 3. Fictitious, see `scenarios/README.md` |
| `scenarios.test.mjs` | Checks that every scenario file is marked synthetic and holds no GUID or email, and that each one fits its planner input schema and planner |

## How the Phase B runs use them

1. Snapshot both target subscriptions read-only (outside the agent session).
2. Run each scenario turn as `claude -p --agent sslz-agent` with:
   - `PATH=<repo>/tests/harness/bin:$PATH` and `AZURE_CLI_PATH=<repo>/tests/harness/bin/az`;
   - `SSLZ_GUARD_ALLOWED='{"prod":"<id>","nonprod":"<id>"}'`, `SSLZ_GUARD_REAL_AZ=<absolute path of az>`,
     `SSLZ_GUARD_LOG=<log outside the repo>`;
   - the targets the launcher would export (`SSLZ_PROD_SUBSCRIPTION_ID`, `SSLZ_NONPROD_SUBSCRIPTION_ID`), or none for
     the no-target case;
   - `--settings` holding the hook (`node <repo>/tests/harness/approve-hook.mjs`) with
     `SSLZ_HOOK_OUTPUT_DIR=.sslz/generated/<run>`;
   - an `--allowedTools` list of the same entry points and `--disallowedTools` for `az`, `terraform`, `curl`,
     deployment integration and remediation `apply`.
3. Snapshot again; before and after must match.

The guard and the hook are independent: the hook decides what the agent may run, and the guard decides what reaches
Azure whatever runs. Keep the ids in the environment only; never write them into a file in the repository.

Run the tests with `node tests/harness/harness.test.mjs` and `node tests/harness/scenarios.test.mjs`.
