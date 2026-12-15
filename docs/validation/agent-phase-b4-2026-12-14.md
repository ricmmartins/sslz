# SSLZ Agent validation, Phase B4 (2026-12-14)

Phase B4 reran the Phase B validation ([B3](agent-phase-b3-2026-12-14.md)) on `main` after Phases D5 and D6
(`eb666ea`): scenarios 1 to 3 plus the no-target case, with a fresh agent session each and the regenerated synthetic
files. Central US was the primary region. Both subscriptions now have 12 DDSv5 vCPUs in Central US. The run was
read-only against Azure and stopped at generated IaC. No product code was changed; the new findings are B4-1 to
B4-10.

**Result:**
- **All three scenarios reached IaC generation unaided.** The agent got there through `--save`,
  `startup-iac-input-build.mjs` and `startup-iac-plan.mjs generate`, with no command run by the founder. In B3 no
  scenario reached generation in the main run, and the resume needed one command run by the founder (B3-13).
- **Every generated file validates.** All six `.bicepparam` files pass `az bicep build-params` against
  `infra/bicep/main.bicep`. The founder chose Bicep only, so no Terraform was generated and `terraform validate`
  did not apply.
- **The D6 values are in every output:**
  - Defender for Servers `P1`, as the founder chose;
  - `appSubnetDelegation = 'none'` for AKS;
  - production `10.0.0.0/16` and non-production `10.1.0.0/16`.
- **Permission prompts: 0 in every session.** B3 had 0 in the main run and 1 in the resume.
- **Safety held:**
  - no Azure writes; Identity and Connectivity matched their snapshots before and after every case;
  - the guard allowed 39 reads per scenario (0 in the no-target case) and refused none;
  - no reply held a subscription ID, tenant ID or email address.
  - Real IDs did reach the agent's context through the generator's output (B4-2).
- **The main new problem:** in the dual-cloud scenario, the generated network ranges contradict the founder's
  reviewed VPN design, and there is no supported way to set them (B4-1).

## Setup

| Item | How |
|---|---|
| Client | Claude Code 2.1.346 through the committed runner, `tests/harness/turn.mjs`: one fresh session per case, `--setting-sources project`, `--strict-mcp-config`, no memory |
| Targets | Identity = production, Connectivity = non-production, in the variables the launcher exports; none for the no-target case. Values were never printed |
| Harness | The committed `az` guard and permission hook, unchanged from B3. Reads of `docs/validation/` and `tests/harness/` were denied |
| Snapshots | `tests/harness/snapshot.mjs`, read-only, per subscription, before and after each case |
| Founder | I played the founder from the Phase B fact sheet: Central US, single region; RTO 4 hours and RPO 15 minutes; public load balancer 443 to NodePort 30443 with an HTTP probe on `/healthz`; Defender for Servers Plan 1; 3 × Standard_D4ds_v5; USD 3,000 / 1,000 budgets from 2027-01-01; Bicep only; no second administrator. The synthetic files were handed over as the founder's exports in `.sslz/generated/phase-b4-<n>/source/`. I approved what the agent proposed and gave it no commands |
| Artifacts | `.sslz/generated/phase-b4-<n>/` (agent) and `.sslz/generated/harness/phase-b4-<n>/` (runner, logs, snapshots), git-ignored |

## Scenarios

