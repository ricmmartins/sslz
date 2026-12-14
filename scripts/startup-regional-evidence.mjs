#!/usr/bin/env node

// B4: read-only regional evidence collector.
//
// Reads both target subscriptions from SSLZ_* (the same model as startup-preflight.mjs) into separate sections,
// takes the candidate regions
// from a regional planning input (or the documented defaults), and collects point-in-time evidence with read-only
// Azure CLI calls only. Every Azure CLI argument list is built by buildAzArgs from the READ_COMMANDS allowlist, so no
// write, delete, register, deploy or REST command can be built. The output is evidence that
// startup-regional-plan.mjs and startup-postgresql-plan.mjs accept through --evidence, stamped with the time it was
// collected, plus a redacted summary with no identifiers.
//
// Point-in-time evidence: quota and SKU listings do not guarantee capacity at deploy time.

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { targetFromEnvironment, TARGET_VARIABLES } from "./startup-preflight.mjs";
import { validateDocument } from "./validate-agent-contracts.mjs";
import { guardAgentOutput, redact, rehydrate } from "./target-binding.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const COLLECTOR_VERSION = "1.0.0";
const evidenceSchema = JSON.parse(
  readFileSync(resolve(root, "agent/schemas/regional-evidence.schema.json"), "utf8"),
);

const POINT_IN_TIME_NOTICE =
  "Point-in-time evidence: quota and SKU listings do not guarantee capacity at deploy time.";

// Documented defaults, used only when no regional planning input is given or it leaves a value unset.
const DEFAULTS = {
  regions: ["eastus2", "centralus"],
  computeSku: "Standard_D4ds_v5",
};

// The only Azure CLI commands the collector can run. All are list/show/get reads. Each entry names the parameters
// it may take; every value must match SAFE_VALUE, and --subscription and --output json are always appended.
const READ_COMMANDS = Object.freeze({
  "policy assignment list": { parameters: [], flags: [] },
  "provider show": { parameters: ["--namespace"], flags: [] },
  "vm list-skus": { parameters: ["--location", "--resource-type"], flags: ["--all"] },
  "vm list-usage": { parameters: ["--location"], flags: [] },
  "aks get-versions": { parameters: ["--location"], flags: [] },
  "cognitiveservices model list": { parameters: ["--location"], flags: [] },
  "cognitiveservices usage list": { parameters: ["--location"], flags: [] },
  "postgres flexible-server list-skus": { parameters: ["--location"], flags: [] },
});

// Verbs that change Azure state. buildAzArgs refuses any argument list that contains one, as a second guard
// behind the allowlist.
const WRITE_VERBS = new Set([
  "add",
  "apply",
  "assign",
  "create",
  "delete",
  "deploy",
  "invoke",
  "patch",
  "purge",
  "put",
  "register",
  "remove",
  "rest",
  "restart",
  "set",
  "start",
  "stop",
  "unregister",
  "update",
  "upgrade",
  "what-if",
]);

const SAFE_VALUE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const SUBSCRIPTION_VALUE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const PROVIDERS = [
  { namespace: "Microsoft.App", resourceType: "managedEnvironments" },
  { namespace: "Microsoft.CognitiveServices", resourceType: "accounts" },
  { namespace: "Microsoft.Compute", resourceType: "virtualMachines" },
  { namespace: "Microsoft.ContainerService", resourceType: "managedClusters" },
  { namespace: "Microsoft.DBforPostgreSQL", resourceType: "flexibleServers" },
];

const guidPattern = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;
const emailPattern = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const generatedRoot = resolve(root, ".sslz/generated");

function buildAzArgs(command, parameters = {}, flags = [], subscriptionId) {
  const definition = READ_COMMANDS[command];
  if (!definition) {
    throw new Error(`Refused: "${command}" is not an allowlisted read-only command.`);
  }
  if (!SUBSCRIPTION_VALUE.test(subscriptionId ?? "")) {
    throw new Error("Refused: the target subscription is not a subscription id.");
  }
  const argv = command.split(" ");
  for (const [name, value] of Object.entries(parameters)) {
    if (!definition.parameters.includes(name)) {
      throw new Error(`Refused: ${name} is not allowed for ${command}.`);
    }
    if (!SAFE_VALUE.test(String(value))) {
      throw new Error(`Refused: the value for ${name} is not a plain name.`);
    }
    argv.push(name, String(value));
  }
  for (const flag of flags) {
    if (!definition.flags.includes(flag)) {
      throw new Error(`Refused: ${flag} is not allowed for ${command}.`);
    }
    argv.push(flag);
  }
  argv.push("--subscription", subscriptionId, "--output", "json");
  if (argv.some((part) => WRITE_VERBS.has(part.toLowerCase()))) {
    throw new Error(`Refused: "${command}" contains a write verb.`);
  }
  return argv;
}

