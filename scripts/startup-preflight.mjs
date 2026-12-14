#!/usr/bin/env node

import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildTopologyDecision } from "./subscription-topology.mjs";
import {
  TARGET_VARIABLES,
  guardAgentOutput,
  recordTenant,
  redact,
  rehydrate,
  sessionBinding,
  targetFromEnvironment,
  withPlaceholderIds,
} from "./target-binding.mjs";
import { validateDocument } from "./validate-agent-contracts.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const catalog = JSON.parse(
  readFileSync(resolve(root, "agent/checks/check-catalog.json"), "utf8"),
);
const preflightResultSchema = JSON.parse(
  readFileSync(resolve(root, "agent/schemas/preflight-result.schema.json"), "utf8"),
);
const catalogById = new Map(catalog.checks.map((check) => [check.id, check]));
const baselineProviders = [
  "Microsoft.Authorization",
  "Microsoft.Insights",
  "Microsoft.KeyVault",
  "Microsoft.Network",
  "Microsoft.OperationalInsights",
  "Microsoft.Resources",
];
const workloadProfiles = new Map(
  ["container-apps", "aks", "postgresql", "foundry", "gpu"].map((profileId) => {
    const profile = JSON.parse(
      readFileSync(resolve(root, `agent/profiles/${profileId}.json`), "utf8"),
    );
    return [profile.id, profile];
  }),
);
const sufficientRoles = new Set(["Owner", "Contributor"]);
const uuidPattern =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const sensitivePattern =
  /(access|refresh)[_-]?token|client[_-]?secret|connection[_-]?string|authorization:\s*bearer|-----BEGIN [A-Z ]+PRIVATE KEY-----/gi;
const emailPattern = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;

function usage(message, exitCode = 2) {
  if (message) {
    console.error(message);
  }
  // B3-10: --help prints the usage to stdout and exits 0; a usage error prints it to stderr and exits 2.
  const print = exitCode === 0 ? console.log : console.error;
  print(
    "Usage: startup-preflight.sh inspect [--startup-subscription <id> | --prod-subscription <id> --nonprod-subscription <id>] [--profile <id>]... [--output json|text|summary] [--save .sslz/generated/<name>/preflight.json]",
  );
  print(
    "       startup-preflight.sh summarize --input .sslz/generated/<name>/preflight.json   (redacted summary, no Azure calls)",
  );
  print(
    "With no subscription arguments, the target is the one the launcher saved (.sslz/private/target.json), or SSLZ_PROD_SUBSCRIPTION_ID and SSLZ_NONPROD_SUBSCRIPTION_ID, or SSLZ_STARTUP_SUBSCRIPTION_ID for one subscription. Output shows roles, never IDs.",
  );
  process.exit(exitCode);
}

// B4-2: the target comes from the SSLZ_* variables or the session's private target file; values are never printed.

function parseArguments(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    usage(null, 0);
  }
  if (argv[0] === "summarize") {
    if (argv.length !== 3 || argv[1] !== "--input" || !argv[2]) {
      usage("summarize needs exactly --input <saved preflight.json>.");
    }
    return { mode: "summarize", inputPath: argv[2] };
  }
  if (argv[0] !== "inspect") {
    usage("Only inspect and summarize modes are supported.");
  }

  const options = { mode: "inspect", output: "text", profiles: [] };
  for (let index = 1; index < argv.length; index += 1) {
    const argument = argv[index];
    const value = argv[index + 1];
    if (
      ["--prod-subscription", "--nonprod-subscription", "--startup-subscription"].includes(argument) &&
      value === ""
    ) {
      // An unset shell variable expanded to nothing: treat it as no selection, never as a value.
      index += 1;
    } else if (argument === "--prod-subscription" && value) {
      options.prodSubscriptionId = value;
      index += 1;
    } else if (argument === "--nonprod-subscription" && value) {
      options.nonprodSubscriptionId = value;
      index += 1;
    } else if (argument === "--startup-subscription" && value) {
      options.startupSubscriptionId = value;
      index += 1;
    } else if (argument === "--output" && value) {
      options.output = value;
      index += 1;
    } else if (argument === "--save" && value) {
      options.savePath = value;
      index += 1;
    } else if (argument === "--profile" && value) {
      options.profiles.push(value);
      index += 1;
    } else {
      usage(`Unsupported or incomplete argument: ${argument}`);
    }
  }

  if (
    !options.startupSubscriptionId &&
    !options.prodSubscriptionId &&
    !options.nonprodSubscriptionId
  ) {
    const fromEnvironment = targetFromEnvironment();
    if (fromEnvironment.error) {
      usage(fromEnvironment.error);
    }
    if (fromEnvironment.missing) {
      return { ...options, targetMissing: true };
    }
    Object.assign(options, fromEnvironment);
    options.targetSource = "environment";
  }
  const hasExplicitPair =
    options.prodSubscriptionId && options.nonprodSubscriptionId;
  if (
    (!options.startupSubscriptionId && !hasExplicitPair) ||
    (options.startupSubscriptionId &&
      (options.prodSubscriptionId || options.nonprodSubscriptionId))
  ) {
    usage(
      "Select either one startup subscription or an explicit prod/nonprod pair.",
    );
  }
  const suppliedIds = options.startupSubscriptionId
    ? [options.startupSubscriptionId]
    : [options.prodSubscriptionId, options.nonprodSubscriptionId];
  if (suppliedIds.some((id) => !uuidPattern.test(id))) {
    usage("Subscription IDs must be canonical UUIDs.");
  }
  if (options.startupSubscriptionId) {
    options.selectionMode = "one-subscription";
    options.prodSubscriptionId = options.startupSubscriptionId;
    options.nonprodSubscriptionId = options.startupSubscriptionId;
  } else {
    options.selectionMode = "explicit-prod-nonprod";
  }
  options.prodSubscriptionId = options.prodSubscriptionId.toLowerCase();
  options.nonprodSubscriptionId = options.nonprodSubscriptionId.toLowerCase();
  if (!["json", "text", "summary"].includes(options.output)) {
    usage("--output must be json, text or summary.");
  }
  if (options.savePath) {
    options.saveAbsolutePath = generatedOutputPath(options.savePath);
  }
  options.profiles =
    options.profiles.length > 0
      ? [...new Set(options.profiles)].sort()
      : ["container-apps"];
  const unknownProfiles = options.profiles.filter(
    (profileId) => !workloadProfiles.has(profileId),
  );
  if (unknownProfiles.length > 0) {
    usage(`Unsupported workload profile: ${unknownProfiles.join(", ")}.`);
  }
  options.requiredProviders = [
    ...new Set([
      ...baselineProviders,
      ...options.profiles.flatMap(
        (profileId) => workloadProfiles.get(profileId).providerNamespaces,
      ),
    ]),
  ].sort();
  return options;
}

