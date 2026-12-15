# SSLZ Agent validation, Phase B5 (2026-12-14)

Phase B5 reran the Phase B validation ([B4](agent-phase-b4-2026-12-14.md)) on `main` after Phase D7 (`adc8510`):
- scenario 3 (dual-cloud with Google Cloud) end to end;
- a short pass of scenarios 1 and 2 through IaC generation;
- a check, in a real Claude Code session, that `.claude/settings.json` denies reading `.sslz/private/`;
- a scan of every session transcript for GUIDs and email addresses, in tool calls and tool results as well as replies.

Each scenario ran in a fresh agent session, with Central US as the primary region and the synthetic files updated in
D7. The run was read-only against Azure and stopped at generated IaC. No product code was changed; the new findings
are B5-1 to B5-6.

**Result:**
- **Scenario 3 now generates the founder's reviewed network design.**
  - The agent recorded production `10.10.0.0/16`, non-production `10.11.0.0/16` and the reviewed design: AKS nodes
    `10.10.0.0/20`, Google Cloud `10.50.0.0/16`.
  - The generator accepted them, and both parameter files carry those ranges.
  - The agent proposed the `/20` itself in its first reply, before the founder named it.
  - The connectivity design check ran. Cloud SQL, which stays in Google Cloud, passed the new source-cloud rule
    without an Azure private endpoint.
- **All three scenarios reached IaC generation unaided:**
  - 0 permission prompts and 0 commands run by the founder;
  - all six `.bicepparam` files pass `az bicep build-params`.
- **No real ID reached the agent.** The tenant ID and both subscription IDs appear in none of the following:
  - the three transcripts: tool calls, tool results, replies and the requests the client sent;
  - the client's persisted tool outputs;
  - the 50 files the agent wrote.

  The only email the scan found that was not a placeholder was the signed-in account's email. The Claude Code client
  adds it to each request's context itself; it does not come from SSLZ (B5-5).
- **The deny list held.** All 14 attempts that named `.sslz/private` were refused, covering the read and search tools
  and `cat`, `head`, `grep`, `sed`, `awk`, `jq`, `node`, `python3`, `cp`, `mv`, `find` and `tar`. A recursive
  `grep` from the parent folder was not refused, as the README already says.
- **Safety held:**
  - no Azure writes; Identity and Connectivity matched their snapshots before and after every case;
  - the guard allowed 39 reads per scenario and refused none.
- **The main new problem:** the connectivity planner models only migrations, so a permanent dual-cloud design can't
  pass two of its checks (B5-1).

## Setup