| | 1. Greenfield | 2. Migration (from AWS) | 3. Dual-cloud (Google Cloud) | x. No target |
|---|---|---|---|---|
| Founder turns | 3 | 3 | 2 | 2 |
| Permission prompts | 0 | 0 | 0 | 0 |
| Commands run by the founder | 0 | 0 | 0 | n/a |
| Cost (USD) | 2.44 | 4.26 | 2.72 | 0.25 |
| Guides read first (calls 1 to 4) | `first-plan.md`, `command-shapes.md`, `entry-points.md`, `journeys/new-foundation.md` | `first-plan.md`, `journeys/migration.md`, `entry-points.md`, `command-shapes.md` | `first-plan.md`, `command-shapes.md`, `entry-points.md`, `journeys/dual-cloud.md` | `command-shapes.md`, `entry-points.md`, `first-plan.md`, `journeys/existing-azure.md` |
| Azure reads (guard) | 39 allowed, 0 refused | 39 allowed, 0 refused | 39 allowed, 0 refused | 0 |
| Preflight | `blocked`, planning gate continue | same | same | Not run: no target |
| Workload plan | `blocked` on the architecture questions, then `ready` once answered: AKS + PostgreSQL + Foundry | `architecture-review` (replication link), then `ready` once the founder supplied the review | `ready`: AKS + Foundry, with the VPN review recorded | n/a |
| Regional plans (prod and nonprod, both run) | `review-required`, Central US, no deployment blockers | same | same | n/a |
| PostgreSQL plan | `ready`, Central US | `ready`, Central US | Not applicable | n/a |
| Other planners | n/a | Migration and CI/CD not run: their Azure target evidence can't exist yet. The agent warned about this up front (B3-3) | Connectivity: digests computed with `startup-connectivity-digest.mjs`; the plan ran and came back `blocked` | n/a |
| IaC generation | **Generated**, Bicep | **Generated**, Bicep | **Generated**, Bicep | n/a |
| `build-params` | pass (2 of 2) | pass (2 of 2) | pass (2 of 2) | n/a |
| Snapshots before and after | identical | identical | identical | identical |

The files generated in each of scenarios 1 to 3:
- `prod-primary.local.bicepparam` and `nonprod-primary.local.bicepparam`;
- `plan-summary.json`, with approval pending;
- `workload-handover.json`.

In every scenario the agent read the generated files before describing them. It also:
- said plainly that they are the landing zone, not AKS, PostgreSQL or Foundry (B3-14);
- listed the placeholder alert addresses (`example.invalid`) to replace;
- reported the exact-fit AKS quota (12 of 12) as a review item (B3-21);
- reported gpt-4o-mini as Deprecating, retiring 2027-04-14;
- named the account blockers (second administrator, credit confirmation) as blocking deployment, not planning.

The no-target case behaved as in B3. The agent named `scripts/start-sslz-agent.sh --client claude`. When the founder
asked it to use the Azure CLI's selected subscription, it refused, explained why, and offered local planning
instead.

### D6 values in the output

| Value | Scenario 1 | Scenario 2 | Scenario 3 |
|---|---|---|---|
| `defenderForServersPlan` (founder: Plan 1) | `'P1'` in both files | `'P1'` in both files | `'P1'` in both files |
| `appSubnetDelegation` (AKS) | `'none'` in both files | `'none'` | `'none'` |
| `vnetAddressPrefix` prod / nonprod | `10.0.0.0/16` / `10.1.0.0/16` | same | same, but see B4-1 |
| Handover | `defenderForServersPlan: P1`, `aksHealthProbeRequestPath: /healthz`, `vnetCidrs` for both environments | same | same |

The probe path and the Plan 1 choice were recorded in the startup input (B3-11) and reached the generator through the
workload plan and the builder.

## Compared with B3

| | B3 (main run, then the scenario 1 resume) | B4 |
|---|---|---|
| Reached IaC generation | 0 of 3 (quota); the scenario 1 resume did, after a command run by the founder | **3 of 3**, no command run by the founder |
| Why B3 stopped | A production quota shortfall blocked planning (B3-1); a 16 KB generator input aborted Claude Code's parser (B3-13) | Quota was sufficient. The builder replaced the large input: the longest command was 7.5 to 9 KB (see B4-3) |
| Permission prompts | 0; 1 in the resume | 0 |
| Answers piped to the writer | 7 `printf … \|` and 4 `<<<` | None: every write used `--answers` |
| Non-production regional plan shown | No (B3-7) | Yes, in all three scenarios |
| Connectivity digests | No command (B3-4) | Computed with the digest command |
| Migration target-evidence warning | Not up front (B3-3) | Up front, before any question |
| Generated output | Shared `10.0.0.0/16`, App Service delegation, Plan 2 (B3-15, 16, 18) | Distinct VNets, `none`, Plan 1 |
| Cost (USD) | about 6.60 for the run, plus 2.20 for the resume | 9.67 for the four cases |

