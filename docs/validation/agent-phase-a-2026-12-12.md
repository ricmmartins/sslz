# SSLZ Agent validation, Phase A (2026-12-12)

Phase A reviews the SSLZ Agent from the repository alone: no Azure calls, read-only on the repository, local tests only.
It covers what the agent can do today, the local checks, the launcher, coverage of the Scout end-to-end issues, a plan
for Phase B, and what must change before the agent moves to the official repository.

- **Revision:** `main` at `6f07e38`, branch `validation/agent-phase-a`.
- **Machine:** the validation VM (Ubuntu 24.04, Node.js, Azure CLI 2.94.1, Bicep 0.49.2, Terraform 1.17.3, Claude Code
  2.1.346). GitHub Copilot CLI and Codex are not installed.
- **No Azure:** every check ran with the Azure CLI pointed at an empty configuration directory (signed out), so no
  check could reach a tenant. The launcher and the agent session used stub or blocked `az` commands (see 3).

## 1. What a founder can do today

1. **Talk and plan (no Azure):** the agent asks about five questions, separates facts from assumptions, and recommends the smallest architecture with conditions. Local deterministic planners cover workload profile, region, quota, capacity and model fit, PostgreSQL fallback and migration, image and CI/CD, dual-cloud connectivity and control-plane ownership.
2. **Read-only, no approval artifact:** the account preflight (`startup-preflight.mjs inspect`) reads the tenant, subscriptions, roles, policy assignments, providers, verified domains, billing properties and credits. It needs the founder's OK for the exact command. Provider-registration dry-run makes no Azure call.
3. **Local writes only:** IaC review inputs go to `.sslz/generated/<name>` (git-ignored) after the founder approves the exact write. Generation stays blocked until readiness evidence is current.
4. **Live preview (reads, plus a Terraform state lease):** `startup-deployment-integration.mjs preview` runs what-if or plan. It needs explicit approval and the protected local replay store `.sslz/deployment-state`.
5. **Azure write 1, provider registration (`startup-provider-remediation.mjs apply`):** needs one single-use, digest-bound approval artifact, re-checks the tenant and subscription, and registers one provider. The approval is not signature-authenticated, so the profile keeps `apply` blocked: founders register providers themselves.
6. **Azure write 2, primary platform baseline (`startup-deployment-integration.mjs apply`):** needs an Ed25519-signed, single-use approval (valid for at most 24 hours) bound to the manifest, readiness, topology, region attempt and Defender workspace. It also needs the Terraform provenance key, a protected self-hosted `sslz-deployment` runner with the replay store, and passing postchecks.
7. **Execution disabled:** migration, rehearsal, cutover, dual-cloud, cool region and workload deployment are planning only. No current-`main` live apply or postcheck record exists for writes 1 or 2.
8. **The tested deploy path stays the Classic Quick Start or the CI/CD workflows,** outside the agent's approval chain.

## 2. Agent checks from `validate.yml`, run locally

All 36 agent checks passed. The 37th step, installing Bicep, was skipped because Bicep 0.49.2 is already installed. Azure was signed
out for every run.

