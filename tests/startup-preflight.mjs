#!/usr/bin/env node

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateDocument } from "../scripts/validate-agent-contracts.mjs";
import { topologyDecisionDigest } from "../scripts/subscription-topology.mjs";
import { GUID, rehydrate, withPlaceholderIds } from "../scripts/target-binding.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const script = resolve(root, "scripts/startup-preflight.mjs");
const mockAz = resolve(root, "tests/mock-az.mjs");
const prod = "22222222-2222-2222-2222-222222222222";
const nonprod = "33333333-3333-3333-3333-333333333333";
const TENANT = "11111111-1111-1111-1111-111111111111";
const preflightSchema = JSON.parse(
  readFileSync(resolve(root, "agent/schemas/preflight-result.schema.json"), "utf8"),
);
const topologySchema = JSON.parse(
  readFileSync(
    resolve(root, "agent/schemas/subscription-topology-decision.schema.json"),
    "utf8",
  ),
);

// The suite must not inherit a developer's launcher session.
const cleanEnvironment = Object.fromEntries(
  Object.entries(process.env)
    .filter(([name]) => !name.startsWith("SSLZ_"))
    // B4-2: nor a developer's saved session target (.sslz/private/target.json).
    .concat([["SSLZ_TARGET_FILE", ".sslz/generated/tests-no-session-target.json"]]),
);

function run(
  fixture,
  subscriptionArguments = [
    "--prod-subscription",
    prod,
    "--nonprod-subscription",
    nonprod,
  ],
  extraArguments = [],
  environment = {},
) {
  const trace = join(mkdtempSync(join(tmpdir(), "sslz-preflight-")), "az.trace");
  const result = spawnSync(
    process.execPath,
    [
      script,
      "inspect",
      ...subscriptionArguments,
      ...extraArguments,
      "--output",
      "json",
    ],
    {
      encoding: "utf8",
      env: {
        ...cleanEnvironment,
        ...environment,
        AZURE_CLI_PATH: process.execPath,
        AZURE_CLI_PREFIX_ARGS: JSON.stringify([mockAz]),
        AZ_FIXTURE: fixture,
        AZ_TRACE_FILE: trace,
        PREFLIGHT_RUN_ID: "test-run",
        PREFLIGHT_GENERATED_AT: "2026-08-07T12:00:00.000Z",
      },
    },
  );
  // B4-2: the output shows role tokens for the target and sslz:other-id for any other ID; resolve the target's
  // tokens to check the result's logic, and prove the raw output holds no GUID.
  assert.doesNotMatch(result.stdout + result.stderr, GUID, "The preflight output holds no GUID.");
  const argument = (name) => subscriptionArguments[subscriptionArguments.indexOf(name) + 1];
  const startup = subscriptionArguments.includes("--startup-subscription")
    ? argument("--startup-subscription")
    : subscriptionArguments.length
      ? null
      : environment.SSLZ_STARTUP_SUBSCRIPTION_ID;
  const binding = {
    tenantId: TENANT,
    prodSubscriptionId: startup ?? (subscriptionArguments.length ? argument("--prod-subscription") : environment.SSLZ_PROD_SUBSCRIPTION_ID) ?? null,
    nonprodSubscriptionId: startup ?? (subscriptionArguments.length ? argument("--nonprod-subscription") : environment.SSLZ_NONPROD_SUBSCRIPTION_ID) ?? null,
  };
  return {
    ...result,
    json: result.stdout ? rehydrate(JSON.parse(result.stdout), binding) : null,
    trace: existsSync(trace) ? readFileSync(trace, "utf8") : "",
  };
}

const success = run("az-success.json");
assert.equal(success.status, 1);
assert.equal(success.json.overallStatus, "blocked");
assert.equal(
  success.json.topologyDecision.subscriptionTopology.state,
  "separate-prod-nonprod-subscriptions",
);
assert.equal(
  success.json.topologyDecision.benefitAssociation.state,
  "credits-or-benefit-association-unknown",
);
assert.equal(
  success.json.checks.find((check) => check.id === "billing.subscription.credit-association").status,
  "unknown",
);

const tenantMismatch = run("az-tenant-mismatch.json");
assert.equal(tenantMismatch.status, 1);
assert.equal(
  tenantMismatch.json.checks.find((check) => check.id === "account.subscription.tenant-match").status,
  "fail",
);
assert.equal(
  tenantMismatch.json.topologyDecision.subscriptionTopology.state,
  "target-subscription-tenant-mismatch",
);