function sanitize(value) {
  return String(value ?? "")
    .replace(sensitivePattern, "[REDACTED]")
    .replace(emailPattern, "[REDACTED-EMAIL]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
}

function classifyError(error) {
  const message = sanitize(error.stderr || error.message);
  if (/too many requests|throttl|429/i.test(message)) {
    return {
      class: "transient",
      code: "azure.request.throttled",
      message: "Azure throttled a read request. Retry the preflight later.",
    };
  }
  if (/forbidden|authorizationfailed|permission|does not have authorization/i.test(message)) {
    return {
      class: "permission",
      code: "azure.read.permission-denied",
      message: "The signed-in identity cannot read the required Azure evidence.",
    };
  }
  return {
    class: "configuration",
    code: "azure.read.failed",
    message: message || "An Azure read request failed.",
  };
}

function azJson(args) {
  const executable = process.env.AZURE_CLI_PATH || "az";
  const prefixArguments = process.env.AZURE_CLI_PREFIX_ARGS
    ? JSON.parse(process.env.AZURE_CLI_PREFIX_ARGS)
    : [];
  const output = execFileSync(executable, [...prefixArguments, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024,
  });
  return output.trim() ? JSON.parse(output) : null;
}

function readEvidence(args) {
  try {
    return { value: azJson(args) };
  } catch (error) {
    return { error: classifyError(error) };
  }
}

function makeCheck(id, status, summary, evidence = {}, remediationActionIds = [], error) {
  const definition = catalogById.get(id);
  if (!definition) {
    throw new Error(`Unknown check identifier: ${id}`);
  }
  const result = {
    id,
    category: definition.category,
    status,
    severity: definition.severity,
    summary,
    evidence,
    remediationActionIds,
    documentationUrl: definition.documentationUrl,
  };
  if (error) {
    result.error = error;
  }
  return result;
}

function makeAction(
  id,
  type,
  summary,
  documentationUrl,
  { scope = null, commandPreview = null, automatic = false, approvalRequired = false, risk = "medium" } = {},
) {
  return {
    id,
    type,
    status: "proposed",
    summary,
    automatic,
    approvalRequired,
    risk,
    scope,
    commandPreview,
    documentationUrl,
  };
}

function subscriptionStateCheck(subscription, environment, requestedId) {
  if (subscription.error) {
    return makeCheck(
      "account.subscription.explicit-selection",
      "error",
      `The ${environment} subscription could not be read.`,
      { environment },
      ["account.review-subscription-access"],
      subscription.error,
    );
  }
  if (
    subscription.value?.id !== requestedId ||
    subscription.value.state !== "Enabled"
  ) {
    return makeCheck(
      "account.subscription.explicit-selection",
      "fail",
      `The ${environment} subscription is not enabled or does not match the requested ID.`,
      {
        environment,
        requestedSubscriptionId: requestedId,
        returnedSubscriptionId: subscription.value?.id ?? null,
        state: subscription.value?.state ?? "unknown",
      },
      ["account.review-subscription-access"],
    );
  }
  return null;
}

function roleNames(roleEvidence) {
  if (!Array.isArray(roleEvidence.value)) {
    return [];
  }
  return [
    ...new Set(
      roleEvidence.value
        .map((role) => role.roleDefinitionName)
        .filter((role) => typeof role === "string"),
    ),
  ].sort();
}

function countBy(items, key, values) {
  return Object.fromEntries(
    values.map((value) => [value, items.filter((item) => item[key] === value).length]),
  );
}

function evaluate(options) {
  const checks = [];
  const actions = [];
  // B4-2: not a GUID, so no output an agent reads holds one.
  options.runId = process.env.PREFLIGHT_RUN_ID || `preflight-${randomBytes(8).toString("hex")}`;
  options.generatedAt =
    process.env.PREFLIGHT_GENERATED_AT || new Date().toISOString();
  const generatedAt = Date.parse(options.generatedAt);
  options.expiresAt = new Date(generatedAt + 4 * 60 * 60 * 1000).toISOString();
  const account = readEvidence(["account", "show", "--output", "json"]);

  if (account.error) {
    actions.push(
      makeAction(
        "account.authenticate-azure-cli",
        "manual",
        "Authenticate Azure CLI with the intended tenant, then run the preflight again.",
        catalogById.get("account.authentication.active").documentationUrl,
        { risk: "low" },
      ),
    );
    checks.push(
      makeCheck(
        "account.authentication.active",
        "error",
        "Azure CLI authentication could not be confirmed.",
        {},
        ["account.authenticate-azure-cli"],
        account.error,
      ),
    );
    const topologyDecision = buildTopologyDecision({
      runId: options.runId,
      generatedAt: options.generatedAt,
      expiresAt: options.expiresAt,
      selectionMode: options.selectionMode,
      tenantId: null,
      environments: [
        { name: "prod", subscriptionId: options.prodSubscriptionId },
        { name: "nonprod", subscriptionId: options.nonprodSubscriptionId },
      ],
      visibleSubscriptions: [],
      subscriptionReadErrors: true,
      targetTenantMismatch: false,
      billingProperties: [],
      billingReadFailed: true,
      benefits: [],
      benefitsReadFailed: true,
    });
    return finish(options, null, checks, actions, topologyDecision);
  }

  const tenantId = account.value?.tenantId ?? null;
  const principalId = account.value?.user?.name ?? null;
  checks.push(
    makeCheck(
      "account.authentication.active",
      tenantId ? "pass" : "fail",
      tenantId
        ? "Azure CLI authentication is active."
        : "Azure CLI returned no tenant for the active account.",
      { tenantId },
      tenantId ? [] : ["account.authenticate-azure-cli"],
    ),
  );
  const subscriptionInventory = readEvidence([
    "account",
    "list",
    "--all",
    "--output",
    "json",
  ]);

  const subscriptions = [
    {
      environment: "prod",
      id: options.prodSubscriptionId,
      evidence: readEvidence([
        "account",
        "show",
        "--subscription",
        options.prodSubscriptionId,
        "--output",
        "json",
      ]),
    },
    {
      environment: "nonprod",
      id: options.nonprodSubscriptionId,
      evidence: readEvidence([
        "account",
        "show",
        "--subscription",
        options.nonprodSubscriptionId,
        "--output",
        "json",
      ]),
    },
  ];
  const stateFailures = subscriptions
    .map((item) =>
      subscriptionStateCheck(item.evidence, item.environment, item.id),
    )
    .filter(Boolean);
  if (stateFailures.length) {
    checks.push(...stateFailures);
    actions.push(
      makeAction(
        "account.review-subscription-access",
        "manual",
        "Confirm both subscription IDs are enabled and visible to the signed-in identity.",
        catalogById.get("account.subscription.explicit-selection").documentationUrl,
        { risk: "low" },
      ),
    );
  } else {
    checks.push(
      makeCheck(
        "account.subscription.explicit-selection",
        "pass",
        "Both target subscriptions are explicitly selected and enabled.",
        {
          prodSubscriptionId: options.prodSubscriptionId,
          nonprodSubscriptionId: options.nonprodSubscriptionId,
        },
      ),
    );
  }

  const subscriptionTenants = subscriptions
    .map((item) => item.evidence.value?.tenantId)
    .filter(Boolean);
  const tenantMatch =
    subscriptionTenants.length === 2 &&
    subscriptionTenants.every((subscriptionTenant) => subscriptionTenant === tenantId);
  checks.push(
    makeCheck(
      "account.subscription.tenant-match",
      tenantMatch ? "pass" : "fail",
      tenantMatch
        ? "Both target subscriptions belong to the active tenant."
        : "The target subscriptions and active account do not share one tenant.",
      { tenantId, subscriptionTenantIds: [...new Set(subscriptionTenants)].sort() },
      tenantMatch ? [] : ["account.select-correct-tenant"],
    ),
  );
  if (!tenantMatch) {
    actions.push(
      makeAction(
        "account.select-correct-tenant",
        "manual",
        "Sign in to the tenant that owns both target subscriptions.",
        catalogById.get("account.subscription.tenant-match").documentationUrl,
        { risk: "low" },
      ),
    );
  }

  const roleResults = subscriptions.map((item) => ({
    environment: item.environment,
    evidence: readEvidence([
      "role",
      "assignment",
      "list",
      "--assignee",
      principalId || "__unresolved_principal__",
      "--include-inherited",
      "--subscription",
      item.id,
      "--all",
      "--output",
      "json",
    ]),
  }));
  const roleReadFailure = roleResults.find((item) => item.evidence.error);
  const roles = Object.fromEntries(
    roleResults.map((item) => [item.environment, roleNames(item.evidence)]),
  );
  const rolesSufficient =
    !roleReadFailure &&
    Object.values(roles).every((names) => names.some((role) => sufficientRoles.has(role)));
  checks.push(
    makeCheck(
      "identity.deployment-role.sufficient",
      roleReadFailure ? "unknown" : rolesSufficient ? "pass" : "fail",
      roleReadFailure
        ? "Effective deployment roles could not be read."
        : rolesSufficient
          ? "A sufficient deployment role is visible on both subscriptions."
          : "Owner or Contributor is not visible on both target subscriptions.",
      { roles },
      rolesSufficient ? [] : ["identity.review-deployment-role"],
      roleReadFailure?.evidence.error,
    ),
  );
  if (!rolesSufficient) {
    actions.push(
      makeAction(
        "identity.review-deployment-role",
        "manual",
        "Have an administrator review least-privilege deployment access for both subscriptions.",
        catalogById.get("identity.deployment-role.sufficient").documentationUrl,
      ),
    );
  }

  const policies = subscriptions.map((item) => ({
    environment: item.environment,
    evidence: readEvidence([
      "policy",
      "assignment",
      "list",
      "--subscription",
      item.id,
      "--output",
      "json",
    ]),
  }));
  const policyFailure = policies.find((item) => item.evidence.error);
  checks.push(
    makeCheck(
      "region.services.available",
      policyFailure ? "unknown" : "warning",
      policyFailure
        ? "Subscription policy evidence could not be read for regional planning."
        : "Policy assignments are readable; service availability is deferred to regional planning.",
      {
        policyAssignmentCounts: Object.fromEntries(
          policies.map((item) => [
            item.environment,
            Array.isArray(item.evidence.value) ? item.evidence.value.length : 0,
          ]),
        ),
      },
      policyFailure ? ["account.review-policy-access"] : [],
      policyFailure?.evidence.error,
    ),
  );
  if (policyFailure) {
    actions.push(
      makeAction(
        "account.review-policy-access",
        "manual",
        "Grant read access to subscription policy assignments or have an administrator review them.",
        catalogById.get("region.services.available").documentationUrl,
      ),
    );
  }

  const providerTargets = subscriptions.filter(
    (item, index, items) =>
      index === items.findIndex((candidate) => candidate.id === item.id),
  );
  const providerResults = providerTargets.map((item) => ({
    environment: item.environment,
    id: item.id,
    evidence: readEvidence([
      "provider",
      "list",
      "--subscription",
      item.id,
      "--output",
      "json",
    ]),
  }));
  const providerFailure = providerResults.find((item) => item.evidence.error);
  const missingProviders = providerResults.flatMap((item) => {
    if (!Array.isArray(item.evidence.value)) {
      return [];
    }
    const states = new Map(
      item.evidence.value.map((provider) => [
        String(provider.namespace).toLowerCase(),
        provider.registrationState,
      ]),
    );
    return options.requiredProviders
      .filter((provider) => states.get(provider.toLowerCase()) !== "Registered")
      .map((provider) => ({ environment: item.environment, namespace: provider }));
  });
  const remediationProviders = missingProviders.filter((provider, index, items) => {
    const subscriptionId =
      provider.environment === "prod"
        ? options.prodSubscriptionId
        : options.nonprodSubscriptionId;
    return (
      index ===
      items.findIndex((candidate) => {
        const candidateSubscriptionId =
          candidate.environment === "prod"
            ? options.prodSubscriptionId
            : options.nonprodSubscriptionId;
        return (
          candidateSubscriptionId === subscriptionId &&
          candidate.namespace === provider.namespace
        );
      })
    );
  });
  const providerActionIds = remediationProviders.map(
    (provider) =>
      `provider.register.${provider.environment}.${provider.namespace
        .toLowerCase()
        .replaceAll(".", "-")}`,
  );
  checks.push(
    makeCheck(
      "account.provider.required-registrations",
      providerFailure ? "unknown" : missingProviders.length ? "fail" : "pass",
      providerFailure
        ? "Resource-provider registration states could not be read."
        : missingProviders.length
          ? "One or more required resource providers are not registered."
          : options.selectionMode === "one-subscription"
            ? "Required resource providers are registered in the selected startup subscription."
            : "Required resource providers are registered in both subscriptions.",
      {
        selectedProfiles: options.profiles,
        requiredProviders: options.requiredProviders,
        missingProviders,
      },
      providerFailure ? ["account.review-provider-access"] : providerActionIds,
      providerFailure?.evidence.error,
    ),
  );
  if (providerFailure) {
    actions.push(
      makeAction(
        "account.review-provider-access",
        "manual",
        "Grant read access to resource-provider registration states.",
        catalogById.get("account.provider.required-registrations").documentationUrl,
      ),
    );
  }
  remediationProviders.forEach((provider, index) => {
    const subscriptionId =
      provider.environment === "prod"
        ? options.prodSubscriptionId
        : options.nonprodSubscriptionId;
    const subscriptionDescription =
      options.selectionMode === "one-subscription"
        ? "selected startup subscription"
        : `${provider.environment} subscription`;
    const commandArguments = [
      "az",
      "provider",
      "register",
      "--subscription",
      subscriptionId,
      "--namespace",
      provider.namespace,
    ];
    actions.push(
      makeAction(
        providerActionIds[index],
        "azureWrite",
        `Register ${provider.namespace} in the ${subscriptionDescription} after explicit approval.`,
        catalogById.get("account.provider.required-registrations").documentationUrl,
        {
          automatic: true,
          approvalRequired: true,
          risk: "low",
          scope: `/subscriptions/${subscriptionId}`,
          commandPreview: commandArguments.join(" "),
        },
      ),
    );
  });

  const domains = readEvidence(["rest", "--method", "get", "--url", "https://graph.microsoft.com/v1.0/domains"]);
  const verifiedDomains = Array.isArray(domains.value?.value)
    ? domains.value.value.filter((domain) => domain.isVerified).map((domain) => domain.id).sort()
    : [];
  const hasCompanyDomain = verifiedDomains.some(
    (domain) => !domain.endsWith(".onmicrosoft.com"),
  );
  checks.push(
    makeCheck(
      "identity.company-domain.verified",
      domains.error ? "unknown" : hasCompanyDomain ? "pass" : "fail",
      domains.error
        ? "Verified company-domain evidence is unavailable."
        : hasCompanyDomain
          ? "A verified company domain is visible in Microsoft Entra ID."
          : "No verified custom company domain is visible.",
      { verifiedCustomDomainCount: verifiedDomains.filter((domain) => !domain.endsWith(".onmicrosoft.com")).length },
      hasCompanyDomain ? [] : ["identity.verify-company-domain"],
      domains.error,
    ),
  );
  if (!hasCompanyDomain) {
    actions.push(
      makeAction(
        "identity.verify-company-domain",
        "manual",
        "Have a Microsoft Entra administrator verify the startup company domain.",
        catalogById.get("identity.company-domain.verified").documentationUrl,
      ),
    );
  }

  checks.push(
    makeCheck(
      "identity.secondary-admin.present",
      "unknown",
      "Secondary-administrator presence requires explicit administrator confirmation.",
      {
        reason:
          "Generic directory role assignments do not reliably establish two distinct emergency-capable administrators.",
      },
      ["identity.review-secondary-admin"],
    ),
  );
  actions.push(
    makeAction(
      "identity.review-secondary-admin",
      "manual",
      "Have a Microsoft Entra administrator confirm a second emergency-capable administrator.",
      catalogById.get("identity.secondary-admin.present").documentationUrl,
    ),
  );

  const distinctTargetIds = [
    ...new Set([options.prodSubscriptionId, options.nonprodSubscriptionId]),
  ];
  const billingProperties = distinctTargetIds.map((subscriptionId) => ({
    subscriptionId,
    evidence: readEvidence([
      "rest",
      "--method",
      "get",
      "--url",
      `https://management.azure.com/subscriptions/${subscriptionId}/providers/Microsoft.Billing/billingProperty/default?api-version=2024-04-01`,
    ]),
  }));
  const benefitReads = distinctTargetIds.map((subscriptionId) => {
    const read = readEvidence([
      "rest",
      "--method",
      "get",
      "--url",
      `https://management.azure.com/subscriptions/${subscriptionId}/providers/Microsoft.BillingBenefits/credits?api-version=2026-06-01`,
    ]);
    // An unregistered Microsoft.BillingBenefits provider means no credits are visible, not that the read failed.
    return /SubscriptionNotRegistered/i.test(read.error?.message ?? "")
      ? { value: { value: [] } }
      : read;
  });
  const benefits = {
    value: {
      value: benefitReads.flatMap((read) =>
        Array.isArray(read.value?.value) ? read.value.value : [],
      ),
    },
    error: benefitReads.find((read) => read.error)?.error,
  };
  const topologyDecision = buildTopologyDecision({
    runId: options.runId,
    generatedAt: options.generatedAt,
    expiresAt: options.expiresAt,
    selectionMode: options.selectionMode,
    tenantId,
    environments: subscriptions.map((item) => ({
      name: item.environment,
      subscriptionId: item.id,
    })),
    visibleSubscriptions: Array.isArray(subscriptionInventory.value)
      ? subscriptionInventory.value
      : [],
    subscriptionReadErrors:
      Boolean(subscriptionInventory.error) ||
      subscriptions.some((item) => item.evidence.error) ||
      stateFailures.length > 0,
    targetTenantMismatch: !tenantMatch,
    billingProperties: billingProperties
      .map((item) => item.evidence.value)
      .filter(Boolean),
    billingReadFailed: billingProperties.some((item) => item.evidence.error),
    benefits: Array.isArray(benefits.value?.value) ? benefits.value.value : [],
    benefitsReadFailed: Boolean(benefits.error),
  });
  const topologySupported = [
    "one-subscription-startup",
    "separate-prod-nonprod-subscriptions",
  ].includes(topologyDecision.subscriptionTopology.state);
  const topologyAction = topologySupported
    ? "account.use-selected-subscription-topology"
    : topologyDecision.subscriptionTopology.state ===
        "unsupported-ambiguous-multi-subscription"
      ? "account.select-explicit-environment-subscriptions"
      : topologyDecision.subscriptionTopology.state ===
          "target-subscription-tenant-mismatch"
        ? "account.select-correct-tenant"
        : "account.review-subscription-access";
  checks.push(
    makeCheck(
      "account.subscription.topology-supported",
      topologySupported ? "pass" : "fail",
      topologySupported
        ? topologyDecision.subscriptionTopology.state ===
          "one-subscription-startup"
          ? "One enabled startup subscription is explicitly mapped to both environments."
          : "Separate enabled production and nonproduction subscriptions are explicitly mapped."
        : "The visible subscription inventory does not support the requested environment mapping.",
      {
        state: topologyDecision.subscriptionTopology.state,
        selectionMode: topologyDecision.subscriptionTopology.selectionMode,
        visibleEnabledSubscriptionCount:
          topologyDecision.subscriptionTopology.visibleEnabledSubscriptionCount,
        decisionDigest: topologyDecision.decisionDigest,
      },
      [topologyAction],
    ),
  );
  if (topologySupported) {
    actions.push(
      makeAction(
        topologyAction,
        "information",
        "Carry this exact tenant, subscription, and environment mapping into workload and IaC planning.",
        catalogById.get("account.subscription.topology-supported")
          .documentationUrl,
        { risk: "low" },
      ),
    );
  } else if (
    topologyDecision.subscriptionTopology.state ===
    "unsupported-ambiguous-multi-subscription"
  ) {
    actions.push(
      makeAction(
        topologyAction,
        "manual",
        "Rerun locally with an explicit production and nonproduction subscription mapping.",
        catalogById.get("account.subscription.topology-supported")
          .documentationUrl,
        { risk: "low" },
      ),
    );
  }

  const benefitState = topologyDecision.benefitAssociation.state;
  const benefitAction =
    benefitState === "billing-evidence-unavailable"
      ? "billing.request-billing-scope-confirmation"
      : "billing.request-startup-benefit-confirmation";
  const benefitStatus =
    benefitState === "confirmed-for-exact-target"
      ? "pass"
      : benefitState ===
          "benefits-on-different-subscription-or-billing-profile"
        ? "fail"
        : "unknown";
  checks.push(
    makeCheck(
      "billing.startup-credit.context-visible",
      benefitState === "billing-evidence-unavailable" ? "unknown" : "warning",
      benefitState === "billing-evidence-unavailable"
        ? "Billing evidence is unavailable for one or more exact target scopes."
        : "Billing evidence is visible, but it does not by itself prove startup-credit applicability.",
      {
        billingEvidenceAvailable:
          benefitState !== "billing-evidence-unavailable",
        billingEvidenceDigest:
          topologyDecision.evidence.billingEvidenceDigest,
      },
      [benefitAction],
      billingProperties.find((item) => item.evidence.error)?.evidence.error ??
        benefits.error,
    ),
    makeCheck(
      "billing.subscription.credit-association",
      benefitStatus,
      benefitState ===
      "benefits-on-different-subscription-or-billing-profile"
        ? "Available benefit evidence points to a different subscription or billing profile than the workload target."
        : benefitState === "confirmed-for-exact-target"
          ? "Authoritative evidence confirms the exact target mapping."
          : "The preflight cannot prove that startup credits or benefits apply to the exact target mapping.",
      {
        state: benefitState,
        authoritativeEvidence:
          topologyDecision.benefitAssociation.authoritativeEvidence,
        decisionDigest: topologyDecision.decisionDigest,
      },
      [benefitAction],
      benefits.error,
    ),
    makeCheck(
      "billing.target-benefit.topology-confirmed",
      benefitStatus,
      benefitStatus === "fail"
        ? "Deployment would target outside the observed benefits-backed scope."
        : benefitStatus === "pass"
          ? "The exact environment mapping is benefits-backed."
          : "External confirmation must bind benefits to the exact topology decision.",
      {
        state: benefitState,
        topologyDecisionId: topologyDecision.decisionId,
        topologyDecisionDigest: topologyDecision.decisionDigest,
      },
      [benefitAction],
    ),
  );
  actions.push(
    makeAction(
      benefitAction,
      "support",
      benefitState === "billing-evidence-unavailable"
        ? "Ask Azure Billing Support to confirm the billing account and profile for the exact target subscriptions."
        : "Ask Microsoft for Startups Program Support to confirm benefit association for the exact topology decision.",
      catalogById.get("billing.target-benefit.topology-confirmed")
        .documentationUrl,
      { risk: "high" },
    ),
  );

  for (const [id, summary] of [
    ["quota.workload.headroom", "Workload quota checks require a selected workload and region."],
    ["region.skus.eligible", "SKU eligibility checks require a selected workload and region."],
    ["region.foundry-model.available", "Foundry model availability is not applicable until Foundry is selected."],
    ["security.defender.selection-reviewed", "Defender plan selection is deferred to workload planning and must be digest-bound before IaC generation."],
    ["operations.monitoring.destination-valid", "Monitoring destination validation is deferred to the fail-closed Defender workspace placement planner; Azure defaults are unsupported."],
  ]) {
    checks.push(makeCheck(id, "skipped", summary, { reason: "Not available in account-only inspect mode." }));
  }

  return finish(options, tenantId, checks, actions, topologyDecision);
}

// B13: account-readiness gaps (credits, a second administrator, the company domain, roles, providers and similar
// hygiene) block deployment, not local planning. Only an unsafe target stops planning: an unconfirmed sign-in, a
// subscription that is not the one requested, a tenant mismatch, or an ambiguous subscription mapping.
const HARD_STOP_CHECK_IDS = [
  "account.authentication.active",
  "account.subscription.explicit-selection",
  "account.subscription.tenant-match",
  "account.subscription.topology-supported",
];

function planningGate(checks) {
  const unresolved = checks.filter((check) =>
    ["fail", "unknown", "error"].includes(check.status),
  );
  const item = ({ id, status, summary, remediationActionIds }) => ({
    id,
    status,
    summary,
    actionIds: remediationActionIds ?? [],
  });
  const hardStops = unresolved.filter((check) => HARD_STOP_CHECK_IDS.includes(check.id)).map(item);
  const mustFixBeforeDeploy = unresolved
    .filter((check) => !HARD_STOP_CHECK_IDS.includes(check.id) && check.severity === "blocking")
    .map(item);
  return {
    status: hardStops.length ? "stop" : "continue",
    summary: hardStops.length
      ? "Planning stops: the target subscriptions are wrong, unconfirmed or ambiguous. Fix the target and run the preflight again."
      : mustFixBeforeDeploy.length
        ? "Local planning can continue. Deployment stays blocked until every must-fix item is resolved and the preflight passes."
        : "Local planning can continue; the account checks found nothing that blocks deployment.",
    hardStops,
    mustFixBeforeDeploy,
  };
}

function finish(options, tenantId, checks, actions, topologyDecision) {
  const blockingUnresolved = checks.some(
    (check) =>
      check.severity === "blocking" &&
      ["fail", "unknown", "error"].includes(check.status),
  );
  const trustworthy = checks.some((check) => check.status !== "error");
  const overallStatus = !trustworthy
    ? "error"
    : blockingUnresolved
      ? "blocked"
      : checks.some((check) => check.status === "warning")
        ? "warning"
        : "pass";
  return {
    schemaVersion: "2.0.0",
    runId: options.runId,
    generatedAt: options.generatedAt,
    mode: options.mode,
    overallStatus,
    target: {
      tenantId,
      prodSubscriptionId: options.prodSubscriptionId,
      nonprodSubscriptionId: options.nonprodSubscriptionId,
      primaryRegion: null,
      secondaryRegion: null,
    },
    topologyDecision,
    planningGate: planningGate(checks),
    checks,
    actions,
    deploymentPlan: null,
    approval: {
      required: false,
      status: "notApplicable",
      planId: null,
      planDigest: null,
      approvedAt: null,
      expiresAt: null,
    },
    summary: {
      checks: countBy(checks, "status", [
        "pass",
        "warning",
        "fail",
        "unknown",
        "skipped",
        "error",
      ]),
      actions: countBy(actions, "type", [
        "azureWrite",
        "manual",
        "support",
        "information",
      ]),
    },
  };
}

function printText(result) {
  console.log(`SSLZ startup preflight: ${result.overallStatus.toUpperCase()}`);
  for (const check of result.checks) {
    console.log(`[${check.status.toUpperCase()}] ${check.id}: ${check.summary}`);
  }
  const needsAttention = result.checks.filter((check) => ["fail", "unknown", "error"].includes(check.status));
  const deferred = result.checks.filter((check) => check.status === "skipped");
  console.log(
    `\nSummary: ${needsAttention.length} need attention (these set the overall status), ` +
      `${deferred.length} deferred to later planning (not counted as blockers here).`,
  );
  const gate = result.planningGate;
  console.log(`\nPlanning: ${gate.status === "stop" ? "STOP" : "CONTINUE"}. ${gate.summary}`);
  for (const stop of gate.hardStops) {
    console.log(`- Hard stop: ${stop.id}`);
  }
  for (const blocker of gate.mustFixBeforeDeploy) {
    console.log(`- Must fix before deploy: ${blocker.id}`);
  }
  if (result.actions.length) {
    console.log("\nActions:");
    for (const action of result.actions) {
      console.log(`- ${action.id}: ${action.summary}`);
    }
  }
}

function displayName(value) {
  return sanitize(value).replace(/[^\p{L}\p{N} ._()-]/gu, "").slice(0, 64) || "(unnamed)";
}

// B8: with no target, explain the choice in founder language instead of failing on an argument. The only reads are
// the account and the subscription list; no subscription is selected or inspected.
function targetRequiredMessage(environment = process.env) {
  if ((environment.SSLZ_DISCOVERY_ONLY ?? "").trim()) {
    return [
      "The preflight did not run: this session is in planning-only mode (SSLZ_DISCOVERY_ONLY is set), so no Azure account is read.",
      "You can keep planning. To check an Azure account, create or choose your subscriptions (docs/ci-cd-setup.md) and restart through scripts/start-sslz-agent.sh.",
    ];
  }
  const restart =
    "Restart through the launcher, which lists them by name and asks you to choose: bash scripts/start-sslz-agent.sh --client claude (or copilot or codex, whichever assistant you use)";
  const account = readEvidence(["account", "show", "--output", "json"]);
  if (account.error || !account.value?.tenantId) {
    return [
      "The preflight did not run: no subscriptions are chosen, and the Azure CLI sign-in could not be confirmed.",
      "Sign in with: az login --tenant <tenant-id>. Then choose your production and non-production subscriptions.",
      restart,
    ];
  }
  const inventory = readEvidence(["account", "list", "--all", "--output", "json"]);
  const enabled = (Array.isArray(inventory.value) ? inventory.value : []).filter(
    (subscription) =>
      subscription.state === "Enabled" && subscription.tenantId === account.value.tenantId,
  );
  const names = enabled.map((subscription) => displayName(subscription.name)).sort();
  const shown = names.length > 10 ? `${names.slice(0, 10).join(", ")} and ${names.length - 10} more` : names.join(", ");
  if (inventory.error) {
    return [
      "The preflight did not run: no subscriptions are chosen, and the subscription list could not be read.",
      "Choose your production and non-production subscriptions.",
      restart,
    ];
  }
  if (enabled.length === 0) {
    return [
      "The preflight did not run: your Azure sign-in sees no enabled subscription in this tenant.",
      "Create a production and a non-production subscription first (docs/ci-cd-setup.md). The SSLZ does not create them. You can keep planning meanwhile.",
    ];
  }
  if (enabled.length === 1) {
    return [
      `The preflight did not run: no subscription is chosen. Your Azure sign-in sees one enabled subscription in this tenant: ${shown}.`,
      "To use it for both production and non-production, restart through the launcher and accept one-subscription mode, or set SSLZ_STARTUP_SUBSCRIPTION_ID in the shell that starts your agent.",
      "For separate environments, create a second subscription first (docs/ci-cd-setup.md).",
    ];
  }
  return [
    "Choose your production and non-production subscriptions.",
    `The preflight did not run: your Azure sign-in sees ${enabled.length} enabled subscriptions in this tenant (${shown}), and none is chosen. The SSLZ never picks one for you, and it does not use the Azure CLI default.`,
    restart,
    "Or set SSLZ_PROD_SUBSCRIPTION_ID and SSLZ_NONPROD_SUBSCRIPTION_ID in the shell that starts your agent. Nothing in Azure was changed.",
  ];
}

// B10: the agent needs the outcome, not the identifiers. The summary keeps check and action ids, statuses and
// founder-facing text, and drops the target, topology evidence, check evidence and command previews. Any
// identifier-shaped value left in text is replaced as a last guard.
function redactedSummary(result, savedTo = null) {
  const scrub = (value) => String(value).replace(guidPattern, "<id>").replace(emailPattern, "[REDACTED-EMAIL]");
  const gate = result.planningGate ?? planningGate(result.checks);
  const gateItem = ({ id, status, summary }) => ({ id, status, summary: scrub(summary) });
  return {
    redacted: true,
    note: "Identifiers, evidence and command previews are omitted. The full result stays in the saved file.",
    savedTo,
    runId: result.runId,
    generatedAt: result.generatedAt,
    overallStatus: result.overallStatus,
    selectionMode: result.topologyDecision?.subscriptionTopology?.selectionMode ?? null,
    subscriptionTopology: result.topologyDecision?.subscriptionTopology?.state ?? null,
    benefitAssociation: result.topologyDecision?.benefitAssociation?.state ?? null,
    planningGate: {
      status: gate.status,
      summary: scrub(gate.summary),
      hardStops: gate.hardStops.map(gateItem),
      mustFixBeforeDeploy: gate.mustFixBeforeDeploy.map(gateItem),
    },
    checks: result.checks.map(({ id, status, summary }) => ({ id, status, summary: scrub(summary) })),
    actions: result.actions.map(({ id, type, summary }) => ({ id, type, summary: scrub(summary) })),
    counts: result.summary,
  };
}

const guidPattern = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;
const generatedRoot = resolve(root, ".sslz/generated");

function generatedOutputPath(path) {
  const absolute = resolve(root, path);
  const fromGenerated = relative(generatedRoot, absolute);
  if (!fromGenerated || fromGenerated.startsWith("..") || isAbsolute(fromGenerated) || !absolute.endsWith(".json")) {
    usage("--save must name a .json file inside .sslz/generated/.");
  }
  let current = root;
  for (const part of relative(root, absolute).split(sep)) {
    current = resolve(current, part);
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) {
      usage("--save must not pass through a symbolic link.");
    }
  }
  return absolute;
}