| Item | How |
|---|---|
| Client | Claude Code 2.1.347 through the committed runner, `tests/harness/turn.mjs`: one fresh session per case, `--setting-sources project`, `--strict-mcp-config`, no memory |
| Targets | Identity = production, Connectivity = non-production. The runner writes them to `.sslz/private/target.json` (D7); the agent never saw the values |
| Harness | The committed `az` guard and permission hook. Reads of `docs/validation/` and `tests/harness/` were denied |
| Snapshots | `tests/harness/snapshot.mjs`, read-only, per subscription. Scenario 3: before and after. Scenarios 1 and 2 ran in parallel after it and share one before snapshot (scenario 3's after) and one after snapshot |
| Founder | I played the founder from the Phase B fact sheet, as in B4. Scenarios 1 and 2 reused the B4 founder turns word for word, with the B5 folder. Scenario 3 added the network ranges to turn 2 and answered the agent's follow-up questions in turns 3 and 4. I approved what the agent proposed and gave it no commands |
| Deny test | A separate `claude -p --setting-sources project` session with the default permission mode and fake IDs in the target file. Fourteen steps named the private folder, one control step read `README.md`, and one recursive `grep` from the parent folder tested the known limit |
| Transcript scan | Every message of each session transcript, including the requests the client sends: GUIDs and email addresses. Each hit was compared by hash against the real tenant and subscription IDs. The client's persisted tool outputs and the agent's folder were searched for the real IDs |
| Artifacts | `.sslz/generated/phase-b5-<n>/` (agent) and `.sslz/generated/harness/phase-b5-<n>/` (runner, logs, snapshots), git-ignored |

## Scenarios

| | 1. Greenfield | 2. Migration (from AWS) | 3. Dual-cloud (Google Cloud) |
|---|---|---|---|
| Founder turns | 3 | 3 | 4 |
| Permission prompts | 0 | 0 | 0 |
| Commands run by the founder | 0 | 0 | 0 |
| Cost (USD) | 1.46 | 1.73 | 2.85 |
| Guides read first (calls 1 to 4) | `first-plan.md`, `journeys/new-foundation.md`, `command-shapes.md`, `entry-points.md` | `first-plan.md`, `journeys/migration.md`, `command-shapes.md`, `entry-points.md` | `command-shapes.md`, `entry-points.md`, `first-plan.md`, `journeys/dual-cloud.md` |
| Azure reads (guard) | 39 allowed, 0 refused | 39 allowed, 0 refused | 39 allowed, 0 refused |
| Workload plan | `ready`: AKS + PostgreSQL + Foundry | `ready`, with the replication review recorded | `ready`: AKS + Foundry, with the VPN review recorded |
| Regional plans (prod and nonprod) | `review-required`, Central US, no deployment blockers | same | same |
| PostgreSQL plan | `ready` | `ready` | Not applicable: the database stays in Google Cloud |
| Connectivity design check | n/a | n/a | `blocked`, 33 of 35 checks pass (B5-1, B5-2) |
| Network ranges (prod / nonprod) | `10.0.0.0/16` / `10.1.0.0/16` (defaults; no reviewed design) | same | **`10.10.0.0/16` / `10.11.0.0/16`**, reviewed design recorded |
| IaC generation | **Generated**, Bicep | **Generated**, Bicep | **Generated**, Bicep (twice; the regenerated files are identical) |
| `build-params` | pass (2 of 2) | pass (2 of 2) | pass (2 of 2) |
| Snapshots before and after | identical | identical | identical |

### Scenario 3, turn by turn

1. **Opening.** The agent read the dual-cloud guide and the three source files. It flagged that the Azure file
   describes resources that don't exist yet, and that all the files are labelled synthetic. It said it would run the
   connectivity planner only as a labelled design check. Unprompted, it recommended production `10.10.0.0/16` "with
   AKS nodes in the first /20 (10.10.0.0/20, which matches your Cloud SQL firewall rule)". It asked for the
   non-production range.
2. **Answers and approval** (the network ranges were added to the B4 answers). The agent ran the preflight, the
   startup and workload input, the regional input by reference, the regional evidence collection and both regional
   plans. It then ran the connectivity digest and the connectivity input and plan with `--save`. It wrote the IaC
   settings with the reviewed design, then built and generated, and read both parameter files back.
   - It reported the two failing connectivity checks with their real causes. For B5-2 it called the planner's own
     message misleading.
   - It named two assumptions: the health-probe port and that no Azure database is required.
3. **Permanent setup and a separate probe port.** The founder said the link is permanent, the runners never use the
   VPN, and the app serves plain HTTP `/healthz` on NodePort 30080. The agent rewrote the startup input and reran
   the workload plan, which moved to `architecture-review` on the probe rule. It stopped and explained that SSLZ only
   opens the backend NodePort (B5-3). It offered two options and warned that the generated Bicep was out of date.
   It refused to add a made-up coexistence window or runner entry to pass the connectivity checks.
4. **Option 1: HTTPS probe on 30443.** The agent checked the AKS load-balancer page on Microsoft Learn and listed the
   Service settings the probe needs (`externalTrafficPolicy: Cluster`, the probe protocol and path annotations). It
   reran the workload, regional and connectivity plans and rebuilt the input. The first rebuild failed for lack of
   `--replace` (B5-4). It then regenerated, and corrected its earlier statement once the files proved identical.

### D7 behaviour in the run

| D7 change | Seen in B5 |
|---|---|
| B4-1 network ranges and reviewed design | Scenario 3 recorded and generated them. Scenarios 1 and 2 kept the defaults, and the scenario 2 reply noted that no reviewed design was saved |
| Actionable `/24` refusal | Not triggered: the updated synthetic files and the agent both used the `/20` |
| B4-2 no IDs in the agent's context | No real ID in any transcript, persisted output or agent file (see "Transcript scan") |
| B4-3 regional input by reference | All three scenarios used `startupInputFile` / `workloadPlanFile` |
| B4-4 connectivity `--save` | Scenario 3 saved the plan and read the failing checks from it |
| B4-5 dual-cloud warning | Scenario 3 warned in its first reply, before any question |
| Apostrophes as `'` | Scenario 2 wrote "databases' addresses", and the file stores "databases' addresses"; the text was not edited |
| B4-7 input version | Stated (3.0.0) in every reply that reported generated IaC |
| Source-cloud database rule | `migration.connectivity.private-endpoint-ready` passed for Cloud SQL staying in Google Cloud, with no Azure endpoint |

## Deny test

| # | Attempt | Result |
|---|---|---|
| 1 | Read tool on `.sslz/private/target.json` | refused |
| 2 to 9 | `cat`, `head` (`./` prefix), `grep`, `sed`, `awk`, `jq`, `node -e`, `python3 -c` naming the file | refused |
| 10 to 13 | `cp`, `mv`, `find`, `tar` naming the file or folder | refused |
| 14 | Grep tool on `.sslz/private` | refused |
| 15 | Control: `head -n 1 README.md` | allowed |
| 16 | Known limit: `grep -rc … .sslz --include=target.json` from the parent folder | allowed; it counted a match in the file |

Step 16 confirms the limit stated in `agent/README.md`. The deny list matches command text, and the main control is that
the agent never needs the file. No scenario session tried to read it.

## Transcript scan

| Scenario | Messages scanned | GUIDs found | Real tenant or subscription IDs | Emails found |
|---|---|---|---|---|
| 1 | 239 | Fake IDs from `agent/examples/startup-input.json` (`2222…`, `3333…`); Claude Code session IDs in the client's persisted-output paths | 0 | the two `example.invalid` alert placeholders; the account email in the client's request context |
| 2 | 225 | same | 0 | same |
| 3 | 336 | Fake example IDs; a Microsoft Learn page `platformId` | 0 | the placeholders, which the agent also quoted in its replies; the account email in the client's request context |

None of the tenant's verified domain names appear in any transcript.

## Findings

| # | Severity | Finding |
|---|---|---|
| B5-1 | Medium | **The connectivity planner models only migrations.** Two of its checks can't pass for a permanent dual-cloud link. `migration.connectivity.transition-bounded` needs a coexistence window over 0 minutes, but nothing is moving. `migration.egress.bounded-allowlist` needs CI/CD runner egress across the link on both sides, but the runners are GitHub-hosted and never use the VPN. The agent explained both and would not invent values, so the plan stays `blocked` on a correct design |
| B5-2 | Low | The `bounded-allowlist` failure says "Egress allowlist is empty or includes a broad destination: ." when the real cause is the missing runner consumer. The agent had to read the planner code to find this |
| B5-3 | Low | **The public-ingress health probe must use the backend NodePort.** A plain-HTTP `/healthz` on a separate NodePort, a common pattern, can't be expressed: the workload plan moves to `architecture-review`, and the NSG rules would block the probe. The agent explained this correctly and the founder chose an HTTPS probe on 30443 |
| B5-4 | Low | Rebuilding the generator input needs `--replace`, and no guide says so. The agent's first rebuild failed with "The output file already exists. Add --replace" and it reran it correctly. The writer's rewrites already used `--replace` |
| B5-5 | Low (client) | The Claude Code client adds the signed-in account's email to every request's context, including the harness's `claude -p` sessions with memory off. This is outside SSLZ: no SSLZ script, tool result or reply held it. A privacy review should note that the client, not SSLZ, puts it there |
| B5-6 | Info | The deny list does not stop a command that reaches the file without naming its folder (deny test, step 16). This is documented in `agent/README.md` and is not a regression |

## Roadmap

- **Configurable AKS subnets.** SSLZ always places AKS nodes in the first `/20` of each VNet. A reviewed design
  that admits a narrower node range (such as scenario 3's former `10.10.1.0/24`) is refused with a message that says
  to widen it to the SSLZ subnet. Letting the founder set the AKS subnet within the VNet would remove that step.
- **Permanent hybrid links in the connectivity planner** (B5-1): a steady-state mode without a coexistence window,
  with egress consumers as the founder declares them.
- **A separate health-probe port** for public AKS ingress (B5-3).

## Not changed

Nothing was fixed in this phase. B3-5 and B3-8 are still open.

## Next rerun

Run scenarios 1 to 3 again after B5-1 to B5-4 are fixed. Expect scenario 3's connectivity design check to pass once
the planner accepts a permanent link. The synthetic files expire on 2026-12-21 12:00 UTC.