const denied = run("az-permission-denied.json");
assert.equal(denied.status, 1);
assert.equal(
  denied.json.checks.find((check) => check.id === "identity.deployment-role.sufficient").status,
  "unknown",
);
assert.doesNotMatch(denied.stdout, /fixture-secret|founder@startup\.example/);

const missingProvider = run("az-missing-provider.json");
assert.equal(missingProvider.status, 1);
assert.equal(
  missingProvider.json.checks.find((check) => check.id === "account.provider.required-registrations").status,
  "fail",
);
assert.equal(missingProvider.json.summary.actions.azureWrite, 1);

const missingAksProvider = run(
  "az-one-subscription-missing-aks-provider.json",
  ["--startup-subscription", prod],
  ["--profile", "aks", "--profile", "postgresql", "--profile", "foundry"],
);
const missingAksProviderCheck = missingAksProvider.json.checks.find(
  (check) => check.id === "account.provider.required-registrations",
);
assert.equal(missingAksProviderCheck.status, "fail");
assert.deepEqual(missingAksProviderCheck.evidence.selectedProfiles, [
  "aks",
  "foundry",
  "postgresql",
]);
assert(
  missingAksProviderCheck.evidence.missingProviders.every(
    ({ namespace }) => namespace === "Microsoft.ContainerService",
  ),
);
assert.deepEqual(missingAksProviderCheck.evidence.missingProviders, [
  {
    environment: "prod",
    namespace: "Microsoft.ContainerService",
  },
]);
assert(
  missingAksProviderCheck.remediationActionIds.includes(
    "provider.register.prod.microsoft-containerservice",
  ),
);
assert.equal(missingAksProviderCheck.remediationActionIds.length, 1);
assert.equal(missingAksProvider.json.summary.actions.azureWrite, 1);
assert.match(
  missingAksProvider.json.actions.find(
    ({ id }) => id === "provider.register.prod.microsoft-containerservice",
  ).summary,
  /selected startup subscription/,
);

const throttled = run("az-throttled.json");
assert.equal(
  throttled.json.checks.find((check) => check.id === "region.services.available").error.class,
  "transient",
);

const billingUnavailable = run("az-billing-unavailable.json");
assert.equal(
  billingUnavailable.json.checks.find((check) => check.id === "billing.startup-credit.context-visible").status,
  "unknown",
);
assert.equal(
  billingUnavailable.json.topologyDecision.benefitAssociation.state,
  "billing-evidence-unavailable",
);

const subscriptionMismatch = run("az-subscription-mismatch.json");
assert.equal(subscriptionMismatch.status, 1);
assert.equal(
  subscriptionMismatch.json.checks.find(
    (check) => check.id === "account.subscription.explicit-selection",
  ).status,
  "fail",
);
assert.equal(
  subscriptionMismatch.json.topologyDecision.subscriptionTopology.state,
  "expected-target-subscriptions-missing",
);

const oneSubscription = run("az-one-subscription.json", [
  "--startup-subscription",
  prod,
]);
assert.equal(oneSubscription.status, 1);
assert.equal(
  oneSubscription.json.topologyDecision.subscriptionTopology.state,
  "one-subscription-startup",
);
assert.deepEqual(
  oneSubscription.json.topologyDecision.environments.map(
    (environment) => environment.subscriptionId,
  ),
  [prod, prod],
);

const ambiguous = run("az-ambiguous-subscriptions.json", [
  "--startup-subscription",
  prod,
]);
assert.equal(
  ambiguous.json.topologyDecision.subscriptionTopology.state,
  "unsupported-ambiguous-multi-subscription",
);
assert.equal(
  ambiguous.json.checks.find(
    (check) => check.id === "account.subscription.topology-supported",
  ).status,
  "fail",
);

const benefitsElsewhere = run("az-benefits-different-subscription.json");
assert.equal(
  benefitsElsewhere.json.topologyDecision.benefitAssociation.state,
  "benefits-on-different-subscription-or-billing-profile",
);
assert.equal(
  benefitsElsewhere.json.checks.find(
    (check) => check.id === "billing.target-benefit.topology-confirmed",
  ).status,
  "fail",
);
assert.equal(
  benefitsElsewhere.json.topologyDecision.benefitAssociation
    .authoritativeEvidence,
  true,
);