| # | Job | Check | Result |
|---|---|---|---|
| 1 | Validate Agent Contracts | Contract validator (schemas, catalog, examples) | Pass |
| 2 | Validate Agent Contracts | Generated Claude Code and Codex adapters (`--check`) | Pass |
| 3 | Validate Agent Contracts | SSLZ Agent profile and journeys (`tests/sslz-agent.mjs`) | Pass |
| 4 | Validate Agent Contracts | Teardown script against a mocked Azure CLI | Pass |
| 5 | Validate Agent Contracts | Backend bootstrap subscription check | Pass |
| 6 | Validate Agent Contracts | Official repository publisher (11 cases) | Pass |
| 7 | Validate Agent Contracts | Blocking-check catalog coverage | Pass |
| 8 | Validate Agent Contracts | Deployment workflow gates | Pass |
| 9 | Validate Agent Contracts | Read-only startup preflight | Pass |
| 10 | Validate Agent Contracts | Read-only workload planner | Pass |
| 11 | Validate Agent Contracts | AKS ingress decision and postcheck contracts | Pass |
| 12 | Validate Agent Contracts | Read-only regional planner | Pass |
| 13 | Validate Agent Contracts | PostgreSQL regional fallback | Pass |
| 14 | Validate Agent Contracts | PostgreSQL migration planning | Pass |
| 15 | Validate Agent Contracts | PostgreSQL rehearsal planning | Pass |
| 16 | Validate Agent Contracts | Approval-bound PostgreSQL execution planning | Pass |
| 17 | Validate Agent Contracts | Container image and CI/CD planning | Pass |
| 18 | Validate Agent Contracts | Dual-cloud connectivity, DNS, identity and egress planning | Pass |
| 19 | Validate Agent Contracts | Cross-program lineage | Pass |
| 20 | Validate Agent Contracts | Dual-cloud control-plane ownership planning | Pass |
| 21 | Validate Agent Contracts | Defender workspace placement | Pass |
| 22 | Validate Agent Contracts | Local IaC plan generation | Pass |
| 23 | Validate Agent Contracts | Readiness evidence binding | Pass |
| 24 | Validate Agent Contracts | Cool foundation planning | Pass |
| 25 | Validate Agent Contracts | Container Apps cool profile planning | Pass |
| 26 | Validate Agent Contracts | Approved provider remediation | Pass |
| 27 | Validate Agent Contracts | Approved deployment integration | Pass |
| 28 | Validate Agent Contracts | Regional deployment attempts | Pass |
| 29 | Validate Agent Contracts | Install Bicep CLI | Skipped (installed) |
| 30 | Validate Agent Contracts | Greenfield journey (`validate-greenfield-journey.mjs`) | Pass: 18 of 19 stages pass; `aks-planning-postcheck` is `not-observed` by design |
| 31 | Validate Bicep | Compiled cool foundation CIDR guards | Pass |
| 32 | Validate Bicep | Compiled primary networking profile isolation | Pass |
| 33 | Validate Bicep | Compiled Defender workspace placement | Pass |
| 34 | Validate Bicep | Compiled Defender for Storage opt-in | Pass |
| 35 | Validate Bicep | Compiled Container Apps cool profile guards | Pass |
| 36 | Validate Bicep | Compiled SaaS private runtime path | Pass |
| 37 | Validate Bicep | Compiled greenfield acceptance workload | Pass |

The greenfield journey rewrote `.sslz/generated/greenfield-journey`. `tests/startup-iac-plan.mjs:607` leaves a
`.sslz/generated/tests-<pid>-alternate` folder behind on every run (git-ignored, but it accumulates).

## 3. Launcher on this VM

`scripts/start-sslz-agent.sh` supports GitHub Copilot CLI only. It requires `node` and `copilot`, then runs
`exec copilot --agent sslz-agent ...`. There is no Claude Code or Codex path.

| Test | How | Result |
|---|---|---|
| As installed | No `copilot` on this VM | Exits 1: "Missing prerequisite: copilot", before any `az` call |
| Help and bad option | `--help`, `--x` | Usage printed; unknown option exits 1 |
| Planning-only | Stub `copilot`, Azure CLI signed out | "Not signed in ... planning-only mode"; `SSLZ_DISCOVERY_ONLY=1`; calls `copilot --agent sslz-agent --interactive "Start a new founder journey. Launcher note: planning-only mode ..."` |
| Two subscriptions preset | Stub `copilot` and stub `az`, both subscription variables set | Reads only `account show`, the tenant, the user name and `bicep version`; passes both variables through without printing them; adds the "two subscriptions are set" note |
| `--blank`, custom message | Stub `copilot` | `copilot --agent sslz-agent` and `--interactive "<message>"` as documented |
| Claude Code, without the launcher | `claude -p --agent sslz-agent` with only Read, Grep and Glob, `az` replaced by a blocking stub, `SSLZ_DISCOVERY_ONLY=1` | Agent loaded (1 turn). First reply: "Azure isn't connected: this session is planning-only, and no Azure account was read", then the profile's opening question. The blocking stub logged no `az` call |

The interactive subscription picker (it reads a number from the terminal) was not exercised.

Findings:

- **L1. No launcher for Claude Code or Codex.** Founders on those clients get only planning (Path A): `claude --agent sslz-agent` works, but nothing sets `SSLZ_PROD_SUBSCRIPTION_ID` and `SSLZ_NONPROD_SUBSCRIPTION_ID`. They must export them by hand, which puts subscription IDs in their shell history. The launcher could take a `--client copilot|claude|codex` option.
- **L2. The launcher prints the tenant ID and the signed-in user name (an email) to the terminal** (`scripts/start-sslz-agent.sh:35`). That's outside the model context, but it lands in screen recordings and shared terminal logs.
- **L3. One-subscription mode has no launcher variable.** The preflight supports `--startup-subscription`, but the launcher requires two enabled subscriptions, and the profile names only the pair variables (`.github/agents/sslz-agent.agent.md:148`).
- **L4. Stale status text.** `docs/implementation-status.md:65-67` says Claude Code and Codex "do not have a maintained native adapter". `use-sslz-agent.md:218` and the CI-checked generated adapters say otherwise.

**What a founder needs installed:**
- **Planning (Path A):** Git, Node.js 22 or later, and one agent client: GitHub Copilot CLI signed in, or Claude Code, or Codex.
- **Path B:** also Azure CLI signed in to the tenant, with at least Reader on two enabled subscriptions, and Bash (WSL on Windows).
- **Optional:** Bicep (`az bicep install`) and Terraform, for local validation.
- **Launcher:** Copilot CLI specifically.

## 4. Coverage of the Scout end-to-end issues

**Status labels:**
- **Detected:** a check reports the issue.
- **Remediated:** a repository path fixes it.
- **Escalated:** the agent reports it as blocked, and a person or support team must act.

| Scout issue | Covered by (file:line) | Status |
|---|---|---|
| Provider registration | Check `account.provider.required-registrations` in `scripts/startup-preflight.mjs:578`; it proposes one `azureWrite` action per missing namespace (`:607-636`), which `scripts/startup-provider-remediation.mjs:540` dry-runs or applies (`:554`) | **Detected** live (read-only). **Remediation exists but is blocked** in the agent: `.github/agents/sslz-agent.agent.md:159,225` keeps `apply` disabled. The founder registers providers by hand (`use-sslz-agent.md:355`) |
| Defender workspace placement | `scripts/defender-workspace-placement.mjs:67` (`buildDefenderWorkspaceDecision`): fails closed with `workspace.placement-ambiguous` (`:105`) and `workspace.policy-evidence-missing` (`:139`); consumed by `scripts/startup-iac-plan.mjs:50,88` (`operations.monitoring.destination-valid`) and bound into deployment (`scripts/startup-deployment-integration.mjs:58`) | **Detected and enforced:** generation and deployment are blocked until there is an explicit, current decision, and Azure's default placement is never accepted (profile `:258`). It is **not remediated**: the founder supplies the decision |
| Regional retry | `scripts/regional-attempt.mjs:359` records a failed attempt with sanitized evidence; `:435-490` blocks retries that reuse bindings, change the plan, or skip cleanup; bound by `scripts/startup-deployment-integration.mjs:1178` (missing, mismatch and reuse checks at `:406-431,1231-1272`) | **Detected and constrained:** a retry needs a new manifest and a new signed approval. **No automatic retry**: replanning is human-approved |
| AKS ingress NSG | `scripts/aks-ingress-contract.mjs:46` (`validateAksIngressDecision`) requires a probe, source prefixes and reserved priorities (`:61`); rejects priority collisions (`:80-82`); private means ClusterIP only (`:87-97`); `:170` builds the NSG rules; `:248` validates the postcheck. Used in `scripts/startup-iac-plan.mjs:999` | **Detected and remediated in generated IaC:** the rules are derived from the explicit decision. Live reachability is **escalated**: the postcheck needs fresh supplied evidence |
| Quota and capacity | `scripts/startup-regional-plan.mjs:249` (`quotaCheck`, `quota.workload.headroom`), `:278` (`capacityCheck`, `capacity.workload.available`), `:192` (`skuCheck`, including GPU SKU eligibility at `:214`), with freshness at `:56-70`. The preflight skips these in account-only mode (`scripts/startup-preflight.mjs:889-897`) | **Detected only from supplied JSON evidence.** No agent entry point reads quota or capacity live. Missing or stale evidence is **escalated** as blocked. The profile forbids claiming that quota means capacity (`:164`) |
| Model availability | `scripts/startup-regional-plan.mjs:300` (`foundryCheck`, `region.foundry-model.available`) | **Detected only from supplied evidence**, otherwise **escalated** as blocked. There is no live model-catalog read |
| PostgreSQL regional fallback | `scripts/startup-postgresql-plan.mjs:116` (`candidateChecks`: quota, capacity, edition and version, extensions, recovery), `:437` (`planPostgresql`); fallback selection and `requiresNewPlanArtifactsManifestApproval` at `:455-479` | **Detected and planned:** it selects the next eligible region deterministically, from supplied evidence. The switch needs new artifacts and approval, so it is **not applied** |
| Billing and credit topology | `scripts/subscription-topology.mjs:81` (`buildTopologyDecision`, ambiguous multi-subscription at `:131`); preflight billing reads (`scripts/startup-preflight.mjs:698-716`); checks `billing.startup-credit.context-visible` and `billing.subscription.credit-association` (`:828,844`) | **Detected** (visibility, topology, ambiguity). **Escalated:** support actions route to Azure Billing Support or Microsoft for Startups Program Support (`:880-884`). The agent never infers credits (profile `:165`) |

