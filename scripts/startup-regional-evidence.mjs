#!/usr/bin/env node

// B4: read-only regional evidence collector.
//
// Reads the target subscription from SSLZ_* (the same model as startup-preflight.mjs), takes the candidate regions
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
  "account list-locations": { parameters: [], flags: [] },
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

// Regions, residency and the display-name map from account list-locations.
function locationIndex(locations) {
  const byName = new Map();
  for (const location of locations ?? []) {
    byName.set(location.name, location);
    byName.set(normalizeRegion(location.displayName), location);
  }
  return byName;
}

function residencyBoundaries(location) {
  const geography = location?.metadata?.geography;
  if (!geography) return undefined;
  return unique([geography, geography.replace(/\s+/g, "")]);
}

function providerEvidence(providers, locations) {
  return PROVIDERS.map(({ namespace, resourceType }) => {
    const provider = providers[namespace];
    if (!provider) {
      return { namespace, service: `${namespace}/${resourceType}`, registrationState: null, regions: null };
    }
    const type = (provider.resourceTypes ?? []).find(
      (item) => String(item.resourceType).toLowerCase() === resourceType.toLowerCase(),
    );
    const regions = (type?.locations ?? []).map(
      (displayName) => locations.get(normalizeRegion(displayName))?.name ?? normalizeRegion(displayName),
    );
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
    return { name, listed: false, restricted: true, reasons: ["not offered in this region"], zones: [], family: null };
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
  const values = [...rows.map((item) => item.available), regionalAvailable];
  const available = values.some((value) => value === null) ? null : Math.min(...values);
  return {
    available,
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
function foundryEvidence(models, usage, selections) {
  if (models === undefined) return { deployments: undefined, quota: [] };
  const quota = [];
  const deployments = selections.map(({ model, deploymentType }) => {
    const listed = (models ?? []).some(
      (item) =>
        item.model?.name === model &&
        (item.model?.skus ?? []).some((sku) => sku.name === deploymentType),
    );
    const usageRow =
      usage === undefined
        ? undefined
        : (usage ?? []).find((item) => {
            const name = String(item.name?.value ?? "");
            return name.endsWith(`.${deploymentType}.${model}`);
          });
    const available =
      usageRow === undefined || usageRow === null
        ? null
        : Math.max(0, (toNumber(usageRow.limit) ?? 0) - (toNumber(usageRow.currentValue) ?? 0));
    quota.push({
      model,
      deploymentType,
      listed,
      limit: usageRow ? toNumber(usageRow.limit) : null,
      currentValue: usageRow ? toNumber(usageRow.currentValue) : null,
      available,
      unit: usageRow?.unit ?? null,
    });
    return {
      model,
      deploymentType,
      available: !listed ? false : available === null ? null : available > 0,
    };
  });
  return { deployments, quota };
}

// PostgreSQL Flexible Server editions, SKUs, major versions, HA and zone support from list-skus. Both the current
// (supportedServerSkus) and the older (supportedServerVersions[].supportedVcores) response shapes are read.
function postgresqlCapabilities(capabilities, selectedSku) {
  if (capabilities === undefined) return undefined;
  const editions = [];
  const majors = new Set();
  const zones = new Set();
  let zoneRedundantHa = false;
  let selected = null;
  for (const capability of capabilities ?? []) {
    if (capability.zone && capability.zone !== "none") zones.add(String(capability.zone));
    if (capability.zoneRedundantHaSupported === true) zoneRedundantHa = true;
    if ((capability.supportedHAMode ?? capability.supportedHaMode ?? []).includes("ZoneRedundant")) {
      zoneRedundantHa = true;
    }
    for (const version of capability.supportedServerVersions ?? []) majors.add(Number(version.name));
    for (const edition of capability.supportedFlexibleServerEditions ?? []) {
      for (const version of edition.supportedServerVersions ?? []) {
        majors.add(Number(version.name));
        for (const vcore of version.supportedVcores ?? []) {
          editions.push({ tier: edition.name, sku: vcore.name });
        }
      }
      for (const sku of edition.supportedServerSkus ?? []) {
        editions.push({ tier: edition.name, sku: sku.name });
        for (const zone of sku.supportedZones ?? []) zones.add(String(zone));
        if (selectedSku && sku.name === selectedSku) {
          selected = {
            zones: (sku.supportedZones ?? []).map(String),
            zoneRedundantHa: (sku.supportedHaMode ?? []).includes("ZoneRedundant"),
          };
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
  const haAvailable = selected ? selected.zoneRedundantHa : zoneRedundantHa;
  return {
    serviceAvailability: (capabilities ?? []).length > 0 ? "available" : "unavailable",
    supportedEditions,
    supportedMajorVersions: [...majors].filter((value) => Number.isInteger(value) && value >= 11).sort((a, b) => a - b),
    zoneSupport: { available: haAvailable && zoneList.length >= 2, zones: haAvailable ? zoneList : [] },
    zoneRedundantHaSupported: haAvailable,
  };
}

function readJsonFile(path, label) {
  try {
    return JSON.parse(readFileSync(resolve(process.cwd(), path), "utf8"));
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
  return {
    regions: regions.length ? regions : DEFAULTS.regions,
    regionsSource: regions.length ? "input" : "defaults",
    computeSku: requirements.computeSku ?? DEFAULTS.computeSku,
    gpuSku: requirements.gpuSku ?? null,
    requiredVcpus: requirements.requiredVcpus ?? null,
    foundry,
    postgresqlSku: postgresqlInput?.requirements?.sku ?? null,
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
  const subscriptionId = target.startupSubscriptionId ?? target.prodSubscriptionId;
  const requirements = requirementsFrom(regionalInput, postgresqlInput);
  for (const region of requirements.regions) {
    if (!/^[a-z0-9]+$/.test(region)) throw new UsageError(`Region names must be plain Azure region names: ${sanitize(region)}`);
  }
  const reader = createReader(subscriptionId);
  const collectedAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + 24 * 3600 * 1000).toISOString();

  const locations = locationIndex(reader.read("locations", null, "account list-locations"));
  const providers = {};
  for (const { namespace } of PROVIDERS) {
    const result = reader.read(`provider:${namespace}`, null, "provider show", { "--namespace": namespace });
    if (result) providers[namespace] = result;
  }
  const providerStates = providerEvidence(providers, locations);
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
    const location = locations.get(region);
    if (serviceProvidersRead) {
      evidence.availableServices = providerStates
        .filter((item) => item.registrationState !== null && item.regions.includes(region))
        .map((item) => item.service)
        .sort();
    }
    const selectedSizes = [requirements.computeSku, requirements.gpuSku].filter(Boolean);
    const sizeStates = skus === undefined ? [] : selectedSizes.map((name) => vmSkuState(skus, name, region));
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
    if (quota) {
      evidence.quota = { required: requirements.requiredVcpus, available: quota.available, unit: "vCPUs" };
    }
    evidence.capacity = { status: "unknown", observedAt: collectedAt };
    const boundaries = residencyBoundaries(location);
    if (boundaries) evidence.residencyBoundaries = boundaries;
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
    // The PostgreSQL contract names boundaries without spaces (for example UnitedStates).
    if (boundaries) pgEvidence.residencyBoundaries = boundaries.filter((item) => !/\s/.test(item));
    postgresql.push(pgEvidence);

    details[region] = {
      displayName: location?.displayName ?? null,
      vmSizes: sizeStates,
      vcpuQuota: quota,
      aksVersions: aksVersions(versions) ?? null,
      foundryQuota: foundry.quota,
      postgresql: pg
        ? {
            selectedSku: requirements.postgresqlSku,
            supportedMajorVersions: pg.supportedMajorVersions,
            zoneRedundantHaSupported: pg.zoneRedundantHaSupported,
            zones: pg.zoneSupport.zones,
            editions: unique(pg.supportedEditions.map((item) => item.tier)),
          }
        : null,
    };
  });

  const document = {
    schemaVersion: "1.0.0",
    kind: "sslz-regional-evidence",
    collector: { name: "startup-regional-evidence", version: COLLECTOR_VERSION },
    collectedAt,
    expiresAt,
    pointInTimeNotice: POINT_IN_TIME_NOTICE,
    target: {
      mode: target.startupSubscriptionId ? "startup" : "prod-nonprod",
      environment: target.startupSubscriptionId ? "startup" : "prod",
    },
    requirements: {
      regions: requirements.regions,
      regionsSource: requirements.regionsSource,
      computeSku: requirements.computeSku,
      gpuSku: requirements.gpuSku,
      requiredVcpus: requirements.requiredVcpus,
      foundry: requirements.foundry,
      postgresqlSku: requirements.postgresqlSku,
    },
    readOnlyCommands: [...reader.commandsRun].sort(),
    providers: providerStates.map(({ namespace, registrationState }) => ({ namespace, registrationState })),
    regional: { regions: regional },
    postgresql,
    details,
    notCollected: [
      "allowedByPolicy",
      "proposedVnetCidr",
      "latencyRank",
      "estimatedMonthlyCost",
      "capacity (always unknown: no read-only call reports deploy-time capacity)",
      "postgresql.supportedExtensions",
      "postgresql.recovery",
      "postgresql.quota",
      "postgresql.estimatedMonthlyCost",
    ],
    readErrors: reader.readErrors,
  };
  validateDocument(evidenceSchema, document);
  return { document, reads: reader.reads() };
}

function redactedSummary(document, savedTo = null) {
  const scrub = (value) => sanitize(value);
  return {
    redacted: true,
    note: "Identifiers are omitted. The full evidence stays in the saved file.",
    savedTo,
    collectedAt: document.collectedAt,
    pointInTimeNotice: document.pointInTimeNotice,
    regionsSource: document.requirements.regionsSource,
    providers: document.providers,
    regions: document.regional.regions.map((evidence) => {
      const detail = document.details[evidence.region];
      const pg = document.postgresql.find((item) => item.region === evidence.region);
      return {
        region: evidence.region,
        services: evidence.availableServices ?? "missing evidence",
        availabilityZones: evidence.availabilityZonesSupported ?? "missing evidence",
        vmSizes: detail.vmSizes.map(({ name, listed, restricted, zones, reasons }) => ({
          name,
          eligible: listed && !restricted,
          zones,
          reasons: reasons.map(scrub),
        })),
        vcpuQuota: evidence.quota
          ? { available: evidence.quota.available, required: evidence.quota.required, unit: "vCPUs" }
          : "missing evidence",
        aksVersions: detail.aksVersions ?? "missing evidence",
        foundry: detail.foundryQuota.map(({ model, deploymentType, listed, available }) => ({
          model,
          deploymentType,
          listed,
          quotaAvailable: available,
        })),
        postgresql: detail.postgresql
          ? {
              majorVersions: detail.postgresql.supportedMajorVersions,
              zoneRedundantHa: detail.postgresql.zoneRedundantHaSupported,
              zones: detail.postgresql.zones,
            }
          : pg?.serviceAvailability ?? "missing evidence",
      };
    }),
    notCollected: document.notCollected,
    readErrors: document.readErrors.map(({ region, item, code }) => ({ region, item, code })),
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
  writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600, flag: "wx" });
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
    "Reads the target from SSLZ_PROD_SUBSCRIPTION_ID (or SSLZ_STARTUP_SUBSCRIPTION_ID) and runs read-only Azure CLI",
    `calls only. Without --input the candidate regions are ${DEFAULTS.regions.join(" and ")} and the VM size is ${DEFAULTS.computeSku}.`,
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
    const { document, reads } = collect({ regionalInput, postgresqlInput });
    const savedTo = options.saveAbsolutePath ? save(options.saveAbsolutePath, document) : null;
    console.log(
      JSON.stringify(options.output === "json" ? document : redactedSummary(document, savedTo), null, 2),
    );
    process.exitCode = document.readErrors.length === reads ? 1 : 0;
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
  postgresqlCapabilities,
  redactedSummary,
  vmSkuState,
};

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