const invalidSubscription = spawnSync(
  process.execPath,
  [
    script,
    "inspect",
    "--prod-subscription",
    "not-a-subscription;provider register",
    "--nonprod-subscription",
    nonprod,
    "--output",
    "json",
  ],
  { encoding: "utf8" },
);
assert.equal(invalidSubscription.status, 2);
assert.match(invalidSubscription.stderr, /canonical UUIDs/);

// B13: account-readiness gaps block deployment, not planning; an unsafe target stops planning.
assert.equal(success.json.planningGate.status, "continue");
assert.deepEqual(success.json.planningGate.hardStops, []);
const successMustFix = success.json.planningGate.mustFixBeforeDeploy.map(({ id }) => id);
for (const id of [
  "identity.secondary-admin.present",
  "billing.subscription.credit-association",
  "billing.target-benefit.topology-confirmed",
]) {
  assert(successMustFix.includes(id), `${id} must be listed as must-fix-before-deploy.`);
}
assert(
  success.json.planningGate.mustFixBeforeDeploy.every(({ actionIds }) => actionIds.length > 0),
  "Every must-fix item names its remediation action.",
);
assert.equal(missingProvider.json.planningGate.status, "continue");
assert(
  missingProvider.json.planningGate.mustFixBeforeDeploy.some(
    ({ id }) => id === "account.provider.required-registrations",
  ),
);
assert.equal(denied.json.planningGate.status, "continue", "Unreadable roles are a deployment blocker, not a target problem.");
for (const [result, hardStop] of [
  [tenantMismatch, "account.subscription.tenant-match"],
  [subscriptionMismatch, "account.subscription.explicit-selection"],
  [ambiguous, "account.subscription.topology-supported"],
]) {
  assert.equal(result.json.planningGate.status, "stop");
  assert(result.json.planningGate.hardStops.some(({ id }) => id === hardStop), hardStop);
  assert(
    result.json.planningGate.mustFixBeforeDeploy.every(({ id }) => !id.startsWith("account.subscription.")),
  );
}
const textGate = spawnSync(
  process.execPath,
  [script, "inspect", "--prod-subscription", prod, "--nonprod-subscription", nonprod, "--output", "text"],
  {
    encoding: "utf8",
    env: {
      ...cleanEnvironment,
      AZURE_CLI_PATH: process.execPath,
      AZURE_CLI_PREFIX_ARGS: JSON.stringify([mockAz]),
      AZ_FIXTURE: "az-success.json",
    },
  },
);
assert.match(textGate.stdout, /Planning: CONTINUE\. Local planning can continue\. Deployment stays blocked/);
assert.match(textGate.stdout, /- Must fix before deploy: identity\.secondary-admin\.present/);