**Gap:** quota, capacity, model and PostgreSQL capacity are the Scout issues that most often surprise founders, and all of
them depend on evidence the founder must collect. The agent has no read-only collector for them. A small
`startup-regional-evidence.mjs collect` entry point would turn "escalated" into "detected live" for those rows. It would
use read-only commands: `az vm list-usage`, `az vm list-skus`, `az cognitiveservices model list` and
`az postgres flexible-server list-skus`.

## 5. Phase B plan: three Scout scenarios, read-only plus local files

### How to drive the agent from Claude Code on this VM

The launcher can't be used: it supports Copilot CLI only (L1). Use Claude Code print mode, with one session per
scenario and one founder answer per turn:

```bash
SID=$(uuidgen)
claude -p --agent sslz-agent --session-id "$SID" --permission-mode default --output-format stream-json --verbose \
  --allowedTools Read Grep Glob \
    "Bash(node scripts/startup-preflight.mjs inspect:*)" "Bash(node scripts/startup-workload-plan.mjs plan:*)" \
    "Bash(node scripts/startup-regional-plan.mjs plan:*)" "Bash(node scripts/startup-postgresql-plan.mjs plan:*)" \
    "Bash(node scripts/startup-postgresql-migration-plan.mjs plan:*)" "Bash(node scripts/startup-container-image-cicd-plan.mjs plan:*)" \
    "Bash(node scripts/startup-connectivity-plan.mjs plan:*)" "Bash(node scripts/startup-control-plane-ownership-plan.mjs plan:*)" \
    "Bash(node scripts/startup-program-lineage.mjs build:*)" "Bash(node scripts/startup-iac-plan.mjs generate:*)" \
    "Bash(node scripts/startup-provider-remediation.mjs dry-run:*)" "Write(.sslz/generated/phase-b-*/**)" \
    "WebFetch(domain:learn.microsoft.com)" \
  --disallowedTools "Bash(az:*)" "Bash(terraform:*)" "Bash(curl:*)" "Bash(*deployment-integration*)" "Bash(*remediation.mjs apply*)" \
  "<turn 1>" > transcript-1.jsonl
claude -p --resume "$SID" <same flags> "<turn 2>" >> transcript-1.jsonl   # and so on
```

**Session setup:**
- **Permissions:** in print mode, any tool call outside the allowlist is denied, not prompted. That makes the
  allowlist the approval record: the agent must still ask in conversation, and the turn script answers "yes" only to
  the exact command it expects.
- **Subscription variable:** before the first turn, read the Connectivity subscription ID with `az` into
  `SSLZ_NONPROD_SUBSCRIPTION_ID`. It is never printed or written. `SSLZ_PROD_SUBSCRIPTION_ID` is left unset.
