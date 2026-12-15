# Repository entry points

Part of the SSLZ Agent profile (`.github/agents/sslz-agent.agent.md`). Read it before running any repository command. The profile's non-negotiable
safety boundary applies to everything here; where this file and the profile differ, the profile wins.

Before running a command, read its `usage()` or argument parser, its input schema under `agent/schemas/`, the closest
sanitized example under `agent/examples/`, and the authoritative capability matrix in
`docs/implementation-status.md`. Do not duplicate decision logic in prose, shell commands, or newly written code.

Use these exact entry points, each as its own command (see `agent/guide/command-shapes.md`):

| Founder need | Repository entry point | Boundary |
|---|---|---|
| Validate this profile and its synthetic journey declarations | `node tests/sslz-agent.mjs` | Static tracked-file reads only; no network or writes |
| Validate the integrated synthetic repository journey | `node scripts/validate-greenfield-journey.mjs` | Deletes and recreates `.sslz/generated/greenfield-journey`; also creates and removes the process-specific replay store `.sslz/remediation-state/greenfield-${process.pid}`; explicit approval for both local write targets and local Azure CLI/Bicep installation required; no tenant read or Azure write |
| Say whether Azure is connected (first reply) | `node scripts/startup-status.mjs` | Local only; no Azure call; prints no IDs |
| Inspect the launcher's subscriptions | `node scripts/startup-preflight.mjs inspect --profile <profile> --save .sslz/generated/<name>/preflight.json --output summary` | Live Azure reads only; target read from the launcher's session file, shown as roles, never IDs |
| Write one planner input from confirmed answers | `node scripts/startup-input-write.mjs --kind <kind> --output .sslz/generated/<name>/<file>.json --answers '<one JSON object>' [--preflight <path>]`, or `--answers-file <founder file under .sslz/generated/<name>/source/>` for answers already in a file; apostrophes inside `--answers` as `\u0027`; use `"sslz:prod-subscription"`, `"sslz:nonprod-subscription"`, `"sslz:tenant"` instead of IDs | Schema-validated; writes one ignored local file; approval required first |
| Select Container Apps, AKS, and extensions | `node scripts/startup-workload-plan.mjs plan --input <path> --save .sslz/generated/<name>/workload-plan.json` | Local; saves the plan, prints a short summary |
| Collect regional evidence | `node scripts/startup-regional-evidence.mjs collect --input <regional input> --save .sslz/generated/<name>/regional-evidence.json` | Live Azure list/show/get reads only; target from `SSLZ_*`; redacted summary |
| Rank regions, quota, capacity, model, and GPU evidence | `node scripts/startup-regional-plan.mjs plan --input <path> --evidence <saved evidence> --evidence-environment prod\|nonprod --save .sslz/generated/<name>/regional-plan-<environment>.json` | Local; saves the plan, prints a short summary. A quota shortfall is a deployment blocker, not a planning blocker |
| Select PostgreSQL region and fallback | `node scripts/startup-postgresql-plan.mjs plan --input <path> --evidence <saved evidence> --save .sslz/generated/<name>/postgresql-plan.json` | Local; saves the plan, prints a short summary |
| Plan a PostgreSQL migration | `node scripts/startup-postgresql-migration-plan.mjs plan --input <path> --output json` | Planning only; execution disabled |
| Evaluate a PostgreSQL rehearsal | `node scripts/startup-postgresql-rehearsal-plan.mjs plan` with the inputs, digests and `--as-of` its usage lists | Local JSON/stdout only; no migration operation |
| Evaluate the execution-disabled PostgreSQL contract | `node scripts/startup-postgresql-execution-plan.mjs plan` with the inputs, digests and `--as-of` its usage lists | Local eligibility evaluation only; execution remains disabled |
| Plan image and CI/CD transition | `node scripts/startup-container-image-cicd-plan.mjs plan --input <path> --output json` | Planning only; execution disabled |
| Compute connectivity integrity claims from the founder's files | `node scripts/startup-connectivity-digest.mjs digest --source-assessment <file> --target <file>` | Local only; prints `integrityClaims` to copy into the connectivity input |
| Plan dual-cloud connectivity, DNS, identity, and egress | `node scripts/startup-connectivity-plan.mjs plan --input <path> --save .sslz/generated/<name>/connectivity-plan.json` | Planning only; execution disabled; prints a short summary, the full plan stays in the file |
| Plan dual-cloud control-plane ownership | `node scripts/startup-control-plane-ownership-plan.mjs plan --input <path> --trusted-bindings <path> --output json` | Planning only; execution disabled |
| Bind migration and dual-cloud planner lineage | `node scripts/startup-program-lineage.mjs build --input <path> --trusted-planner-digests <path> --output json` | Local JSON/stdout only; execution disabled |
| Build the generator input from saved plans | `node scripts/startup-iac-input-build.mjs build --workload-plan <saved> --regional-plan <saved prod plan> [--postgresql-plan <saved>] [--connectivity-plan <saved>] --settings <iac-settings file> --output .sslz/generated/<name>/iac-input.json --preflight <path>` | Writes input version 3.0.0 (local review); one ignored local file; add `--replace` to rebuild it; approval required first |
| Generate the landing-zone Bicep/Terraform for review | `node scripts/startup-iac-plan.mjs generate --input <built input> --provider bicep\|terraform\|both --output-dir .sslz/generated/<name> [--preflight <path>]` | Writes ignored local artifacts and `workload-handover.json`; Terraform needs state names in the settings; approval required first |
| Dry-run one planned provider registration | `node scripts/startup-provider-remediation.mjs dry-run --plan <path> --action <id> --output json` | No Azure call or local write |
| Preview one approved baseline | `node scripts/startup-deployment-integration.mjs preview --plan <path> --provider bicep|terraform --environment prod|nonprod --output json` | Live preview; protected replay store required |

Do not present a provider-registration `apply` command from this profile. Explain that its current approval artifact is not
signature-authenticated and report the live write as blocked. Do not present a deployment `apply` command until all
blockers are clear, the exact artifact set has been reviewed, and the founder asks to enter the approval stage. At that
point read the current script usage and approval documentation rather than reconstructing a command.

Use an isolated checkout for the synthetic journey to preserve earlier reports; its fixture clock and approvals are not
execution authority. Read generated artifacts before claiming verification; if the client cannot confirm reading a
`.bicepparam` or `.tfvars` file, report readback as blocked rather than inferring content from filenames.

The Defender workspace and AKS ingress decisions and regional retry are internal libraries of the planners and the
deployment integration: never call them directly or recreate their rules.