// B10: a redacted summary for the agent, the full result saved to an ignored file, and summarize for saved files.
const guid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const saveDirectory = `.sslz/generated/tests-preflight-${process.pid}`;
try {
  const saved = run("az-missing-provider.json", undefined, ["--save", `${saveDirectory}/preflight.json`]);
  assert.equal(saved.status, 1);
  assert.deepEqual(saved.json, missingProvider.json, "--save does not change the JSON result.");
  const savedFile = resolve(root, saveDirectory, "preflight.json");
  assert.doesNotMatch(readFileSync(savedFile, "utf8"), GUID, "B4-2: the saved result holds no GUID.");
  assert.deepEqual(
    rehydrate(JSON.parse(readFileSync(savedFile, "utf8")), { tenantId: TENANT, prodSubscriptionId: prod, nonprodSubscriptionId: nonprod }),
    missingProvider.json,
  );
  assert.equal(statSync(savedFile).mode & 0o777, 0o600);
  assert.equal(spawnSync("git", ["check-ignore", "-q", `${saveDirectory}/preflight.json`], { cwd: root }).status, 0);

  const summaryRun = spawnSync(
    process.execPath,
    [script, "inspect", "--output", "summary", "--save", `${saveDirectory}/summary-run.json`],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        ...cleanEnvironment,
        SSLZ_PROD_SUBSCRIPTION_ID: prod,
        SSLZ_NONPROD_SUBSCRIPTION_ID: nonprod,
        AZURE_CLI_PATH: process.execPath,
        AZURE_CLI_PREFIX_ARGS: JSON.stringify([mockAz]),
        AZ_FIXTURE: "az-missing-provider.json",
        PREFLIGHT_RUN_ID: "test-run",
        PREFLIGHT_GENERATED_AT: "2026-08-07T12:00:00.000Z",
      },
    },
  );
  assert.equal(summaryRun.status, 1);
  assert.doesNotMatch(summaryRun.stdout, guid, "The summary carries no IDs.");
  assert.doesNotMatch(summaryRun.stdout, /commandPreview|\/subscriptions\//);
  const summary = JSON.parse(summaryRun.stdout);
  assert.equal(summary.redacted, true);
  assert.equal(summary.savedTo, `${saveDirectory}/summary-run.json`);
  assert.equal(summary.overallStatus, "blocked");
  assert.equal(summary.subscriptionTopology, "separate-prod-nonprod-subscriptions");
  assert.equal(summary.planningGate.status, "continue");
  assert.deepEqual(
    summary.checks.map(({ id, status }) => [id, status]),
    missingProvider.json.checks.map(({ id, status }) => [id, status]),
  );
  assert(summary.actions.some(({ id, type }) => id.startsWith("provider.register.") && type === "azureWrite"));
  assert.deepEqual(summary.counts, missingProvider.json.summary);

  const summarized = spawnSync(process.execPath, [script, "summarize", "--input", `${saveDirectory}/summary-run.json`], {
    cwd: root,
    encoding: "utf8",
    env: { ...cleanEnvironment, AZURE_CLI_PATH: "/nonexistent/az" },
  });
  assert.equal(summarized.status, 0, summarized.stderr);
  assert.deepEqual(JSON.parse(summarized.stdout), { ...summary, savedTo: null }, "summarize makes no Azure call.");
  for (const [args, message] of [
    [["summarize", "--input", `${saveDirectory}/missing.json`], /Cannot summarize/],
    [["inspect", "--prod-subscription", prod, "--nonprod-subscription", nonprod, "--save", "docs/preflight.json"], /inside \.sslz\/generated/],
    [["inspect", "--prod-subscription", prod, "--nonprod-subscription", nonprod, "--save", `${saveDirectory}/x.txt`], /\.json file/],
  ]) {
    const refused = spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: "utf8", env: cleanEnvironment });
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, message);
  }
  assert.equal(existsSync(resolve(root, "docs/preflight.json")), false);
} finally {
  rmSync(resolve(root, saveDirectory), { recursive: true, force: true });
}

// B2: with no subscription arguments, the target comes from the launcher's SSLZ_* variables.
const fromEnvironmentPair = run("az-success.json", [], [], {
  SSLZ_PROD_SUBSCRIPTION_ID: prod,
  SSLZ_NONPROD_SUBSCRIPTION_ID: nonprod,
});
assert.equal(fromEnvironmentPair.status, success.status);
assert.deepEqual(fromEnvironmentPair.json, success.json);
const fromEnvironmentOne = run("az-one-subscription.json", [], [], {
  SSLZ_STARTUP_SUBSCRIPTION_ID: prod,
});
assert.deepEqual(fromEnvironmentOne.json, oneSubscription.json);
const argumentsWin = run("az-success.json", undefined, [], {
  SSLZ_STARTUP_SUBSCRIPTION_ID: nonprod,
});
assert.deepEqual(argumentsWin.json, success.json);
for (const [environment, message] of [
  [{ SSLZ_PROD_SUBSCRIPTION_ID: prod }, /Only one of SSLZ_PROD_SUBSCRIPTION_ID and SSLZ_NONPROD_SUBSCRIPTION_ID/],
  [
    { SSLZ_PROD_SUBSCRIPTION_ID: prod, SSLZ_NONPROD_SUBSCRIPTION_ID: nonprod, SSLZ_STARTUP_SUBSCRIPTION_ID: prod },
    /Unset one mode/,
  ],
  [{ SSLZ_PROD_SUBSCRIPTION_ID: "not-an-id", SSLZ_NONPROD_SUBSCRIPTION_ID: nonprod }, /canonical UUIDs/],
]) {
  const rejected = run("az-success.json", [], [], environment);
  assert.equal(rejected.status, 2);
  assert.match(rejected.stderr, message);
  assert.equal(rejected.trace, "", "A rejected target must not reach Azure.");
  assert.doesNotMatch(rejected.stderr, /[0-9a-f]{8}-[0-9a-f]{4}-/i, "Errors never echo subscription IDs.");
}