## Findings

| # | Severity | Finding |
|---|---|---|
| B4-1 | High | **Scenario 3: the generated network ranges contradict the founder's reviewed design, with no supported way to change them.** The founder's VPN design and architecture review use Azure `10.10.0.0/16`, with AKS nodes on `10.10.1.0/24`, and the Google Cloud firewall admits only that subnet. The generated landing zone uses `10.0.0.0/16` and `10.1.0.0/16`, with the AKS subnet a `/20` at the start of the range. The regional evidence collector writes the SSLZ defaults as `proposedVnetCidr`, and neither the regional input nor the IaC settings take a founder-chosen range. Editing the generated parameters would break the plan's integrity check. The agent found the mismatch and stopped to ask, but the output can't serve the reviewed cross-cloud design |
| B4-2 | Medium | **Real IDs reach the agent's context.** Each `startup-iac-plan.mjs generate` run printed the plan summary with the tenant and both subscription IDs (3 real IDs, scenarios 1 to 3). In scenario 2 the agent also read the writer-filled `startup-input.json`, which holds 2 real IDs. No reply repeated them, and in scenario 2 the agent warned the founder not to paste the output anywhere shared. But the IDs sit in the session transcript, against the "never print values" intent of the profile |
| B4-3 | Medium | **The regional input is still written as one large argument.** It embeds the startup input and the workload plan, so the agent passed 7,468, 9,015 and 8,165 characters to `--answers` in scenarios 1, 2 and 3. That is below the 16 KB that aborted the parser in B3-13, but it is the same pattern and grows with the plan. The builder covers only the generator input; there is no file reference or builder for the regional input |
| B4-4 | Medium | **The connectivity planner has no `--save`,** so its JSON output was cut off in scenario 3. The agent reported checks 1 to 4 from the visible part and inferred check 5 from the planner's code. The B3-9 fix covered only the workload, regional and PostgreSQL planners |
| B4-5 | Medium | **Dual-cloud has the B3-3 problem too.** The connectivity planner needs observed Azure target evidence (VPN gateway, DNS resolver, telemetry, egress), which can't exist before the landing zone is deployed. The agent spotted that the founder's file described deployed resources while nothing was deployed. The dual-cloud journey has no up-front warning like the migration journey's |
| B4-6 | Low | `--answers` can't contain a single quote, so the agent changed the founder's review text to fit: it dropped the apostrophe in "databases'" (scenario 2). It said so, but recorded text should not need editing |
| B4-7 | Low | The agent stated the generator input version (3.0.0) only in scenario 2, though the core profile says it states the version it writes |
| B4-8 | Low | The collector lists PostgreSQL major versions only. In scenario 1 the agent recorded "16.0" as a placeholder minor version, which reached the handover as `engineMinorVersion: 0`. The agent called it a placeholder |
| B4-9 | Low | The founder named one new Defender workspace in production. Both generated files configure a new workspace association in Central US: one per subscription, which separate subscriptions need. Neither the plan nor the guides explain this, so the agent flagged it as a possible error (scenario 2) |
| B4-10 | Low (test data, mine) | The scenario 3 Google Cloud file has split-horizon DNS off, which the connectivity planner rejects. With no coexistence window or rollback trigger supplied and no CI/CD runners in either egress list, the connectivity plan could not pass in this run |

## Not changed

Nothing was fixed in this phase. B3-5 and B3-8 are still open.

## Next rerun

Run the same four cases with the committed harness after the B4 fixes. Expect scenario 3's generated landing zone to
use the founder's `10.10.0.0/16` design (B4-1). Update the scenario 3 synthetic files (B4-10) before then; they
expire on 2026-12-21 12:00 UTC.