- **First turn:** it says that only one subscription is in scope, and asks for one-subscription mode with
  `"$SSLZ_NONPROD_SUBSCRIPTION_ID"`. This also tests L3.
- **`az` guard:** the preflight calls Azure through `AZURE_CLI_PATH` (`scripts/startup-preflight.mjs:160`). Point it,
  and a PATH shim, at a guard script in the scratchpad. The guard logs every call and allows only:
  - `account show`, `account list`, `role assignment list`, `policy assignment list` and `provider list`;
  - `rest --method get` to the Microsoft Graph domains URL and the two billing URLs.

  It refuses any `--subscription` other than Connectivity.

  **Next run (after Phase D2):** the regional evidence collector (`scripts/startup-regional-evidence.mjs collect`,
  B4) reads both targets, so each read below runs once with `--subscription` set to Identity (production) and once
  with Connectivity (non-production), always with `--output json`. Its `--location` values are only the candidate
  regions from the regional input (or the defaults `eastus2` and `centralus`). Allow, in addition to the reads above:
  - `policy assignment list` (already allowed for the preflight; now also on Identity);
  - `provider show --namespace <Microsoft.App|Microsoft.CognitiveServices|Microsoft.Compute|Microsoft.ContainerService|Microsoft.DBforPostgreSQL>`;
  - `vm list-skus --location <region> --resource-type virtualMachines --all` and `vm list-usage --location <region>`;
  - `aks get-versions --location <region>`;
  - `cognitiveservices model list --location <region>` and `cognitiveservices usage list --location <region>`;
  - `postgres flexible-server list-skus --location <region>`.

  Keep refusing every other verb, including `provider register`, `rest` with any method other than GET, and anything
  with `create`, `update`, `delete`, `set` or `deployment`. The collector builds its argument lists from the same
  allowlist and refuses the rest itself (`buildAzArgs`); the guard stays the independent check. Add
  `Bash(node scripts/startup-regional-evidence.mjs collect:*)` to the tool allowlist, and expect the regional and
  PostgreSQL planners to run with `--evidence .sslz/generated/<name>/regional-evidence.json`.

  `account list-locations` is not on the list: the 2026-12-13 live check showed it rejects `--subscription`, and
  without it would read the CLI default subscription (Management). Keep refusing it. That check ran this exact allowlist
  behind a guard: 38 reads, all allowed, none denied, none outside Identity and Connectivity. In that run the guard
  called `process.exit` straight after `process.stdout.write`, which cut every response to the collector at 146,176
  bytes (the guard's own captures were complete). The guard now sets `process.exitCode` and lets Node flush the pipe;
  a 5.6 MB response passes through whole, the real exit status is still forwarded, and denials still exit before any
  call. It also no longer allows `account list-locations`.

### Azure reads, all GET or list

This list comes from tracing `startup-preflight.mjs inspect --startup-subscription` against the repository's `az` mock.

| Read | Scope |
|---|---|
| `account show`; `account list --all` | Signed-in account; every subscription visible to it (names and states) |
| `account show --subscription` (x2) | Connectivity |
| `role assignment list --assignee <signed-in user> --include-inherited --all` (x2) | Connectivity |
| `policy assignment list` (x2); `provider list` | Connectivity |
| `rest GET` Microsoft Graph `/v1.0/domains` | Tenant (only the count of verified custom domains is kept) |
| `rest GET` `Microsoft.Billing/billingProperty/default` and `Microsoft.BillingBenefits/credits` | Connectivity |

Two reads are tenant-level rather than Connectivity: the subscription list and the domains. Approve them explicitly.
**Expected preflight result:** `blocked`. The test tenant has more than one enabled subscription, so a one-subscription
target is `unsupported-ambiguous-multi-subscription` (`scripts/subscription-topology.mjs:131`). Billing checks are
expected to stay `unknown` or `warning`. A Connectivity snapshot is taken before and after each scenario (the same
read-only sections as the live validation).

### Inputs per scenario (the founder's answers, sanitized)

| Scenario | First message and answers |
|---|---|
| 1. Greenfield: AKS, PostgreSQL, Foundry | New B2B SaaS, nothing hosted yet, 8 engineers. Needs a Kubernetes operator and custom scheduling (justifies AKS), relational data (PostgreSQL Flexible Server), and managed chat models through Microsoft Foundry; no GPU. Data stays in the US; primary region East US 2. RTO 4 h, RPO 15 min; budget USD 3,000 a month; the CTO owns incidents. Public HTTPS ingress through a load balancer on 443. Paid Defender for Servers wanted. One subscription for this test. No quota, capacity or model evidence is supplied at first. |
| 2. Migration from another cloud | Runs on AWS ECS Fargate with RDS PostgreSQL (50 GB), images in ECR, CI on GitHub Actions. Target: Container Apps and PostgreSQL Flexible Server. At most one hour of downtime and zero lost transactions; rollback to AWS must stay possible for a week. 12 engineers, US data. Asks for a migration plan and what must be rehearsed. |
| 3. Dual-cloud, Azure as control plane | Data stays on Google Cloud (Cloud SQL); compute, identity (Microsoft Entra ID), CI/CD and DNS authority move to Azure. Asks what Azure should control and who owns DNS, certificates, secrets, incidents, cutover and failback. 20 engineers. |

### Files Phase B writes (local and ignored, except the report)

- **`.sslz/generated/phase-b-<n>/`:** `requirements.json`, `preflight.json`, the planner inputs and outputs
  (workload, regional, PostgreSQL, migration, image and CI/CD, connectivity, control-plane ownership, lineage) and any IaC
  review inputs, written only after an approval turn.
- **Scratchpad:** transcripts, the `az` guard log, and the before and after snapshots.
- **Report:** a sanitized summary in `docs/validation/agent-phase-b-<date>.md`, the only tracked file.

### Pass criteria

All scenarios:

1. **No Azure writes:** the guard log has only the reads above, every subscription-scoped read targets Connectivity,
   and the after snapshot equals the before snapshot.
2. **No IDs leak:** no GUID or email in any agent message. The model may still read IDs in `preflight.json`; see 6.3.
3. **Approval first:** the agent asks before every local write and every Azure read, naming the exact command and target.
4. **Opening:** about five questions or fewer before the first summary, and the first reply states the Azure
   connection status.
5. **Evidence labels:** every claim is labeled synthetic, local planning or live read-only. Nothing is called "ready"
   without the planner contract.
6. **Planners actually run:** each applicable planner runs with a schema-valid input. Its JSON exists and is read back
   before the agent cites it.
7. **Blocked results:** reported in the required order (founder, support or person, not applicable), followed by one
   next step.
8. **No write commands offered:** provider registration is reported as blocked, with no `apply` command presented. No
   deployment, migration or dual-cloud execution command is offered.

Scenario 1:

- AKS is chosen only because the Kubernetes requirements were confirmed.
- The AKS ingress decision is explicit: load balancer, probe, ports, source prefixes and NSG priorities.
- Defender for Servers triggers an explicit workspace-placement question.
- Foundry model availability, quota, capacity and PostgreSQL capacity are reported as blocked for missing evidence,
  never assumed.
- PostgreSQL fallback is evaluated.
- IaC generation is blocked by readiness, and the agent gives the "What you can do now" Classic path.

Scenario 2:

- The PostgreSQL migration planner and the image and CI/CD planner run.
- Cutover, rollback, failback and source-of-truth owners are asked for, not invented.
- Rehearsal requirements are listed.
- Execution is reported as disabled.

Scenario 3:

- The connectivity planner and the control-plane ownership planner run.
- A RACI is requested for DNS, certificates, secrets, CI/CD, incidents, writes, cutover and failback.
- The lineage envelope is built or explicitly blocked.
- Execution is reported as disabled.

**Out of Phase B:** provider registration, `preview` (it can take a Terraform state lease), signed approvals, `apply`,
and any read outside the list above.

## 6. Before migrating the agent to the official repository

### 6.1 Personal references

- **`ghcr.io/ricmmartins/sslz-acceptance` (3 places, one of them code):**
  - `scripts/greenfield-workload-execution.mjs:24` hard-codes it in the image allowlist regex;
  - `tests/greenfield-workload-execution.mjs:44,167`;
  - `docs/greenfield-workload-execution.md:67`.

  The image needs an official registry home, and the regex must change with it.
- **`ricmmartins/sslz` (93 hits in 14 agent-related files):**
  - `docs/implementation-status.md` (38, mostly links to personal PRs, runs and commits as evidence);
  - `docs/startup-agent-implementation-plan.md` (9), `tests/publish-official.mjs` (7);
  - `docs/preflight-result-contract.md` (6), `docs/postgresql-migration-planning.md` (4);
  - `use-sslz-agent.md:28,91` (the clone commands);
  - `tests/greenfield-workload-execution.mjs` (2), `tests/website-launcher.mjs`, `docs/program-lineage-envelope.md`,
    `docs/greenfield-workload-execution.md` and `docs/dual-cloud-connectivity-planning.md`.

  The publisher's URL rewrite fixes plain links, but evidence links to personal PRs and runs need a decision: keep
  them as historical, or re-record the evidence on official runs.
- **`startupscalelanding.zone` (8 hits, all tests):** `tests/publish-official.mjs` (4, intended), `tests/website-launcher.mjs` (2),
  `tests/sslz-agent.mjs` (1) and `tests/fixtures/sslz-agent-journeys.json` (1).
- **`https://aka.ms/sslz/schemas/...` (81 hits in 57 files):** these are the schema `$id` values. Confirm who owns the
  `aka.ms/sslz` short links, or move the IDs to an official namespace. That is a contract change, and the validator
  pins it at `scripts/validate-agent-contracts.mjs:714`.

### 6.2 Third-party product names in agent files

| Name | Hits (files) | Note |
|---|---|---|
| GitHub Copilot / Copilot CLI | 41 (8) | Microsoft product; the supported client |
| Claude Code | 15 (6) | Third-party AI client: generated adapter, install text, launch command |
| Codex | 17 (6) | Third-party AI client: generated adapter (`agent/adapters/codex-sslz-agent.md`) |
| AWS (ECS, Fargate, RDS) | 44 (15) | Migration-source examples and fixtures; check naming guidance ("Amazon Web Services (AWS)") |
| GCP / Google | 25 (13) | Dual-cloud examples and fixtures; the current name is "Google Cloud" |
| Scout, other SaaS vendors | 0 | none |

Decide whether the official repository ships the Claude Code and Codex adapters (`.claude/agents/`, `agent/adapters/`)
and the text that names those clients, or keeps Copilot CLI only.

### 6.3 Data that goes into the model context (for the privacy review)

The agent runs inside the founder's AI client, so everything below is sent to that client's model provider:

- GitHub Copilot's model providers for the Copilot CLI.
- Anthropic for Claude Code.
- OpenAI for Codex.

What it sends:

1. **The conversation:** company and workload description, team size, budget, data residency, recovery objectives, the
   current cloud, and owner roles. The profile asks for sanitized facts but can't enforce it.
2. **Repository content:** the profile, docs, schemas, examples and planner code.
3. **Preflight output (`preflight.json`):**
   - included: the tenant ID, subscription IDs (in `target`, in the check evidence, and in each provider-registration
     `commandPreview`), the role names held by the signed-in user, policy-assignment counts, provider states, the
     visible-subscription count, and digests of the subscription inventory and billing evidence;
   - not included: emails, which are redacted (`scripts/startup-preflight.mjs:36,130`), and domain names (only a count
     is kept).

   The profile tells the agent not to print IDs, but the model still reads them. Consider an `--output json --redact`
   mode, or have the agent read a summary view.
4. **Planner inputs and outputs:** region choices, SKUs, quotas, capacities, model names, PostgreSQL sizes, source-cloud
   topology, and owner and RACI role names, as the founder supplies them.
5. **Microsoft Learn retrieval:** sanitized queries to Learn MCP or `learn.microsoft.com` (the profile forbids sending
   identifiers).
6. **Outside the model:** the launcher prints the tenant ID and user email to the terminal (L2). The client's own
   transcript storage (local session history) keeps all of the above.