// B8: no target in a multi-subscription tenant gives a founder-readable choice, never an argument error.
for (const [fixture, subscriptionArguments, expected, forbidden] of [
  [
    "az-named-subscriptions.json",
    [],
    [/^Choose your production and non-production subscriptions\./, /sees 3 enabled subscriptions in this tenant \(contoso-nonprod, contoso-prod, contoso-shared\)/, /never picks one/, /start-sslz-agent\.sh --client claude \(or copilot or codex, whichever assistant you use\)/],
    /Retired|Other tenant/,
  ],
  [
    "az-named-subscriptions.json",
    ["--prod-subscription", "", "--nonprod-subscription", ""],
    [/^Choose your production and non-production subscriptions\./],
    /Unsupported or incomplete argument/,
  ],
  ["az-named-one-subscription.json", [], [/one enabled subscription in this tenant: Startup\./, /SSLZ_STARTUP_SUBSCRIPTION_ID/], /Choose your/],
  ["az-no-subscriptions.json", [], [/sees no enabled subscription/, /docs\/ci-cd-setup\.md/], /Choose your/],
  ["az-signed-out.json", [], [/sign-in could not be confirmed/, /az login --tenant <tenant-id>/], /sees/],
]) {
  const noTarget = run(fixture, subscriptionArguments);
  assert.equal(noTarget.status, 2);
  assert.equal(noTarget.stdout, "");
  for (const pattern of expected) assert.match(noTarget.stderr, pattern);
  assert.doesNotMatch(noTarget.stderr, forbidden);
  assert.doesNotMatch(noTarget.stderr, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i, "The message never prints IDs.");
  assert.match(noTarget.trace, /^account show --output json\n(account list --all --output json\n)?$/);
}
const planningOnly = run("az-named-subscriptions.json", [], [], { SSLZ_DISCOVERY_ONLY: "1" });
assert.equal(planningOnly.status, 2);
assert.match(planningOnly.stderr, /planning-only mode/);
assert.equal(planningOnly.trace, "", "Planning-only mode reads no Azure account.");

for (const result of [
  success,
  tenantMismatch,
  denied,
  missingProvider,
  missingAksProvider,
  throttled,
  billingUnavailable,
  subscriptionMismatch,
  oneSubscription,
  ambiguous,
  benefitsElsewhere,
]) {
  validateDocument(preflightSchema, withPlaceholderIds(result.json));
  validateDocument(topologySchema, withPlaceholderIds(result.json.topologyDecision));
  // B4-2: an ID outside the target is shown as sslz:other-id, so the digest is checked where none appears.
  if (!JSON.stringify(result.json.topologyDecision).includes("sslz:other-id")) {
    assert.equal(
      topologyDecisionDigest(result.json.topologyDecision),
      result.json.topologyDecision.decisionDigest,
    );
  }
  assert.doesNotMatch(
    result.trace,
    /\b(create|delete|register|unregister|update|set|assign|remove|apply|deploy)\b/i,
  );
  assert.doesNotMatch(
    result.stdout,
    /billing-account-fixture|billing-profile-fixture|founder@startup\.example|fixture-secret/,
  );
}

const source = readFileSync(script, "utf8");
assert.doesNotMatch(
  source,
  /\bazJson\(\[[^\]]*"(create|delete|register|unregister|update|set|assign|remove|apply|deploy)"/s,
);

const startupInputSchema = JSON.parse(
  readFileSync(resolve(root, "agent/schemas/startup-input.schema.json"), "utf8"),
);
const startupInput = JSON.parse(
  readFileSync(resolve(root, "agent/examples/startup-input.json"), "utf8"),
);
assert.throws(
  () =>
    validateDocument(startupInputSchema, {
      ...startupInput,
      company: { ...startupInput.company, engineeringTeamSize: 51 },
    }),
  /maximum value is 50/,
);

execFileSync(process.execPath, [resolve(root, "scripts/validate-agent-contracts.mjs")], {
  stdio: "inherit",
});
console.log("Startup preflight fixture tests passed.");
