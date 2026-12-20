---
layout: page
title: "Use SSLZ Agent"
description: "Launch SSLZ Agent locally with GitHub Copilot CLI, Claude Code or Codex."
permalink: /use-sslz-agent/
---

Run **SSLZ Agent** on your computer to plan an Azure starting foundation aligned with SSLZ. Use GitHub Copilot CLI (the
primary path), Claude Code, or Codex. You describe what you are building, and it explains your options and helps you plan
them. It only talks and plans: it does not connect to Azure or change anything unless you approve a specific step.

**SSLZ Agent is optional.** To deploy the landing zone foundation, use the [Quick Start](/) and the Classic
Terraform or Bicep workflows; that path is the tested default. The agent is a companion for what comes next, such as
planning a workload or a migration on top of a foundation that already exists, or for different needs.

This page provides setup instructions only. It does not receive access to your Azure tenant, subscriptions, billing
account, or secrets. You can start without Azure CLI, an Azure subscription, or Azure login. The agent, its planning
scripts, safety tests, and documentation are all in the repository's `main` branch, which is the default branch.

## See it in action

Two minutes, from a founder's description to compiled landing-zone Bicep in a test tenant: discovery, the read-only
checks, planning and the generated code. Read-only against Azure; nothing is deployed.

<video class="walkthrough-video" controls preload="none" playsinline poster="{{ '/assets/video/agent/sslz-agent-demo-poster.jpg' | relative_url }}">
  <source src="{{ '/assets/video/agent/sslz-agent-demo.mp4' | relative_url }}" type="video/mp4">
  Your browser does not play this video. <a href="{{ '/assets/video/agent/sslz-agent-demo.mp4' | relative_url }}">Download it</a> instead.
</video>

## In short

Pick one path. Both run from your terminal, and both are explained below.

**Path A: just talk to the agent (no Azure needed).** Install Git, Node.js 22 or later and GitHub Copilot CLI, and run
`copilot login` once. Then:

```text
git clone --branch main --single-branch https://github.com/ricmmartins/sslz.git sslz-agent
cd sslz-agent
copilot --agent sslz-agent
```

**Path B: also run the read-only Azure preflight (Bash, WSL, macOS or Linux).** Do Path A's installs, plus Azure CLI in
the same environment and two separate subscriptions in one tenant where your account has at least Reader. From the cloned
folder:

```text
az login --tenant <tenant-id>
az account list --all -o table
bash scripts/start-sslz-agent.sh
```

