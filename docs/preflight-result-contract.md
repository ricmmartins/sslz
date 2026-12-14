---
layout: agent
permalink: /agent/docs/preflight-result-contract/
title: "Preflight Result Contract"
nav_order: 8.1
description: "Machine-readable contract for agent-assisted SSLZ planning"
---

## Status

The JSON schemas, check catalog, and sanitized examples are implemented under [`agent/`](/agent/).
[`scripts/startup-preflight.sh`](https://github.com/ricmmartins/sslz/blob/main/scripts/startup-preflight.sh) implements the additive, read-only `inspect` mode.
It emits the `2.0.0` preflight contract and embeds a versioned
[`subscription-topology-decision.schema.json`](/agent/schemas/subscription-topology-decision.schema.json) decision.
[`scripts/startup-workload-plan.sh`](https://github.com/ricmmartins/sslz/blob/main/scripts/startup-workload-plan.sh) implements the local-only workload profile
planner defined by
[`workload-profile-plan.schema.json`](/agent/schemas/workload-profile-plan.schema.json).
[`scripts/startup-regional-plan.sh`](https://github.com/ricmmartins/sslz/blob/main/scripts/startup-regional-plan.sh) evaluates supplied, timestamped regional
evidence against
[`regional-capacity-plan.schema.json`](/agent/schemas/regional-capacity-plan.schema.json).
[`scripts/startup-iac-plan.sh`](https://github.com/ricmmartins/sslz/blob/main/scripts/startup-iac-plan.sh) converts ready profile and regional decisions into
ignored local Bicep or Terraform review inputs and a digest-bound sanitized summary.
[`scripts/startup-provider-remediation.sh`](https://github.com/ricmmartins/sslz/blob/main/scripts/startup-provider-remediation.sh) can apply exactly one unchanged,
profile-allowlisted provider-registration action with a separate unexpired, single-use approval artifact.
[`scripts/startup-deployment-integration.sh`](https://github.com/ricmmartins/sslz/blob/main/scripts/startup-deployment-integration.sh) can preview and apply one
immutable primary platform baseline through the existing SSLZ Bicep or Terraform root with a trusted signed approval.
The existing SSLZ prerequisite command remains unchanged.

Validate the contract assets locally:

```bash
node scripts/validate-agent-contracts.mjs
node tests/startup-preflight.mjs
node tests/startup-workload-plan.mjs
node tests/startup-regional-plan.mjs
node tests/startup-iac-plan.mjs
node tests/startup-provider-remediation.mjs
node tests/startup-deployment-integration.mjs
```

The workload profile plan is separate from `deployment-plan.schema.json`: Phase 2 selects and explains
a profile but does not generate IaC, preview artifacts, deployment services, or approval digests.

The regional capacity plan is also separate from `deployment-plan.schema.json`. It ranks evidence-backed candidates,
keeps quota and point-in-time capacity as distinct classifications, and reports `iacGenerated: false` and
`azureOperations: "none"`. A capacity observation is not a reservation.

Phase 4 uses
[`iac-plan-input.schema.json`](/agent/schemas/iac-plan-input.schema.json) and
[`iac-plan-summary.schema.json`](/agent/schemas/iac-plan-summary.schema.json). Its canonical decision model binds
the tenant, subscriptions, profile and extensions, regions and regional mode, services, paid plans, cost assumptions,
proposed actions, and Terraform backend to one SHA-256 digest. Object key order does not affect the digest. A supplied
approval remains approved only when both its plan ID and digest match; otherwise the summary explicitly requires
reapproval.

Phase 6 adds a second immutable digest over the complete Phase 4 artifact, selected parameter bytes, existing SSLZ
source tree, provider/environment choice, command preview evidence, and saved Terraform plan where applicable. A
trusted Ed25519 signature authorizes that exact manifest once; a local checksum is never treated as authorization. The
approval separately binds a privacy-preserving notification-recipient digest that the signer must compare with its
authorization-controlled recipient policy.

## Purpose

The preflight result lets an agent, CLI, or user interface consume the same facts without parsing terminal text. It
must be deterministic, safe to retain for troubleshooting, and useful without granting the consumer write access.

The contract separates:

- facts observed in Azure;
- conclusions made by a check;
- actions the user can approve;
- actions that require Microsoft support or manual administration;
- the infrastructure plan generated after blocking checks pass.

## Compatibility

- `schemaVersion` uses semantic versioning.
- Additive optional fields require a minor version.
- Removing or changing a field requires a major version.
- Consumers must reject unsupported major versions.
- Check IDs are stable once published.
- Human-readable text can change without a schema-version change.

## Top-level result

| Field | Type | Required | Description |
|---|---|---:|---|
| `schemaVersion` | string | Yes | Contract version, such as `1.0.0` |
| `runId` | string | Yes | Unique identifier for this preflight run |
| `generatedAt` | string | Yes | UTC timestamp in RFC 3339 format |
| `mode` | enum | Yes | `inspect`, `plan`, or `apply` |
| `overallStatus` | enum | Yes | `pass`, `warning`, `blocked`, or `error` |
| `target` | object | Yes | Intended tenant, subscriptions, and regions |
| `topologyDecision` | object | Yes | Digest-bound subscription, environment, and billing/benefit decision |
| `checks` | array | Yes | Ordered check results |
| `actions` | array | Yes | Proposed automatic, manual, or support actions |
| `deploymentPlan` | object or null | Yes | Reviewable plan, populated only when planning succeeds |
| `approval` | object | Yes | Whether a specific plan requires approval |
| `summary` | object | Yes | Counts by check status and action type |

## Modes

Only `inspect` is implemented by `startup-preflight.sh`. Planning and approved writes are implemented by separate,
scope-limited commands; the table defines the shared result semantics rather than granting preflight a generic apply
surface.

| Mode | Azure reads | Azure writes | Intended use |
|---|---:|---:|---|
| `inspect` | Yes | No | Discover account and workload readiness |
| `plan` | Yes | No | Produce remediation and infrastructure plans |
| `apply` | Yes | Approved actions only | Execute a previously approved, unchanged plan |

Running in `apply` mode does not imply permission to perform every proposed action. Each action has its own approval
and automation classification.

## Subscription and billing topology

Account inspection accepts one of two explicit local selections:

```bash
./scripts/startup-preflight.sh inspect \
  --startup-subscription <subscription-id> \
  --output json

./scripts/startup-preflight.sh inspect \
  --prod-subscription <prod-subscription-id> \
  --nonprod-subscription <nonprod-subscription-id> \
  --output json
```

With no subscription arguments, the preflight reads the same selection from the environment
(`SSLZ_PROD_SUBSCRIPTION_ID` and `SSLZ_NONPROD_SUBSCRIPTION_ID` for the pair, or `SSLZ_STARTUP_SUBSCRIPTION_ID` for one
subscription) or, when they are unset, from `.sslz/private/target.json`. `scripts/start-sslz-agent.sh` saves the
selection to that file and removes the variables from the agent's environment, so an agent runs a fixed command and
never handles the IDs. Its output and `--save` file show `sslz:tenant`, `sslz:prod-subscription` and
`sslz:nonprod-subscription` in place of the IDs, and record the tenant in the private file (finding B4-2). Arguments take precedence; a half-set pair or both modes at once is rejected before any Azure read.
If no subscription is chosen at all (or an unset variable expanded to an empty argument), the preflight reads only the
account and the subscription list and exits 2 with a founder-readable message on stderr. It names the visible
enabled subscriptions, never their IDs, and explains how to choose a production and non-production pair (or one
subscription when only one exists). It never falls back to the Azure CLI default subscription.

The first form is valid only when exactly one enabled subscription is visible in the active tenant; it deliberately maps
both `prod` and `nonprod` to that subscription. The second form requires both selected subscriptions to be visible in the
same intended tenant. The decision classifies:

- `one-subscription-startup`;
- `separate-prod-nonprod-subscriptions`;
- `expected-target-subscriptions-missing`;
- `target-subscription-tenant-mismatch`;
- `unsupported-ambiguous-multi-subscription`.

Billing evidence is classified separately as unavailable, unknown, associated with another subscription or billing
profile, or externally confirmed for the exact target. Readable billing metadata is not proof that startup credits apply.
The read-only preflight therefore never emits `confirmed-for-exact-target`; that state can be established only by current
external readiness evidence bound to the decision ID and digest. Evidence of a different benefit-backed target is an
authoritative negative result and cannot be overridden by a generic confirmation.

The topology decision includes the exact tenant and environment-to-subscription mapping, an inventory digest, a billing
evidence digest, a four-hour expiry, and a canonical decision digest. Raw billing account, billing profile, and invoice
section identifiers are represented only by SHA-256 digests. Downstream readiness, IaC, manifest, and signed approval
contracts bind the decision identity, digest, mapping, and expiry. Omission, mutation, stale evidence, replay under another
plan, or any target mismatch fails closed.

When the visible subscription inventory can safely support a different local selection, the result tells the user to
rerun with the appropriate explicit mapping. Billing-account or billing-profile visibility problems route to Azure Billing
Support. Startup credit activation, entitlement, or benefit-association uncertainty routes to Microsoft for Startups
Program Support. The readiness attestation stores only an opaque support reference; support transcripts and billing
documents stay in their authoritative systems.

## Check result

```json
{
  "id": "account.subscription.tenant-match",
  "category": "account",
  "status": "pass",
  "severity": "blocking",
  "summary": "The selected subscriptions belong to the intended tenant.",
  "evidence": {
    "tenantId": "<tenant-id>",
    "subscriptionIds": ["<prod-id>", "<nonprod-id>"]
  },
  "remediationActionIds": [],
  "documentationUrl": "https://learn.microsoft.com/startups/build/azure-getting-started/set-up-account"
}
```

### Check fields

| Field | Type | Required | Description |
|---|---|---:|---|
| `id` | string | Yes | Stable, namespaced check identifier |
| `category` | enum | Yes | Check area such as `account`, `billing`, `quota`, or `region` |
| `status` | enum | Yes | `pass`, `warning`, `fail`, `unknown`, `skipped`, or `error` |
| `severity` | enum | Yes | `blocking`, `high`, `medium`, `low`, or `info` |
| `summary` | string | Yes | Short result that states what was observed |
| `evidence` | object | Yes | Minimal structured facts supporting the result |
| `remediationActionIds` | array | Yes | IDs of proposed actions that address the result |
| `documentationUrl` | string | Yes | Official documentation for the check |
| `error` | object | No | Safe error details when `status` is `error` |

`unknown` is not success. A blocking check with `unknown`, `fail`, or `error` status prevents the deployment plan
from being approved.

## Action result

```json
{
  "id": "provider.register.microsoft-app",
  "type": "azureWrite",
  "status": "proposed",
  "summary": "Register the Microsoft.App resource provider.",
  "automatic": true,
  "approvalRequired": true,
  "risk": "low",
  "scope": "/subscriptions/<subscription-id>",
  "commandPreview": "az provider register --namespace Microsoft.App",
  "documentationUrl": "https://learn.microsoft.com/azure/azure-resource-manager/management/..."
}
```

### Action types

| Type | Meaning |
|---|---|
| `azureWrite` | The agent can perform an Azure write after approval |
| `manual` | A user must complete the action in an authenticated Microsoft experience |
| `support` | Microsoft support or program support must resolve the issue |
| `information` | No change is required; the action communicates a decision or trade-off |

### Action states

`proposed`, `approved`, `running`, `succeeded`, `failed`, `declined`, and `notApplicable`.

An action marked `automatic: true` is technically automatable. It still cannot run when `approvalRequired` is true
until the user approves the exact plan that contains it.

## Deployment plan

The deployment plan records decisions, not secrets or complete IaC output.

```json
{
  "planId": "plan-identifier",
  "planDigest": "sha256:...",
  "profile": "container-apps",
  "environments": [
    {
      "name": "prod",
      "subscriptionId": "<prod-id>",
      "primaryRegion": "eastus2",
      "secondaryRegion": "centralus",
      "regionalMode": "single-region-ready"
    }
  ],
  "services": [
    {
      "type": "Microsoft.App/managedEnvironments",
      "region": "eastus2",
      "purpose": "application compute"
    }
  ],
  "estimatedMonthlyPlatformCost": {
    "currency": "USD",
    "minimum": 0,
    "maximum": 100,
    "assumptions": ["Application usage charges are excluded."]
  },
  "iac": {
    "provider": "bicep",
    "previewType": "what-if",
    "previewArtifact": "relative/path/to/sanitized-summary.json"
  }
}
```

The plan digest binds approval to the selected subscriptions, regions, profile, services, paid plans, and proposed
actions. Recalculate the plan and request approval again if any of those values change.

## Approval

```json
{
  "required": true,
  "status": "pending",
  "planId": "plan-identifier",
  "planDigest": "sha256:...",
  "approvedAt": null,
  "expiresAt": null
}
```

The result must not store personal approval identity unless the surrounding platform has an approved audit system.
The agent should rely on that platform for authentication and audit records.

Provider-remediation approval uses the separate
[`provider-remediation-approval.schema.json`](/agent/schemas/provider-remediation-approval.schema.json) contract. It
requires non-null approval and expiry timestamps, limits the validity window to 24 hours, binds every action and plan
field, and is consumed in ignored local state before Azure execution. The result contains no personal approval
identity.

## Overall status rules

| Overall status | Rule |
|---|---|
| `pass` | All blocking checks pass and no unresolved high-severity action exists |
| `warning` | Blocking checks pass, but nonblocking warnings remain |
| `blocked` | A blocking check is `fail`, `unknown`, or `error` |
| `error` | The preflight itself could not produce a trustworthy result |

Skipped checks must include a reason in `evidence`. A check cannot be skipped merely because the agent lacks
permission; use `unknown` and propose the permission or support action instead.

## Planning gate

`blocked` is a deployment gate, not a planning stop. `planningGate` separates the two:

| `planningGate.status` | When | What happens next |
|---|---|---|
| `stop` | An unsafe target: `account.authentication.active`, `account.subscription.explicit-selection`, `account.subscription.tenant-match` or `account.subscription.topology-supported` is `fail`, `unknown` or `error` (listed in `hardStops`) | Planning stops until the target is fixed and the preflight runs again |
| `continue` | Every other blocking gap, such as credit association, a second administrator, the company domain, roles or provider registration (listed in `mustFixBeforeDeploy`) | Local workload, regional, PostgreSQL, migration, connectivity and IaC planning continue |

Pass the saved preflight to `startup-iac-plan.mjs generate --preflight <path>`: the plan summary then carries
`deploymentBlockers.mustFixBeforeDeploy`. Generation refuses a preflight whose gate is `stop` or whose tenant and
subscriptions differ from the plan target. Approved deployment refuses any plan that lists a must-fix item, and
readiness-backed (contract 3) plans still require a passing preflight in their readiness evidence.

## Error classification

| Error class | Example | Result |
|---|---|---|
| `configuration` | Wrong tenant or subscription | Blocking check and manual remediation |
| `permission` | Missing policy or billing-reader access | Blocking or warning based on selected modules |
| `billing` | Credit context is not visible | Blocking unknown and manual or support action |
| `entitlement` | Credits or benefits require transfer | Blocking support action |
| `quota` | Regional quota is insufficient | Blocking action to request quota or change region |
| `capacity` | Azure cannot currently allocate the selected SKU | Blocking alternative-region or SKU action |
| `availability` | A required service or model is unavailable in the region | Blocking region or design change |
| `policy` | Allowed-location policy rejects the target region | Blocking policy or region action |
| `transient` | Read request is throttled | Retry with bounded backoff, then return `error` |

Do not collapse these classes into a generic deployment or support failure.

## Data minimization

The output can include tenant IDs, subscription IDs, region names, resource-provider states, role names, quota
numbers, and selected service types.

The output must not include:

- access or refresh tokens;
- client secrets, certificates, keys, or connection strings;
- full billing records or payment methods;
- personal email addresses unless an approved user interface requires them;
- full Azure CLI error bodies when they contain request headers or account data;
- IaC parameter values marked secure;
- raw environment variables.

Redact sensitive values before writing artifacts or logs. A redaction failure makes the overall result `error`.

### Redacted summary for agents

An agent needs the outcome, not the identifiers. Save the full result and read only the summary:

```bash
node scripts/startup-preflight.mjs inspect --profile aks \
  --save .sslz/generated/my-plan/preflight.json --output summary
node scripts/startup-preflight.mjs summarize --input .sslz/generated/my-plan/preflight.json
```

`--save` writes the full JSON result (mode 600) to a `.json` path inside `.sslz/generated/`, which is git-ignored, and
refuses any other path or a symbolic link. `--output summary` prints the overall status, topology and benefit states,
`planningGate`, and each check and action with its id, status and summary. It omits `target`, the topology decision,
check evidence, scopes and command previews, and replaces any identifier-shaped text as a last guard. `summarize`
prints the same summary for a saved file without calling Azure.

## Initial check identifiers

| ID | Category | Blocking |
|---|---|---:|
| `account.authentication.active` | account | Yes |
| `account.subscription.explicit-selection` | account | Yes |
| `account.subscription.topology-supported` | account | Yes |
| `account.subscription.tenant-match` | account | Yes |
| `identity.secondary-admin.present` | identity | Yes |
| `identity.company-domain.verified` | identity | Yes |
| `identity.deployment-role.sufficient` | identity | Yes |
| `billing.startup-credit.context-visible` | billing | Yes |
| `billing.subscription.credit-association` | billing | Yes |
| `billing.target-benefit.topology-confirmed` | billing | Yes |
| `account.provider.required-registrations` | account | Yes |
| `quota.workload.headroom` | quota | Yes |
| `region.services.available` | region | Yes |
| `region.skus.eligible` | region | Yes |
| `region.foundry-model.available` | region | When Foundry is selected |
| `security.defender.selection-reviewed` | security | Yes |
| `operations.monitoring.destination-valid` | operations | Yes |

`operations.monitoring.destination-valid` is fail-closed for Defender workspace placement. A pass requires current
Allowed Locations, service-support, and data-residency evidence plus either explicit primary-region creation or an
approved compatible existing workspace reference. Same-subscription cross-region reuse additionally requires current
central/shared evidence; cross-subscription reuse is unsupported by these roots. Policy and residency evidence must bind
the exact tenant and target-subscription set. Missing policy evidence, denied or
unsupported regions, stale evidence, scope mismatch, and ambiguous/default placement are distinct blocking reasons.

## Example blocked result

```json
{
  "schemaVersion": "2.0.0",
  "runId": "run-identifier",
  "generatedAt": "2026-08-06T12:00:00Z",
  "mode": "plan",
  "overallStatus": "blocked",
  "target": {
    "tenantId": "<tenant-id>",
    "prodSubscriptionId": "<prod-id>",
    "nonprodSubscriptionId": "<nonprod-id>",
    "primaryRegion": "eastus2",
    "secondaryRegion": null
  },
  "checks": [
    {
      "id": "billing.subscription.credit-association",
      "category": "billing",
      "status": "unknown",
      "severity": "blocking",
      "summary": "The preflight cannot confirm that startup credits apply to both target subscriptions.",
      "evidence": {
        "reason": "The signed-in identity cannot read the billing profile."
      },
      "remediationActionIds": ["billing.verify-credit-association"],
      "documentationUrl": "https://learn.microsoft.com/startups/build/azure-getting-started/set-up-account"
    }
  ],
  "actions": [
    {
      "id": "billing.verify-credit-association",
      "type": "manual",
      "status": "proposed",
      "summary": "Verify the credit and billing-profile association before deploying.",
      "automatic": false,
      "approvalRequired": false,
      "risk": "medium",
      "scope": null,
      "commandPreview": null,
      "documentationUrl": "https://learn.microsoft.com/startups/build/azure-getting-started/set-up-account"
    }
  ],
  "deploymentPlan": null,
  "approval": {
    "required": false,
    "status": "notApplicable",
    "planId": null,
    "planDigest": null,
    "approvedAt": null,
    "expiresAt": null
  },
  "summary": {
    "checks": {"pass": 0, "warning": 0, "fail": 0, "unknown": 1, "skipped": 0, "error": 0},
    "actions": {"azureWrite": 0, "manual": 1, "support": 0, "information": 0}
  }
}
```

## Acceptance criteria and coverage

The schema and the `startup-preflight inspect` producer are implemented. Current validation confirms that the inspect
producer:

1. emits valid JSON without changing Azure;
2. produces identical status semantics for the same mocked Azure responses;
3. rejects unsupported major versions;
4. redacts sensitive values before output;
5. includes an official documentation URL for every check and action;
6. preserves the existing human-readable preflight output by default.

`plan` and `apply` are reserved schema vocabulary; `startup-preflight` does not produce those modes. The separate,
scope-limited planning and write commands use their own contracts to prevent plan creation while blocking checks remain
and to bind approval to stable plan digests.