function saveResult(absolute, result) {
  mkdirSync(dirname(absolute), { recursive: true, mode: 0o700 });
  const temporary = `${absolute}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(temporary, absolute);
  return relative(root, absolute).split(sep).join("/");
}

// B4-2: the IDs of the result's own target, for redacting what is saved and printed.
function resultBinding(result) {
  return {
    tenantId: result.target?.tenantId?.toLowerCase() ?? null,
    prodSubscriptionId: result.target?.prodSubscriptionId?.toLowerCase() ?? null,
    nonprodSubscriptionId: result.target?.nonprodSubscriptionId?.toLowerCase() ?? null,
  };
}

function main() {
  guardAgentOutput();
  const options = parseArguments(process.argv.slice(2));
  if (options.mode === "summarize") {
    let saved;
    try {
      saved = rehydrate(JSON.parse(readFileSync(resolve(process.cwd(), options.inputPath), "utf8")));
      validateDocument(preflightResultSchema, withPlaceholderIds(saved));
    } catch (error) {
      console.error(`Cannot summarize: the file is missing or is not a preflight result (${sanitize(error.message).replace(guidPattern, "<id>")}).`);
      process.exitCode = 2;
      return;
    }
    console.log(JSON.stringify(redactedSummary(saved), null, 2));
    return;
  }
  if (options.targetMissing) {
    for (const line of targetRequiredMessage()) console.error(line);
    process.exitCode = 2;
    return;
  }
  const result = evaluate(options);
  // B4-2: the tenant goes to the session's private target file; the saved result and the output show role tokens.
  const binding = resultBinding(result);
  const session = sessionBinding();
  if (
    binding.tenantId &&
    session.prodSubscriptionId === binding.prodSubscriptionId &&
    session.nonprodSubscriptionId === binding.nonprodSubscriptionId
  ) {
    recordTenant(binding.tenantId);
  }
  guardAgentOutput(binding);
  const savedTo = options.saveAbsolutePath ? saveResult(options.saveAbsolutePath, redact(result, binding)) : null;
  if (options.output === "json") {
    console.log(JSON.stringify(result, null, 2));
  } else if (options.output === "summary") {
    console.log(JSON.stringify(redactedSummary(result, savedTo), null, 2));
  } else {
    printText(result);
    if (savedTo) console.log(`\nFull result saved to ${savedTo} (git-ignored).`);
  }
  process.exitCode = ["blocked", "error"].includes(result.overallStatus) ? 1 : 0;
}

export { HARD_STOP_CHECK_IDS, TARGET_VARIABLES, planningGate, redactedSummary, targetFromEnvironment };

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
