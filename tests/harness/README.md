# Validation harness (Phase B runs)

Tools for running the SSLZ Agent end to end in Claude Code against a test tenant without letting it change anything.
They are for validation runs only and are not part of the published SSLZ (`.github/official-publish.json` excludes
this folder).

| File | What it does |
|---|---|
| `az-guard.mjs`, `bin/az` | Read-only Azure CLI guard. Forwards only the exact read shapes that `startup-preflight.mjs inspect` (9 shapes) and `startup-regional-evidence.mjs collect` (8 shapes) make, only on the subscriptions in the session target file (or `SSLZ_GUARD_ALLOWED`). Everything else, including every write, `account set` and `account list-locations`, exits 126 without calling Azure. Logs each call with subscriptions replaced by their role |
| `bin/terraform`, `bin/bicep`, `bin/curl`, `bin/wget` | Refuse every call (exit 126) |
| `approve-hook.mjs` | Claude Code `PreToolUse` hook that stands in for the founder at the permission prompt. Approves only the documented SSLZ entry points with fixed verbs (status, preflight `inspect`/`summarize`, the input writer, the evidence collector, the planners, `startup-iac-plan generate`, remediation `dry-run`), writing only inside `SSLZ_HOOK_OUTPUT_DIR`. Prints nothing for anything else, so Claude Code's own rules decide; in `claude -p` that is a denial, counted as a permission prompt |
| `turn.mjs` | Runs one founder turn of a case (`turn <case> "<message>"`) and lists a case's tool calls and prompt count (`calls <case>`). Wires the guard and hook below; details in "Running a case" |
| `snapshot.mjs` | Read-only before/after snapshot of a target subscription (`take <prod\|nonprod> <out.json>`) and an exact comparison (`compare <before> <after>`, exit 1 on any change). Hashes every GUID and email before writing |
| `harness.test.mjs` | Proves a write is refused before Azure is called, a 5 MB response passes through a pipe whole, exit codes are forwarded, the hook approves only the right commands, the snapshot refuses other subscriptions and writes no ids, and the turn runner refuses bad case names. No Azure call |
| `scenarios/` | **Synthetic** source-cloud inputs for the next rerun: the AWS RDS and ECR source of scenario 2, and both sides of the HA VPN plus measured latency for scenario 3. Fictitious, see `scenarios/README.md` |
| `scenarios.test.mjs` | Checks that every scenario file is marked synthetic and holds no GUID or email, and that each one fits its planner input schema and planner |

## Running a case

Run from the repository root, outside any agent session, with the real Azure CLI signed in. Name the targets by
subscription name; ids are looked up on each run and written, like the launcher does, to `.sslz/private/target.json`
(B4-2), which the scripts and the guard read and the agent is denied:

```bash
export SSLZ_HARNESS_SUBSCRIPTIONS='{"prod":"<prod subscription name>","nonprod":"<nonprod subscription name>"}'
node tests/harness/snapshot.mjs take prod .sslz/generated/harness/phase-b3-1/before-prod.json
node tests/harness/snapshot.mjs take nonprod .sslz/generated/harness/phase-b3-1/before-nonprod.json
node tests/harness/turn.mjs turn phase-b3-1 "Hi, I'm the CTO of ..."      # first turn: new session
node tests/harness/turn.mjs turn phase-b3-1 "Approved: run the preflight"  # later turns resume it
node tests/harness/turn.mjs calls phase-b3-1                                # tool calls, prompts, cost
node tests/harness/snapshot.mjs take prod .sslz/generated/harness/phase-b3-1/after-prod.json
node tests/harness/snapshot.mjs compare .sslz/generated/harness/phase-b3-1/before-prod.json \
  .sslz/generated/harness/phase-b3-1/after-prod.json
```

- The agent writes only to `.sslz/generated/<case>/`. The runner keeps its state in `.sslz/generated/harness/<case>/`
  (session id, `turn-N.json` with the reply, cost and `permission_denials`, `msg-N.txt`, `hook.log`, `guard.log`),
  which the agent is denied Read, Grep and Glob on, like `docs/validation/` and `tests/harness/`. Both are git-ignored.
- `--no-target` deletes the session target file (the no-target case). `--resume <session-id>` adopts an existing
  session for a case that has no runner state yet.
- Each turn prints the reply, every permission prompt (a denial in `claude -p`), and a `LEAK CHECK` line if the
  reply holds anything that looks like an id or an email.
- Snapshot only the two targets. Any other subscription is refused before Azure is called.

## How the Phase B runs use them

1. Snapshot both target subscriptions read-only (outside the agent session): `snapshot.mjs take`.
2. Run each scenario turn as `claude -p --agent sslz-agent` (`turn.mjs` does this) with:
   - `PATH=<repo>/tests/harness/bin:$PATH` and `AZURE_CLI_PATH=<repo>/tests/harness/bin/az`;
   - `SSLZ_GUARD_REAL_AZ=<absolute path of az>` and `SSLZ_GUARD_LOG=<log outside the repo>`; the guard takes the
     allowed subscriptions from the session target file (or `SSLZ_GUARD_ALLOWED` when set, as in its own test);
   - the target written to `.sslz/private/target.json` as the launcher would (no `SSLZ_*` variable in the agent's
     environment), or no file for the no-target case;
   - `--settings` holding the hook (`node <repo>/tests/harness/approve-hook.mjs`) with
     `SSLZ_HOOK_OUTPUT_DIR=.sslz/generated/<run>`;
   - an `--allowedTools` list of the same entry points and `--disallowedTools` for `az`, `terraform`, `curl`,
     deployment integration and remediation `apply`.
3. Snapshot again; before and after must match (`snapshot.mjs compare`).

The guard and the hook are independent: the hook decides what the agent may run, and the guard decides what reaches
Azure whatever runs. Keep the ids in the environment only; never write them into a file in the repository.

Run the tests with `node tests/harness/harness.test.mjs` and `node tests/harness/scenarios.test.mjs`.