Details: [Path A](#path-a-talk-to-the-agent-no-azure) and [Path B](#path-b-add-the-read-only-azure-preflight-launcher).
Both start with the shared setup in "Both paths" below. Using Claude Code or Codex instead? See [Use Claude Code or Codex](#use-claude-code-or-codex). Everything under
"Reference (optional)" is optional reading, including [Safety and approvals](#safety-and-approvals), which applies to both
paths.

### Words used on this page

- **Profile:** the agent's instruction file in the repository.
- **Tenant:** the Microsoft Entra directory that owns your Azure subscriptions.
- **Preflight:** a read-only check of your Azure setup. It does not deploy anything or register providers.
- **Readiness gate:** the evidence that deployment requires, beyond the preflight (see [What to expect on a real run](#what-to-expect-on-a-real-run)). Generating Bicep or Terraform for local review does not need it; deploying through the agent's approved path needs it and a signed approval. The agent cannot waive it.

## Both paths: install the local prerequisites

You need Git and [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli).
Sign in to Copilot with a GitHub account that has Copilot access. On Windows, use PowerShell (Windows PowerShell 5.1 also works). Installation
options:

| Environment | Install Copilot CLI |
|---|---|
| Windows with WinGet | `winget install GitHub.Copilot` |
| macOS or Linux with Homebrew | `brew install --cask copilot-cli` |
| npm on any supported OS, with Node.js 22 or later | `npm install -g @github/copilot` |
| macOS or Linux, install script | `curl -fsSL https://gh.io/copilot-install \| bash` |

On Linux, a global npm install into the system Node.js needs `sudo` (`sudo npm install -g @github/copilot`), or set a
user-level npm prefix first. On a machine without a system keychain, such as a server or a VM over SSH, `copilot login`
offers to store the token in a plain-text config file; if you accept, run `/logout` inside `copilot` when you are done.

Node.js 22 or later is also needed to run SSLZ's local `.mjs` checks and planners. Check your installation:

```shell
git --version
copilot --version
node --version
```

The initial conversation does not require Azure CLI, an Azure subscription, or Azure login. Only the read-only preflight
and the launcher script (Path B) need Azure CLI and `az login` to the tenant that owns your subscriptions. Local JSON
planning uses synthetic inputs and does not need Azure access.

The website's [Quick Start]({{ '/' | relative_url }}#quick-start) is a separate, direct operator deployment path with
different prerequisites and approval responsibilities.

## Both paths: clone the repository

The agent profile and its implementation live together on `main`. The profile is the agent's instruction file. Clone the repository into a parent directory where
`sslz-agent` does not already exist, using `sslz-agent` as the clone folder. Git will refuse to clone over a nonempty
directory; do not delete or overwrite an existing checkout to follow this guide.

Run each command separately and stop if any command fails. These commands work in PowerShell and macOS/Linux shells:

```shell
git clone --branch main --single-branch https://github.com/ricmmartins/sslz.git sslz-agent
cd sslz-agent
git status --short --branch
```

The status should show the `main` branch. Review `.github/agents/sslz-agent.agent.md`, `.github/copilot-instructions.md`,
and any repository configuration before trusting the folder in Copilot. The profile has `read`, `search`, `execute`,
and `WebFetch` tools. Its guidance covers founders and technology leaders across different organization sizes and
hosting environments. The startup planner itself accepts teams of 1-50 engineers; larger teams need broader
architecture review instead of forcing their inputs into that schema.

## Path A: talk to the agent (no Azure)

This is Path A from the summary above. Sign in to GitHub Copilot, independently of Azure:

```shell
copilot login
copilot --agent sslz-agent
```

Follow the GitHub sign-in prompts and review the folder trust prompt before accepting it. In an existing CLI session,
`/login` handles GitHub authentication. You can also start `copilot`, enter `/agent`, and select **SSLZ Agent** from
this repository. The CLI ID `sslz-agent` comes from the profile filename.

To start with the guided opening, run:

```shell
copilot --agent sslz-agent --interactive "Start a new founder journey."
```

Keep the session interactive so you can review each permission request, and never launch this profile with
`--allow-all`. See [Safety and approvals](#safety-and-approvals).

Try an interactive request such as:

```text
I am building a B2B API for EU retailers. It is new on Azure, uses PostgreSQL, and must stay in the EU.
Start with repository reads and planning only. Do not log in to Azure, inspect a tenant, install software,
write files, or run a preview. Ask before any command or external request.
```

Describe your own workload using sanitized facts. For an open-ended request, the agent summarizes what is known and unknown and names the next safe decision, then asks about facts you have not already provided:

> What are you building, where does it run today, and what do you want Azure to do first?

Answer one question at a time. A conversation does not guarantee that a deterministic planner ran; request its exact
command and review its output when you need a planner result.

## Path B: add the read-only Azure preflight (launcher)

Use this path when you want the agent to check your Azure setup. Use Bash, WSL, macOS or Linux; on Windows PowerShell, see
[Windows and PowerShell](#windows-and-powershell). Start from `bash scripts/start-sslz-agent.sh` instead of
`copilot --agent sslz-agent`. The launcher checks the tools (Node.js and Copilot CLI are required), lists the enabled
subscriptions in your current tenant by name, lets you pick the production and non-production subscriptions by number,
and then starts the same interactive agent in that shell. It never prints the tenant ID, a subscription ID or your
account. It only reads your account list and never changes Azure. If the tenant has exactly one enabled subscription,
it offers one-subscription mode (the same subscription for both environments). If Azure CLI is missing, you are not
signed in, or the tenant has no enabled subscription, it does not stop: it starts the agent in planning-only mode
instead. Add `--client claude` or `--client codex` to start Claude Code or Codex with the same checks.

Before you run the launcher, prepare these once:

1. Install Azure CLI in the same environment where you run the launcher. In WSL, install it inside WSL, because the Windows installation is not shared.
2. Sign in to the tenant that owns your subscriptions: `az login --tenant <tenant-id>`. In WSL, run this inside WSL too.
3. Confirm the account sees both subscriptions: `az account list --all -o table`. You need two separate subscriptions in that tenant, one for production and one for non-production. The account needs at least Reader on both.
4. Run the launcher. It lists the subscriptions by name first. If they are not the ones you expect, stop and repeat step 2.

If you skip these steps, the launcher says so, pauses for Enter, and starts the agent in planning-only mode: you can still talk and plan, but no Azure account is read and the preflight is skipped. Nothing in Azure changes either way.

### What the launcher does for you

You do two things yourself, once: install the tools and run `az login --tenant <tenant-id>`. The launcher then does the
rest in the same terminal, so you never leave Copilot to set anything up:

1. It reads your current Azure login. It does not sign you in, and it never stores a token or a password. Without a
   login, it switches to planning-only mode and skips the next steps.
2. It lists only the enabled subscriptions in your current tenant, by name. It never prints the tenant ID, the
   subscription IDs or your account.
3. You type two numbers: first the production subscription, then the non-production one.
4. It saves them in `.sslz/private/target.json` (git-ignored, readable only by you) and keeps them out of the agent's
   environment. The SSLZ scripts read that file; the agent is told never to read it, and everything it sees names the
   subscriptions by role (`sslz:prod-subscription`, `sslz:nonprod-subscription`), never by ID.
5. It starts Copilot with the agent from that same shell, so the agent's commands see the Azure login. The preflight
   then runs with your approval.

The login belongs to the Azure CLI on your machine. The saved target belongs to this repository folder and is replaced
the next time you start the launcher (planning-only mode clears it). If you already started the agent another way, exit
it and run the launcher instead.

## What you get at the end

The agent is a planner, not a deployer. Neither path creates anything in Azure.

| | Path A (no Azure) | Path B (read-only preflight) |
|---|---|---|
| Touches your Azure | No | Reads only, with your approval per command |
| Conversation output | Options, a recommended hypothesis, what is known and unknown, and the next safe step | The same, plus the explanation of each check that did not pass |
| Local files | Optional `startup-input.json` and a saved workload plan under `.sslz/generated/<name>/`, both git-ignored and written only after you approve | The same, plus the preflight report, the regional evidence and the saved regional and PostgreSQL plans as JSON in the same folder, for example `.sslz/generated/<name>/preflight.json` |
| Terraform or Bicep | No: the regional plan needs live read-only evidence | Yes, for local review: parameter files for the existing foundation, generated by `scripts/startup-iac-plan.mjs` once the planners have your answers. No readiness evidence is needed to generate; deploying needs the readiness gate and a signed approval |

Everything under `.sslz/` is git-ignored, so these files are never committed.

The generated files are local review inputs under `.sslz/generated`. Without readiness evidence the plan is a local
review plan: its approval stays pending and the agent's deployment path refuses it. Deploying is a separate, approved
step: the classic workflows in the [CI/CD guide]({{ '/docs/ci-cd-setup' | relative_url }}) or the Quick Start, or the agent's
deployment path once the readiness gate passes and you sign an approval. The plan lists what is still missing.

If your workload connects to another cloud or an office over a VPN or peering, give the agent the saved connectivity
plan. The `VirtualNetwork` service tag includes those ranges, so the generated parameters make every NSG deny the remote
ranges and allow only the reviewed flows from the AKS subnet. See
[the VirtualNetwork tag]({{ '/docs/networking' | relative_url }}#the-virtualnetwork-tag-includes-vpn-and-peered-ranges).

The agent does not write the Terraform or Bicep modules for your own API or database. The generator only produces
parameters for the existing foundation roots, so the workload code is yours to write and review.

## What else the agent can do

"Start a new founder journey." is only the guided opening. You can start the agent with your own first message, or
with no message at all, and ask for any of the following. The agent works from repository guidance first, says what it
could not verify, and asks before it runs anything.

| You want to... | Example prompt |
|---|---|
| Move from another cloud or on-premises | `We run on AWS ECS Fargate with RDS PostgreSQL. Plan a move to Azure and tell me what is known and unknown.` |
| Review what you already have in Azure | `We already have a landing zone. Which gaps should we close first for a Container Apps workload?` |
| Choose services for a workload | `We have a B2B API with PostgreSQL and about 2,000 users. Which Azure services fit, and why not Kubernetes?` |
| Check readiness, read-only | `Explain what the preflight checks, then, with my approval, run it and explain every check that did not pass.` |
| Understand a blocked result | `Why is generation blocked, and what exactly must I do to unblock it?` |
| Plan a PostgreSQL migration | `Plan a 50 GB PostgreSQL migration with zero lost transactions and one hour of downtime. What must we rehearse?` |
| Stay in two clouds | `Our data stays on AWS and compute moves to Azure. What should Azure control?` |
| Understand cost and credits | `What do we know and not know about credits, cost and quotas before we deploy?` |
| Learn how it works | `How it works` (the agent then explains the planners, evidence and approval gates) |

To skip the guided opening with the launcher, use `bash scripts/start-sslz-agent.sh --blank`, or pass your own first
message in quotes. Without the launcher, run `copilot --agent sslz-agent` for a blank session.

Anything the agent cannot do inside SSLZ, such as general application code, AWS-side migration steps or a service outside
the known profiles, it hands back with the facts it gathered and a request you can paste into your own assistant,
labeled as not validated by SSLZ.

## Use Claude Code or Codex

If you use Claude Code or Codex instead, install it from its own documentation, clone
the repository as above, and start it in the cloned folder. Claude Code and Codex use generated adapters of the same instructions. Check each permission prompt, keep approvals on, and never use a
bypass mode such as `--dangerously-skip-permissions` or `--dangerously-bypass-approvals-and-sandbox`.

The launcher works the same way for both: it checks the tools, asks for the subscriptions, saves them in
`.sslz/private/target.json` (git-ignored, readable only by you) and removes the subscription variables from the
client's environment before starting it in that shell. The agent sees your Azure login, but never the IDs.

```text
bash scripts/start-sslz-agent.sh --client claude
bash scripts/start-sslz-agent.sh --client codex
```

Without the launcher, the session is planning only. If you export the subscription variables yourself, the scripts
read them, but the agent can see them too. For Claude Code:

```text
claude --agent sslz-agent
```

For Codex:

```text
codex "Read agent/adapters/codex-sslz-agent.md and follow it as SSLZ Agent for this session."
```

To use one subscription for both environments, set `SSLZ_STARTUP_SUBSCRIPTION_ID` instead of the pair. The preflight
accepts that mode only when the tenant has exactly one enabled subscription.

The copies live in `.claude/agents/sslz-agent.md` and `agent/adapters/codex-sslz-agent.md`. Do not edit them by hand:
they are generated from `.github/agents/sslz-agent.agent.md` and CI fails if they drift. All three are the short core
profile with the safety boundary. The core sends the agent to the files under `agent/guide/` (entry points, command
shapes, first plan, journeys) before each step, so every client reads the same guidance.

## Reference (optional)

### Safety and approvals

Use the interactive form so you can review individual permission requests. Do not use prompt mode as an unattended
launcher; if the host cannot request an approval, the agent must report that action as blocked. Approve only the
specific tool, command, local path, or official documentation URL needed for the next step. Keep the profile
interactive and never launch this profile with `--allow-all`. GitHub also documents
`--agent sslz-agent --prompt "..."` for programmatic invocation. This walkthrough uses an interactive session so you can
answer questions and review tool requests; do not add blanket permissions to make an unattended prompt run.

Keep Copilot CLI's normal permission prompts enabled. The custom-agent `execute` capability is broad; the profile does
not create an operating-system shell allowlist. Reject commands outside the documented repository entry points. Never
use `--allow-all`, `--allow-all-tools`, `--allow-all-paths`, `--allow-all-urls`, or `--yolo` with this walkthrough. Do
not paste credentials, tokens, billing records, signing keys, customer data, tenant IDs, or subscription IDs into chat
or tracked files.

Only when you choose a specific live read should the agent explain the exact read-only repository command, target,
required permissions, and information it will read. Then install
[Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli) if needed and authenticate locally for that
approved scope. Review the active account and subscription before allowing the inspection. Azure authentication is not
consent to subsequent reads or writes.

Local artifact generation and live preview need separate review and approval. Provider registration and deployment
remain guarded by their operation-specific contracts; provider apply is disabled in this profile. Migration and
dual-cloud execution are disabled. The agent does not automatically deploy a workload, and a successful command does
not establish application health.

### Troubleshooting

- **The agent does not appear.** See the next section.
- **The preflight does not find your subscriptions.** Start through the launcher, which saves them in
  `.sslz/private/target.json` for the scripts; `node scripts/startup-status.mjs` checks the target without printing the
  IDs. A new session does not inherit variables set in another terminal. See [Windows and PowerShell](#windows-and-powershell).
- **The preflight says the tenant or access is blocked.** Run `az login --tenant <tenant-id>` in the same environment (in
  WSL, inside WSL) and check that the account has at least Reader on both subscriptions.
- **Microsoft Learn MCP is not used.** See "Current documentation" below.

### If the agent does not appear

A personal profile with the same ID in `~/.copilot/agents/` overrides the repository profile. On Windows, that folder is
`$HOME\.copilot\agents`. Check for both `sslz-agent.agent.md` and `sslz-agent.md`, and any conflicting display name.
Resolve a conflict yourself before continuing; these instructions do not rename, remove, or overwrite your profiles.
If the agent is missing, confirm the repository root, `main` branch, profile file, folder trust, and CLI version, then
restart the CLI. See GitHub's [custom-agent guidance](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/create-custom-agents-for-cli).

### Check local planning without Azure

These optional checks read tracked files and sanitized fixtures. Run them yourself, or approve these exact commands when
the agent proposes them:

```shell
node tests/sslz-agent.mjs
```

For PowerShell:

```powershell
node scripts\startup-workload-plan.mjs plan --input agent\examples\startup-input.json --output json
```

For macOS/Linux:

```bash
node scripts/startup-workload-plan.mjs plan --input agent/examples/startup-input.json --output json
```

The first command checks static profile and journey contracts. The second runs a local workload planner on a synthetic
example and prints JSON. Neither proves readiness, quota, available capacity, startup-credit eligibility, or health in
your tenant. The full greenfield journey is a different check that writes local artifacts and requires additional
tooling; it is not part of this no-Azure smoke check.

The full journey deletes and recreates `.sslz/generated/greenfield-journey` and creates and removes the
process-specific replay store `.sslz/remediation-state/greenfield-${process.pid}`. Use an isolated checkout to preserve
existing reports, and approve both local write targets before running that command through the agent.
Generated `.bicepparam` and `.tfvars` files can require separate read-only confirmations. If a confirmation is
unavailable, the agent must report that readback as blocked; generation alone does not verify the file contents.

### Current documentation (optional)

For up-to-date Azure documentation, you can add the public
[Microsoft Learn MCP server](https://learn.microsoft.com/en-us/training/support/mcp) (HTTP,
`https://learn.microsoft.com/api/mcp`). It requires no Azure login or API key. In Copilot CLI, run `/mcp add` and follow
the [MCP setup guide](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers).

To check it, run `/mcp` and look for the server, then start `copilot --agent sslz-agent` and ask it to cite a
Microsoft Learn page. If it says it used a web fetch instead, the profile or runtime does not expose the Learn tools.

A configured server does not guarantee that its tools are exposed to the selected agent. If Learn MCP is unavailable, the
agent falls back to approved fetches of `learn.microsoft.com` pages, or to local facts only, and says so.

### Windows and PowerShell

The commands in this guide use Bash syntax. On Windows, use WSL for the launcher and the preflight, and run `az login`
inside WSL, because the Windows login is not shared with it. Cloud Shell also works.

To skip the launcher's subscription questions, set the IDs in the terminal first. In Bash or WSL, run
`export SSLZ_PROD_SUBSCRIPTION_ID="<prod-subscription-id>"` and
`export SSLZ_NONPROD_SUBSCRIPTION_ID="<nonprod-subscription-id>"`, then start the agent with the launcher from that same
terminal. It saves them and removes them from the agent's environment. If you start `copilot` directly instead, the
scripts still read the variables, but the agent can see them.

If the agent is already running, exit it (`/exit` or Ctrl+C twice), export the variables, and start it again. A new
`copilot` session does not see variables you set in another terminal. To check the target without printing the IDs, run
`node scripts/startup-status.mjs`. It makes no Azure call. The preflight reads the target itself.
You can also run the preflight yourself in another terminal and keep the JSON file.

### What to expect on a real run

A recorded run in December 2026 (Claude Code, with the target the launcher saves) planned a seed-stage startup with AKS,
PostgreSQL with pgvector and Microsoft Foundry models in Central US, on an Azure account with nothing deployed. It took
three founder turns and about four minutes:

1. **You describe the workload.** The agent restates what it knows, lists what it does not, and asks its planning
   questions: recovery targets, budget, ownership, ingress, Defender, logs, node size and IaC tool. It makes no Azure
   call yet.
2. **You answer and approve the read-only checks.** The agent runs the preflight, writes your answers to
   `startup-input.json` and runs the workload planner. It then collects regional evidence (read-only) and runs the
   regional planner for both environments, saving each plan as JSON in the folder you name, for example
   `.sslz/generated/<name>/`. The preflight's `planningGate` came back `continue`: planning goes on, and deployment stays
   blocked by three must-fix items (a second administrator, and Microsoft for Startups confirming the credits apply to
   these exact subscriptions). The agent then asked its PostgreSQL questions.
3. **You answer and say go ahead.** The agent plans PostgreSQL, writes your settings, builds the generator input and
   generates the Bicep: one parameter file per environment, `plan-summary.json`, and `workload-handover.json`, which
   specifies the AKS cluster, the database and the models for your own templates. SSLZ does not generate those workload
   templates.

The same scenario in GitHub Copilot CLI reached the same result in five founder turns instead of three. Copilot asked
the founder to approve the exact preflight command before running it, and asked for a few facts Claude Code had assumed
and stated back (team size, GPUs, probe port). Your organization's Copilot policy can also replace the model you pick.
Copilot also shows an **Allow path access** prompt before each `startup-input-write.mjs` call: it reads the JSON
answers in the command as if they were a file path. The command only writes the file named after `--output`, under
`.sslz/generated/`; approve it once (not for the session), then approve the normal run prompt that follows.

The result is a local review plan: approval stays `pending` (`readiness-evidence-required`), and the deployment path
refuses it until the readiness gate passes and you sign an approval. The agent also listed what to review before
deploying, such as placeholder alert addresses, a vCPU quota that fits exactly, and a model version due to retire.

**Readiness gate (deployment only).** Generating files for review does not need it. Deploying through the agent's path
requires current evidence that goes beyond the preflight: a second emergency-capable administrator, security,
architecture and Bicep/Terraform parity reviews, billing and benefit confirmation, measured recovery tests and an
eligible regional plan, plus a signed approval. The agent does not accept "I accept the risk" as a substitute, and there
is no exemption for accounts without startup credits. Until you have that evidence, deploy the foundation with the
[CI/CD guide]({{ '/docs/ci-cd-setup' | relative_url }}) or the Quick Start.

**Provider registration.** If providers are missing, register them yourself with `az provider register`. The agent never
applies this. Registration takes a few minutes: check with
`az provider show -n <namespace> --query registrationState -o tsv` and rerun the preflight once it shows `Registered`.
Providers stay registered after a teardown. Which providers are needed depends on the profiles you chose.

**Billing checks may stay `unknown`.** The preflight reads billing properties and Billing Benefits credits for each
target subscription. A test or pay-as-you-go account, or a missing billing role, can leave these unknown. That is a
statement about what could be read, not proof that credits are missing. Ask Azure Billing Support to confirm the billing
account and profile for the exact target subscriptions.

### Limits

This is a local CLI launcher. The GitHub.com custom-agent picker is not a supported launch path for this repository, and
a hosted agent has no automatic access to your Azure tenant. See GitHub's
[invocation reference](https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli/invoke-custom-agents)
and [custom-agent configuration reference](https://docs.github.com/en/copilot/reference/custom-agents-configuration).

End-to-end validation runs (preflight, planners and generated Bicep for three scenarios) ran in Claude Code, read-only
against a test tenant. In GitHub Copilot CLI, the greenfield scenario ran end to end the same way; the migration and
dual-cloud scenarios have not run there yet. Codex has not had a validation run. Reports are in `docs/validation/`.

The `main` branch includes adoption conversation guidance, documentation grounding when the required tools are exposed,
local contract checks, and fixture-based planning. Checks on sample data are not evidence that the agent ran the planner, and an external planner invocation and a CLI
response do not prove that the agent ran the planner itself. This guide does not establish an autonomous
conversation-to-deployment flow or real tenant readiness. Record a remotely available revision when you need repeatable
evidence. See the [SSLZ Agent capability and evidence guide]({{ '/agent/' | relative_url }}) for links to
the SSLZ files that implement or plan each capability.