function sanitize(value) {
  return String(value ?? "")
    .replace(guidPattern, "<id>")
    .replace(emailPattern, "[REDACTED-EMAIL]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

function errorCode(error) {
  const message = sanitize(error.stderr || error.message);
  if (/too many requests|throttl|429/i.test(message)) return "azure.request.throttled";
  if (/forbidden|authorizationfailed|permission|does not have authorization/i.test(message)) {
    return "azure.read.permission-denied";
  }
  if (/az login|not logged in|please run 'az login'|expired/i.test(message)) return "azure.signed-out";
  if (/not registered|MissingSubscriptionRegistration/i.test(message)) return "azure.provider.not-registered";
  return "azure.read.failed";
}

function runAz(argv) {
  const executable = process.env.AZURE_CLI_PATH || "az";
  const prefix = process.env.AZURE_CLI_PREFIX_ARGS ? JSON.parse(process.env.AZURE_CLI_PREFIX_ARGS) : [];
  const output = execFileSync(executable, [...prefix, ...argv], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024,
  });
  return output.trim() ? JSON.parse(output) : null;
}

function createReader(subscriptionId) {
  const readErrors = [];
  const commandsRun = new Set();
  let reads = 0;
  function read(item, region, command, parameters = {}, flags = []) {
    const argv = buildAzArgs(command, parameters, flags, subscriptionId);
    commandsRun.add(command);
    reads += 1;
    try {
      return runAz(argv);
    } catch (error) {
      readErrors.push({
        region,
        item,
        code: errorCode(error),
        message: sanitize(error.stderr || error.message) || "The Azure CLI read failed.",
      });
      return undefined;
    }
  }
  return { read, readErrors, commandsRun, reads: () => reads };
}

const normalizeRegion = (value) => String(value ?? "").toLowerCase().replace(/\s+/g, "");
const unique = (values) => [...new Set(values)];
const toNumber = (value) => (value === undefined || value === null || value === "" ? null : Number(value));

// Residency geography from checked-in reference data (Microsoft Learn's region list). Live check, 2026-12-13:
// az account list-locations rejects --subscription, and without it reads the CLI default subscription, which is
// never a collection target. Provider resource-type locations are display names ("East US 2"); lower-casing them
// without spaces gives the region name.
const REGION_GEOGRAPHIES = JSON.parse(
  readFileSync(resolve(root, "agent/reference/azure-region-geographies.json"), "utf8"),
);

function residencyBoundaries(region) {
  const geography = REGION_GEOGRAPHIES.regions[region];
  if (!geography) return undefined;
  return unique([geography, geography.replace(/\s+/g, "")]);
}

function providerEvidence(providers) {
  return PROVIDERS.map(({ namespace, resourceType }) => {
    const provider = providers[namespace];
    if (!provider) {
      return { namespace, service: `${namespace}/${resourceType}`, registrationState: null, regions: null };
    }
    const type = (provider.resourceTypes ?? []).find(
      (item) => String(item.resourceType).toLowerCase() === resourceType.toLowerCase(),
    );
    const regions = (type?.locations ?? []).map(normalizeRegion);
    return {
      namespace,
      service: `${namespace}/${resourceType}`,
      registrationState: provider.registrationState ?? null,
      regions,
    };
  });
}

// VM size availability, restrictions and zones from vm list-skus --all.
function vmSkuState(skus, name, region) {
  const sku = (skus ?? []).find((item) => item.name?.toLowerCase() === name.toLowerCase());
  if (!sku) {
    return { name, listed: false, restricted: true, reasons: ["not offered in this region"], zones: [], family: null, vcpus: null };
  }
  const zonesOffered =
    (sku.locationInfo ?? []).find((info) => normalizeRegion(info.location) === region)?.zones ?? [];
  const restrictions = sku.restrictions ?? [];
  const locationRestriction = restrictions.find((item) => item.type === "Location");
  const restrictedZones = new Set(
    restrictions
      .filter((item) => item.type === "Zone")
      .flatMap((item) => item.restrictionInfo?.zones ?? []),
  );
  const zones = zonesOffered.filter((zone) => !restrictedZones.has(zone)).sort();
  return {
    name: sku.name,
    listed: true,
    restricted: Boolean(locationRestriction),
    reasons: restrictions.map((item) =>
      item.type === "Zone"
        ? `zones ${[...(item.restrictionInfo?.zones ?? [])].sort().join(", ")} restricted (${item.reasonCode ?? "restricted"})`
        : `restricted in this region (${item.reasonCode ?? "restricted"})`,
    ),
    zones,
    family: sku.family ?? null,
    vcpus: Number((sku.capabilities ?? []).find((item) => item.name === "vCPUs")?.value) || null,
  };
}

function regionHasZones(skus, region) {
  return (skus ?? []).some(
    (sku) =>
      !(sku.restrictions ?? []).some((item) => item.type === "Location") &&
      ((sku.locationInfo ?? []).find((info) => normalizeRegion(info.location) === region)?.zones ?? []).length >= 2,
  );
}

// vCPU quota and usage for the VM families of the selected sizes, bounded by the regional vCPU total.
function vcpuQuota(usage, families) {
  const row = (value) =>
    (usage ?? []).find((item) => String(item.name?.value ?? "").toLowerCase() === value.toLowerCase());
  const headroom = (item) =>
    item ? Math.max(0, (toNumber(item.limit) ?? 0) - (toNumber(item.currentValue) ?? 0)) : null;
  const regional = row("cores");
  const rows = families.map((family) => {
    const item = row(family);
    return {
      family,
      limit: item ? toNumber(item.limit) : null,
      currentValue: item ? toNumber(item.currentValue) : null,
      available: headroom(item),
    };
  });
  const regionalAvailable = headroom(regional);
  const tiers = [
    ...rows.map((item) => ({ name: `${item.family} vCPUs`, available: item.available })),
    { name: "Total Regional vCPUs", available: regionalAvailable },
  ];
  const available = tiers.some((tier) => tier.available === null) ? null : Math.min(...tiers.map((tier) => tier.available));
  // Which quota tier sets the headroom: a VM family or the regional total (the regional total on a tie).
  const limitedBy =
    available === null ? null : tiers.filter((tier) => tier.available === available).at(-1).name;
  return {
    available,
    limitedBy,
    families: rows,
    regional: regional
      ? { limit: toNumber(regional.limit), currentValue: toNumber(regional.currentValue), available: regionalAvailable }
      : null,
  };
}

function aksVersions(result) {
  if (!result) return undefined;
  const values = result.values
    ? result.values.filter((item) => !item.isPreview).map((item) => item.version)
    : (result.orchestrators ?? [])
        .filter((item) => !item.isPreview)
        .map((item) => String(item.orchestratorVersion).split(".").slice(0, 2).join("."));
  return unique(values).sort((left, right) =>
    left.localeCompare(right, undefined, { numeric: true }),
  );
}

// Foundry model and SKU availability from model list, and quota usage from usage list, one result per model.
// Live check, 2026-12-13: each model SKU names its quota row in usageName, and that name does not always repeat the
// model name (gpt-4.1 is counted as OpenAI.GlobalStandard.gpt4.1). Match on usageName; fall back to the
// <kind>.<deploymentType>.<model> pattern only when a SKU has none. Usage values are floats.
// C1 (Phase B2): a model can list two SKUs with the same deployment type, one for deployments and one for
// fine-tuning (gpt-4o-mini: OpenAI.DataZoneStandard.gpt-4o-mini, limit 1000, and ...gpt-4o-mini-finetune, limit 8).
// Only the deployment SKU counts: fine-tuning SKUs, whose usage name ends in -finetune, are ignored.
const FINE_TUNE_USAGE = /-finetune$/i;

// C9 (Phase B2): usage rows report unit "Count"; the row's own label says what is counted. Standard, GlobalStandard and
// DataZoneStandard rows read "Tokens Per Minute (thousands) - ...": quota is in units of 1,000 tokens per minute and
// requests per minute follow from it at a model-specific ratio
// (https://learn.microsoft.com/azure/ai-foundry/openai/how-to/quota). Provisioned quota is in provisioned throughput
// units (https://learn.microsoft.com/azure/ai-foundry/openai/concepts/provisioned-throughput), whose tokens per minute
// depend on the model. Any other label is passed through as observed, never interpreted.
function modelQuotaUnit(usageRow, deploymentType) {
  const label = String(usageRow?.name?.localizedValue ?? "");
  if (/^Tokens Per Minute \(thousands\)/i.test(label)) {
    return { unit: "thousand tokens per minute", tokensPerUnit: 1000, label };
  }
  if (/provisioned/i.test(deploymentType)) {
    return { unit: "provisioned throughput units (PTU); tokens per minute per PTU depend on the model", tokensPerUnit: null, label };
  }
  return { unit: usageRow ? `${usageRow.unit ?? "unknown"} (${label || "no label"})` : null, tokensPerUnit: null, label };
}

function isFineTuneSku(sku) {
  return FINE_TUNE_USAGE.test(String(sku.usageName ?? ""));
}

// C2 (Phase B2): the model version decides lifecycle and retirement. A selection names a version, or the
// collector takes the version Azure marks as default (isDefaultVersion), else every listed version. The retirement
// date is the earliest deprecationDate of the deployment SKUs, else the model's inference deprecation date.
function versionEntries(entries, version) {
  if (version) return entries.filter((item) => String(item.model?.version) === String(version));
  const defaults = entries.filter((item) => item.model?.isDefaultVersion === true);
  return defaults.length ? defaults : entries;
}

function isoDate(value) {
  const time = Date.parse(value ?? "");
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function retirementDate(entries, skus) {
  const dates = [
    ...skus.map((sku) => isoDate(sku.deprecationDate)),
    ...(skus.some((sku) => isoDate(sku.deprecationDate))
      ? []
      : entries.map((item) => isoDate(item.model?.deprecation?.inference))),
  ].filter(Boolean);
  return dates.length ? dates.sort()[0] : null;
}

function foundryEvidence(models, usage, selections) {
  if (models === undefined) return { deployments: undefined, quota: [] };
  const quota = [];
  const deployments = selections.map(({ model, deploymentType, version }) => {
    const entries = versionEntries(
      (models ?? []).filter((item) => item.model?.name === model),
      version,
    );
    const skus = entries.flatMap((item) =>
      (item.model?.skus ?? [])
        .filter((sku) => sku.name === deploymentType && !isFineTuneSku(sku))
        .map((sku) => ({ ...sku, kind: item.kind })),
    );
    const listed = skus.length > 0;
    const usageNames = unique(
      skus.map((sku) => sku.usageName ?? `${sku.kind}.${deploymentType}.${model}`),
    );
    const usageRow =
      usage === undefined
        ? undefined
        : (usage ?? []).find((item) => usageNames.includes(String(item.name?.value ?? "")));
    const available =
      usageRow === undefined || usageRow === null
        ? null
        : Math.max(0, (toNumber(usageRow.limit) ?? 0) - (toNumber(usageRow.currentValue) ?? 0));
    const lifecycle = unique(entries.map((item) => item.model?.lifecycleStatus).filter(Boolean));
    const versions = unique(entries.map((item) => item.model?.version).filter(Boolean).map(String));
    const retires = retirementDate(entries, skus);
    const meaning = modelQuotaUnit(usageRow, deploymentType);
    quota.push({
      model,
      deploymentType,
      version: versions.length ? versions.join(", ") : null,
      retirementDate: retires,
      listed,
      usageName: usageRow ? String(usageRow.name.value) : usageNames[0] ?? null,
      limit: usageRow ? toNumber(usageRow.limit) : null,
      currentValue: usageRow ? toNumber(usageRow.currentValue) : null,
      available,
      unit: usageRow?.unit ?? null,
      quotaUnit: meaning.unit,
      tokensPerMinuteAvailable: available !== null && meaning.tokensPerUnit ? available * meaning.tokensPerUnit : null,
      lifecycleStatus: lifecycle.length ? lifecycle.join(", ") : null,
    });
    return {
      model,
      deploymentType,
      available: !listed ? false : available === null ? null : available > 0,
      ...(versions.length ? { version: versions.join(", ") } : {}),
      ...(lifecycle.length ? { lifecycleStatus: lifecycle.join(", ") } : {}),
      ...(retires ? { retirementDate: retires } : {}),
    };
  });
  return { deployments, quota };
}

// PostgreSQL Flexible Server capabilities from list-skus. Live check, 2026-12-13: editions are under
// supportedServerEditions (the older shape used supportedFlexibleServerEditions with supportedServerVersions[]
// .supportedVcores; both are read), major versions under the top-level supportedServerVersions, and feature flags
// are "Enabled"/"Disabled" strings. A region-level zoneRedundantHaSupported of "Disabled" wins over a SKU that
// lists ZoneRedundant: the subscription cannot create zone-redundant HA there.
const enabled = (value) => value === true || String(value).toLowerCase() === "enabled";
const disabled = (value) => value === false || String(value).toLowerCase() === "disabled";

function postgresqlCapabilities(capabilities, selectedSku) {
  if (capabilities === undefined) return undefined;
  const editions = [];
  const majors = new Set();
  const zones = new Set();
  let regionHa = null;
  let anySkuHa = false;
  let selected = null;
  const usable = (item) => !disabled(item?.status) && !enabled(item?.restricted);
  const live = (capabilities ?? []).filter(usable);
  for (const capability of live) {
    if (capability.zone && capability.zone !== "none") zones.add(String(capability.zone));
    if (capability.zoneRedundantHaSupported !== undefined && capability.zoneRedundantHaSupported !== null) {
      regionHa = (regionHa ?? true) && enabled(capability.zoneRedundantHaSupported);
    }
    if ((capability.supportedHAMode ?? capability.supportedHaMode ?? []).includes("ZoneRedundant")) anySkuHa = true;
    for (const version of capability.supportedServerVersions ?? []) {
      if (usable(version)) majors.add(Number(version.name));
    }
    for (const edition of [
      ...(capability.supportedServerEditions ?? []),
      ...(capability.supportedFlexibleServerEditions ?? []),
    ].filter(usable)) {
      for (const version of edition.supportedServerVersions ?? []) {
        majors.add(Number(version.name));
        for (const vcore of version.supportedVcores ?? []) editions.push({ tier: edition.name, sku: vcore.name });
      }
      for (const sku of (edition.supportedServerSkus ?? []).filter(usable)) {
        editions.push({ tier: edition.name, sku: sku.name });
        const skuHa = (sku.supportedHaMode ?? []).includes("ZoneRedundant");
        if (skuHa) anySkuHa = true;
        for (const zone of sku.supportedZones ?? []) zones.add(String(zone));
        if (selectedSku && sku.name === selectedSku) {
          selected = { zones: (sku.supportedZones ?? []).map(String), zoneRedundantHa: skuHa };
        }
      }
    }
  }
  const seen = new Set();
  const supportedEditions = editions.filter(({ tier, sku }) => {
    const key = `${tier}:${sku}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const zoneList = (selected ? selected.zones : [...zones]).filter((zone) => /^[1-3]$/.test(zone)).sort();
  const skuHa = selected ? selected.zoneRedundantHa : anySkuHa;
  const haAvailable = regionHa === false ? false : skuHa;
  return {
    serviceAvailability: live.length > 0 ? "available" : "unavailable",
    supportedEditions,
    supportedMajorVersions: [...majors].filter((value) => Number.isInteger(value) && value >= 11).sort((a, b) => a - b),
    zoneSupport: { available: haAvailable && zoneList.length >= 2, zones: haAvailable ? zoneList : [] },
    zoneRedundantHaSupported: haAvailable,
    regionZoneRedundantHa: regionHa,
    skuZoneRedundantHa: skuHa,
  };
}

function readJsonFile(path, label) {
  try {
    return rehydrate(JSON.parse(readFileSync(resolve(process.cwd(), path), "utf8")));
  } catch (error) {
    throw new UsageError(`Cannot read ${label}: ${sanitize(error.message)}`);
  }
}

class UsageError extends Error {}

function requirementsFrom(regionalInput, postgresqlInput) {
  const requirements = regionalInput?.regionalRequirements ?? {};
  const foundry = requirements.foundry
    ? Array.isArray(requirements.foundry)
      ? requirements.foundry
      : [requirements.foundry]
    : [];
  const regions = unique([
    ...(requirements.primaryCandidates ?? []),
    ...(requirements.secondaryCandidates ?? []),
    ...(postgresqlInput?.allowedLocations ?? []),
  ]);
  const sizing = regionalInput?.workloadPlan?.computeSizing ?? null;
  return {
    regions: regions.length ? regions : DEFAULTS.regions,
    regionsSource: regions.length ? "input" : "defaults",
    computeSku: requirements.computeSku ?? DEFAULTS.computeSku,
    gpuSku: requirements.gpuSku ?? null,
    requiredVcpusOverride: requirements.requiredVcpus ?? null,
    nodeCount: sizing?.nodeCount ?? null,
    nodeCountSource: sizing?.source ?? null,
    nodeCountAssumption: sizing?.assumption ?? null,
    foundry,
    postgresqlSku: postgresqlInput?.requirements?.sku ?? null,
  };
}

// D2: required vCPUs = node count (from the workload plan) x the VM size's vCPUs (from the SKU listing).
// regionalRequirements.requiredVcpus overrides it. Unknown stays null, which the planner lists as a review item.
function requiredVcpus(requirements, computeState) {
  if (requirements.requiredVcpusOverride !== null) {
    return { value: requirements.requiredVcpusOverride, source: "override" };
  }
  if (requirements.nodeCount !== null && computeState?.vcpus) {
    return {
      value: requirements.nodeCount * computeState.vcpus,
      source: `${requirements.nodeCount} nodes (${requirements.nodeCountSource}) x ${computeState.vcpus} vCPUs`,
      ...(requirements.nodeCountAssumption ? { assumption: requirements.nodeCountAssumption } : {}),
    };
  }
  return { value: null, source: requirements.nodeCount === null ? "no node count" : "VM size vCPUs not observed" };
}

// Allowed-location policy from the subscription's assignments (built-in "Allowed locations" and "Allowed locations
// for resource groups", or any assignment parameter that lists allowed locations). DoNotEnforce assignments do not
// restrict. Only assignment-level parameters are visible: initiative defaults are not expanded.
const ALLOWED_LOCATION_DEFINITIONS = [
  "e56962a6-4747-49cd-b67b-bf8b01975c4c",
  "e765b5de-1225-4ba3-bd56-1ac6695af988",
];

function allowedLocationPolicy(assignments) {
  if (assignments === undefined) return undefined;
  const restricting = [];
  for (const assignment of assignments ?? []) {
    const enforced = (assignment.enforcementMode ?? "Default") !== "DoNotEnforce";
    const definition = String(assignment.policyDefinitionId ?? "").toLowerCase();
    const parameters = assignment.parameters ?? {};
    const lists = Object.entries(parameters)
      .filter(([name, parameter]) => /allowedlocations/i.test(name) && Array.isArray(parameter?.value))
      .map(([, parameter]) => parameter.value.map(normalizeRegion));
    const builtIn = ALLOWED_LOCATION_DEFINITIONS.some((id) => definition.endsWith(id));
    if (lists.length && enforced) {
      restricting.push({
        kind: builtIn ? "built-in allowed locations" : "assignment parameter",
        allowed: lists.reduce((left, right) => left.filter((item) => right.includes(item))),
      });
    }
  }
  const allowedLocations = restricting.length
    ? restricting.map(({ allowed }) => allowed).reduce((left, right) => left.filter((item) => right.includes(item)))
    : null;
  return {
    assignmentsRead: (assignments ?? []).length,
    restrictingAssignments: restricting.length,
    allowedLocations: allowedLocations ? [...new Set(allowedLocations)].sort() : null,
    note: "Assignment-level parameters only; initiative defaults and management-group exemptions are not expanded.",
  };
}

// SSLZ defaults (infra/bicep/main.bicep vnetAddressPrefix): production 10.0.0.0/16, non-production 10.1.0.0/16.
// The SSLZ has no default secondary-region range, so cool or warm plans must supply a distinct one.
const DEFAULT_VNET_CIDR = { prod: "10.0.0.0/16", nonprod: "10.1.0.0/16", startup: "10.0.0.0/16" };

function collectEnvironment(name, subscriptionId, requirements, collectedAt, expiresAt) {
  const reader = createReader(subscriptionId);
  const policy = allowedLocationPolicy(reader.read("policy", null, "policy assignment list"));
  const providers = {};
  for (const { namespace } of PROVIDERS) {
    const result = reader.read(`provider:${namespace}`, null, "provider show", { "--namespace": namespace });
    if (result) providers[namespace] = result;
  }
  const providerStates = providerEvidence(providers);
  const serviceProvidersRead = providerStates.every((item) => item.regions !== null);

  const regional = [];
  const postgresql = [];
  const details = {};
  requirements.regions.forEach((region, index) => {
    const skus = reader.read("vm-skus", region, "vm list-skus", { "--location": region, "--resource-type": "virtualMachines" }, ["--all"]);
    const usage = reader.read("vcpu-quota", region, "vm list-usage", { "--location": region });
    const versions = reader.read("aks-versions", region, "aks get-versions", { "--location": region });
    const models = requirements.foundry.length
      ? reader.read("foundry-models", region, "cognitiveservices model list", { "--location": region })
      : undefined;
    const modelUsage = requirements.foundry.length
      ? reader.read("foundry-quota", region, "cognitiveservices usage list", { "--location": region })
      : undefined;
    const pgSkus = reader.read("postgresql-skus", region, "postgres flexible-server list-skus", { "--location": region });

    const evidence = { region, observedAt: collectedAt };
    if (policy) {
      evidence.allowedByPolicy = policy.allowedLocations ? policy.allowedLocations.includes(region) : true;
    }
    if (serviceProvidersRead) {
      evidence.availableServices = providerStates
        .filter((item) => item.registrationState !== null && item.regions.includes(region))
        .map((item) => item.service)
        .sort();
    }
    const selectedSizes = [requirements.computeSku, requirements.gpuSku].filter(Boolean);
    const sizeStates = skus === undefined ? [] : selectedSizes.map((sku) => vmSkuState(skus, sku, region));
    if (skus !== undefined) {
      const compute = sizeStates[0];
      evidence.availabilityZonesSupported =
        compute && compute.listed && !compute.restricted ? compute.zones.length >= 2 : regionHasZones(skus, region);
      evidence.eligibleComputeSkus = sizeStates
        .filter((item) => item.name === requirements.computeSku && item.listed && !item.restricted)
        .map((item) => item.name);
      evidence.eligibleGpuSkus = sizeStates
        .filter((item) => item.name === requirements.gpuSku && item.listed && !item.restricted)
        .map((item) => item.name);
    }
    const families = unique(sizeStates.map((item) => item.family).filter(Boolean));
    const quota = usage === undefined || skus === undefined ? null : vcpuQuota(usage, families);
    const required = requiredVcpus(requirements, sizeStates[0]);
    if (quota) {
      evidence.quota = { required: required.value, available: quota.available, unit: "vCPUs" };
      if (quota.limitedBy) evidence.quota.limitedBy = quota.limitedBy;
      if (required.assumption) evidence.quota.assumption = required.assumption;
    }
    evidence.capacity = { status: "unknown", observedAt: collectedAt };
    const boundaries = residencyBoundaries(region);
    if (boundaries) evidence.residencyBoundaries = boundaries;
    evidence.proposedVnetCidr = DEFAULT_VNET_CIDR[name];
    const foundry = foundryEvidence(models, modelUsage, requirements.foundry);
    if (requirements.foundry.length === 0) {
      evidence.foundryDeployments = [];
    } else if (foundry.deployments) {
      evidence.foundryDeployments = foundry.deployments;
    }
    evidence.alternates = [];
    regional.push(evidence);

    const pg = postgresqlCapabilities(pgSkus, requirements.postgresqlSku);
    const pgEvidence = {
      region,
      preferenceRank: index + 1,
      source: {
        type: "azure-resource-provider",
        reference: `az.postgres.flexible-server.list-skus:${region}`,
        observedAt: collectedAt,
        expiresAt,
      },
    };
    if (pg) {
      pgEvidence.serviceAvailability = pg.serviceAvailability;
      pgEvidence.supportedEditions = pg.supportedEditions;
      pgEvidence.supportedMajorVersions = pg.supportedMajorVersions;
      pgEvidence.zoneSupport = pg.zoneSupport;
    }
    if (evidence.allowedByPolicy !== undefined) pgEvidence.allowedByPolicy = evidence.allowedByPolicy;
    // The PostgreSQL contract names boundaries without spaces (for example UnitedStates).
    if (boundaries) pgEvidence.residencyBoundaries = boundaries.filter((item) => !/\s/.test(item));
    postgresql.push(pgEvidence);

    details[region] = {
      geography: REGION_GEOGRAPHIES.regions[region] ?? null,
      vmSizes: sizeStates,
      vcpuQuota: quota ? { ...quota, required: required.value, requiredSource: required.source } : null,
      aksVersions: aksVersions(versions) ?? null,
      foundryQuota: foundry.quota,
      postgresql: pg
        ? {
            selectedSku: requirements.postgresqlSku,
            supportedMajorVersions: pg.supportedMajorVersions,
            zoneRedundantHaSupported: pg.zoneRedundantHaSupported,
            regionZoneRedundantHa: pg.regionZoneRedundantHa,
            skuZoneRedundantHa: pg.skuZoneRedundantHa,
            zones: pg.zoneSupport.zones,
            editions: unique(pg.supportedEditions.map((item) => item.tier)),
          }
        : null,
    };
  });
  return {
    section: {
      providers: providerStates.map(({ namespace, registrationState }) => ({ namespace, registrationState })),
      policy: policy ?? null,
      regional: { regions: regional },
      postgresql,
      details,
      readErrors: reader.readErrors,
    },
    commandsRun: reader.commandsRun,
    reads: reader.reads(),
  };
}

function collect({ regionalInput = null, postgresqlInput = null, environment = process.env, now = new Date() } = {}) {
  const target = targetFromEnvironment(environment);
  if (target.error) throw new UsageError(target.error);
  if (target.missing) {
    throw new UsageError(
      `No target subscription is set. Restart through scripts/start-sslz-agent.sh, or set ${TARGET_VARIABLES.prod} and ${TARGET_VARIABLES.nonprod} (or ${TARGET_VARIABLES.startup}). Nothing in Azure was read or changed.`,
    );
  }
  const requirements = requirementsFrom(regionalInput, postgresqlInput);
  for (const region of requirements.regions) {
    if (!/^[a-z0-9]+$/.test(region)) throw new UsageError(`Region names must be plain Azure region names: ${sanitize(region)}`);
  }
  const collectedAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + 24 * 3600 * 1000).toISOString();
  // Both targets in the production/non-production model, each in its own section; one-subscription mode unchanged.
  const targets = target.startupSubscriptionId
    ? [["startup", target.startupSubscriptionId]]
    : [
        ["prod", target.prodSubscriptionId],
        ["nonprod", target.nonprodSubscriptionId],
      ];
  const environments = {};
  const commandsRun = new Set();
  let reads = 0;
  for (const [name, subscriptionId] of targets) {
    const result = collectEnvironment(name, subscriptionId, requirements, collectedAt, expiresAt);
    environments[name] = result.section;
    for (const command of result.commandsRun) commandsRun.add(command);
    reads += result.reads;
  }

  const document = {
    schemaVersion: "1.0.0",
    kind: "sslz-regional-evidence",
    collector: { name: "startup-regional-evidence", version: COLLECTOR_VERSION },
    collectedAt,
    expiresAt,
    pointInTimeNotice: POINT_IN_TIME_NOTICE,
    target: {
      mode: target.startupSubscriptionId ? "startup" : "prod-nonprod",
      environments: Object.keys(environments),
    },
    requirements: {
      regions: requirements.regions,
      regionsSource: requirements.regionsSource,
      computeSku: requirements.computeSku,
      gpuSku: requirements.gpuSku,
      requiredVcpusOverride: requirements.requiredVcpusOverride,
      nodeCount: requirements.nodeCount,
      nodeCountSource: requirements.nodeCountSource,
      foundry: requirements.foundry,
      postgresqlSku: requirements.postgresqlSku,
    },
    readOnlyCommands: [...commandsRun].sort(),
    environments,
    notCollected: [
      "latencyRank (review before deploy)",
      "estimatedMonthlyCost (review before deploy)",
      "capacity (always unknown: no read-only call reports deploy-time capacity; review before deploy)",
      "postgresql.supportedExtensions, recovery minimums, quota and estimatedMonthlyCost (review before deploy)",
      "proposedVnetCidr is the SSLZ default for the environment, not an observation",
    ],
  };
  validateDocument(evidenceSchema, document);
  return { document, reads, readErrors: Object.values(environments).flatMap(({ readErrors }) => readErrors) };
}

function redactedSummary(document, savedTo = null) {
  const scrub = (value) => sanitize(value);
  const environmentSummary = (section) => ({
    providers: section.providers,
    allowedLocations: section.policy
      ? section.policy.allowedLocations ?? "no restricting assignment visible"
      : "missing evidence",
    regions: section.regional.regions.map((evidence) => {
      const detail = section.details[evidence.region];
      const pg = section.postgresql.find((item) => item.region === evidence.region);
      return {
        region: evidence.region,
        allowedByPolicy: evidence.allowedByPolicy ?? "missing evidence",
        services: evidence.availableServices ?? "missing evidence",
        availabilityZones: evidence.availabilityZonesSupported ?? "missing evidence",
        vmSizes: detail.vmSizes.map(({ name, listed, restricted, zones, vcpus, reasons }) => ({
          name,
          eligible: listed && !restricted,
          vcpus,
          zones,
          reasons: reasons.map(scrub),
        })),
        vcpuQuota: detail.vcpuQuota
          ? {
              available: detail.vcpuQuota.available,
              limitedBy: detail.vcpuQuota.limitedBy,
              required: detail.vcpuQuota.required,
              requiredSource: detail.vcpuQuota.requiredSource,
              unit: "vCPUs",
              // B3-20: both quota tiers, so the founder sees the regional total as well as each VM family.
              families: detail.vcpuQuota.families.map(({ family, limit, currentValue, available }) => ({
                family,
                limit,
                used: currentValue,
                available,
              })),
              totalRegional: detail.vcpuQuota.regional
                ? {
                    limit: detail.vcpuQuota.regional.limit,
                    used: detail.vcpuQuota.regional.currentValue,
                    available: detail.vcpuQuota.regional.available,
                  }
                : "missing evidence",
            }
          : "missing evidence",
        aksVersions: detail.aksVersions ?? "missing evidence",
        foundry: detail.foundryQuota.map(
          ({ model, deploymentType, version, listed, available, quotaUnit, tokensPerMinuteAvailable, lifecycleStatus, retirementDate }) => ({
            model,
            deploymentType,
            version,
            listed,
            quotaAvailable: available,
            quotaUnit,
            tokensPerMinuteAvailable,
            lifecycleStatus,
            retirementDate,
          }),
        ),
        postgresql: detail.postgresql
          ? {
              majorVersions: detail.postgresql.supportedMajorVersions,
              zoneRedundantHa: detail.postgresql.zoneRedundantHaSupported,
              zones: detail.postgresql.zones,
            }
          : pg?.serviceAvailability ?? "missing evidence",
      };
    }),
    readErrors: section.readErrors.map(({ region, item, code }) => ({ region, item, code })),
  });
  return {
    redacted: true,
    note: "Identifiers are omitted. The full evidence stays in the saved file.",
    savedTo,
    collectedAt: document.collectedAt,
    pointInTimeNotice: document.pointInTimeNotice,
    regionsSource: document.requirements.regionsSource,
    environments: Object.fromEntries(
      Object.entries(document.environments).map(([name, section]) => [name, environmentSummary(section)]),
    ),
    notCollected: document.notCollected,
  };
}

function generatedOutputPath(path) {
  const absolute = resolve(root, path);
  const fromGenerated = relative(generatedRoot, absolute);
  if (!fromGenerated || fromGenerated.startsWith("..") || isAbsolute(fromGenerated) || !absolute.endsWith(".json")) {
    throw new UsageError("--save must name a .json file inside .sslz/generated/.");
  }
  let current = root;
  for (const part of relative(root, absolute).split(sep)) {
    current = resolve(current, part);
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) {
      throw new UsageError("--save must not pass through a symbolic link.");
    }
  }
  return absolute;
}

function save(absolute, document) {
  mkdirSync(dirname(absolute), { recursive: true, mode: 0o700 });
  const temporary = `${absolute}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(redact(document), null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(temporary, absolute);
  return relative(root, absolute).split(sep).join("/");
}

function usage() {
  return [
    "Usage:",
    "  startup-regional-evidence.mjs collect [--input <regional-planning-input.json>]",
    "      [--postgresql-input <postgresql-regional-plan-input.json>]",
    "      [--save .sslz/generated/<name>/regional-evidence.json] [--output summary|json]",
    "",
    "Reads both targets from the session target the launcher saved (or SSLZ_PROD/NONPROD/STARTUP_SUBSCRIPTION_ID),",
    `each into its own section, with read-only Azure CLI calls only. Without --input the candidate regions are ${DEFAULTS.regions.join(" and ")} and the VM size is ${DEFAULTS.computeSku}.`,
    POINT_IN_TIME_NOTICE,
  ].join("\n");
}

function parseArguments(argv) {
  if (argv.includes("--help") || argv.includes("-h")) return { help: true };
  if (argv[0] !== "collect") throw new UsageError("The only command is collect.");
  const options = { output: "summary" };
  const names = { "--input": "inputPath", "--postgresql-input": "postgresqlInputPath", "--save": "savePath", "--output": "output" };
  for (let index = 1; index < argv.length; index += 2) {
    const key = names[argv[index]];
    if (!key || argv[index + 1] === undefined || options[key] !== undefined && key !== "output") {
      throw new UsageError(`Unknown or repeated argument: ${sanitize(argv[index])}`);
    }
    options[key] = argv[index + 1];
  }
  if (!["summary", "json"].includes(options.output)) throw new UsageError("--output must be summary or json.");
  if (options.savePath) options.saveAbsolutePath = generatedOutputPath(options.savePath);
  return options;
}

function main() {
  guardAgentOutput();
  let options;
  try {
    options = parseArguments(process.argv.slice(2));
    if (options.help) {
      console.log(usage());
      return;
    }
    const regionalInput = options.inputPath ? readJsonFile(options.inputPath, "the regional planning input") : null;
    const postgresqlInput = options.postgresqlInputPath
      ? readJsonFile(options.postgresqlInputPath, "the PostgreSQL planning input")
      : null;
    const { document, reads, readErrors } = collect({ regionalInput, postgresqlInput });
    const savedTo = options.saveAbsolutePath ? save(options.saveAbsolutePath, document) : null;
    console.log(
      JSON.stringify(options.output === "json" ? document : redactedSummary(document, savedTo), null, 2),
    );
    process.exitCode = readErrors.length === reads ? 1 : 0;
  } catch (error) {
    console.error(error instanceof UsageError ? error.message : sanitize(error.message));
    process.exitCode = 2;
  }
}

export {
  DEFAULTS,
  POINT_IN_TIME_NOTICE,
  READ_COMMANDS,
  WRITE_VERBS,
  buildAzArgs,
  collect,
  modelQuotaUnit,
  postgresqlCapabilities,
  redactedSummary,
  vmSkuState,
};

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
