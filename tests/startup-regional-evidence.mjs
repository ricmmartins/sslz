#!/usr/bin/env node

// B4: the read-only regional evidence collector, exercised against a mocked Azure CLI that replays real read-only
// responses captured live on 2026-12-13 (sanitized: tests/fixtures/regional-evidence/live-2026-12-13.json).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  READ_COMMANDS,
  WRITE_VERBS,
  buildAzArgs,
  collect,
  modelQuotaUnit,
  redactedSummary,
} from "../scripts/startup-regional-evidence.mjs";
import {
  planRegions,
  withCollectedEvidence as regionalWithEvidence,
} from "../scripts/startup-regional-plan.mjs";
import {
  planPostgresql,
  withCollectedEvidence as postgresqlWithEvidence,
} from "../scripts/startup-postgresql-plan.mjs";
import { planWorkload } from "../scripts/startup-workload-plan.mjs";
import { validateDocument } from "../scripts/validate-agent-contracts.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const script = resolve(root, "scripts/startup-regional-evidence.mjs");
const readJson = (path) => JSON.parse(readFileSync(resolve(root, path), "utf8"));
const evidenceSchema = readJson("agent/schemas/regional-evidence.schema.json");
const regionalPlanSchema = readJson("agent/schemas/regional-capacity-plan.schema.json");
const postgresqlPlanSchema = readJson("agent/schemas/postgresql-regional-plan.schema.json");
const LIVE = "live-2026-12-13.json";
const liveFixture = readJson(`tests/fixtures/regional-evidence/${LIVE}`);
const scratch = mkdtempSync(join(tmpdir(), "sslz-regional-evidence-"));
const trace = join(scratch, "trace.txt");
const guid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const now = new Date("2026-12-13T10:00:00Z");
const planningAt = "2026-12-13T11:00:00Z";
const target = {
  SSLZ_PROD_SUBSCRIPTION_ID: liveFixture.subscriptions.prod,
  SSLZ_NONPROD_SUBSCRIPTION_ID: liveFixture.subscriptions.nonprod,
};

process.env.AZURE_CLI_PATH = process.execPath;
process.env.AZURE_CLI_PREFIX_ARGS = JSON.stringify([resolve(root, "tests/mock-az-regional.mjs")]);
process.env.AZ_TRACE_FILE = trace;

// An AKS + Foundry + PostgreSQL founder input with no quota, capacity, latency or cost evidence of its own.
function regionalInput({ nodeCount, models } = {}) {
  const input = readJson("agent/examples/regional-planning-input.json");
  const workload = input.startupInput.workload;
  workload.requiresKubernetes = true;
  workload.kubernetesRequirements = ["operator"];
  workload.aksIngress = readJson("agent/examples/aks-ingress-public.json");
  workload.requiresRelationalDatabase = true;
  workload.usesFoundryModels = true;
  workload.managedModelFit = "yes";
  if (nodeCount) workload.aksNodeCount = nodeCount;
  input.startupInput.reliability.rtoMinutes = 60;
  input.startupInput.reliability.rpoMinutes = 15;
  input.workloadPlan = planWorkload(input.startupInput);
  input.planningAt = planningAt;
  input.regionalRequirements.computeSku = "Standard_D4ds_v5";
  input.regionalRequirements.foundry = models ?? [
    { model: "gpt-4.1", deploymentType: "GlobalStandard" },
    { model: "text-embedding-3-small", deploymentType: "GlobalStandard" },
  ];
  return input;
}

function postgresqlInput() {
  const input = readJson("agent/examples/postgresql-regional-plan-input.json");
  input.planningAt = planningAt;
  return input;
}

function variant(name, change) {
  const fixture = structuredClone(liveFixture);
  change(fixture.responses, fixture);
  const path = join(scratch, `${name}.json`);
  writeFileSync(path, JSON.stringify(fixture));
  return path;
}

// Grants vCPU quota for the D-series family in every recorded region, as a subscription with quota would show.
function grantQuota(responses, limit = "100") {
  for (const role of Object.keys(responses)) {
    for (const [key, rows] of Object.entries(responses[role])) {
      if (!key.startsWith("vm list-usage ")) continue;
      for (const row of rows) {
        if (["cores", "standardDDSv5Family"].includes(row.name.value)) row.limit = limit;
      }
    }
  }
}
const both = (responses, key, change) => {
  for (const role of ["prod", "nonprod"]) change(responses[role][key], role);
};

function run(fixture, { regional = regionalInput(), postgresql = postgresqlInput(), environment = target, section } = {}) {
  process.env.AZ_FIXTURE = fixture;
  rmSync(trace, { force: true });
  const { document, reads, readErrors } = collect({
    regionalInput: regional,
    postgresqlInput: postgresql,
    environment,
    now,
  });
  validateDocument(evidenceSchema, document);
  const regionalPlan = planRegions(regionalWithEvidence(regional, document, section));
  validateDocument(regionalPlanSchema, regionalPlan);
  const postgresqlPlan = planPostgresql(postgresqlWithEvidence(postgresql, document, section));
  validateDocument(postgresqlPlanSchema, postgresqlPlan);
  const traced = existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n") : [];
  return { document, reads, readErrors, regionalPlan, postgresqlPlan, traced };
}

const candidate = (plan, region) => plan.rankedCandidates.find((item) => item.region === region);
const checkOf = (plan, region, id) => candidate(plan, region).checks.find((item) => item.id === id);
const pgCandidate = (plan, region) => plan.candidates.find((item) => item.region === region);
const allowlisted = (line) => Object.keys(READ_COMMANDS).some((command) => line.startsWith(`${command} `));
const section = (result, name = "prod") => result.document.environments[name];
const regionEvidence = (result, region, name = "prod") =>
  section(result, name).regional.regions.find((item) => item.region === region);

// 1. The real responses as captured. Both targets, each in its own section.
const live = run(LIVE);
assert.deepEqual(live.document.target, { mode: "prod-nonprod", environments: ["prod", "nonprod"] });
assert.deepEqual(Object.keys(live.document.environments), ["prod", "nonprod"]);
assert.equal(live.readErrors.length, 0);
assert.equal(live.reads, live.traced.length);
assert(live.traced.every(allowlisted), "Every traced call is an allowlisted read.");
assert(!live.traced.some((line) => line.startsWith("account list-locations")), "list-locations rejects --subscription.");
assert.equal(live.traced.filter((line) => line.includes(target.SSLZ_NONPROD_SUBSCRIPTION_ID)).length, live.reads / 2);
assert.doesNotMatch(JSON.stringify(live.document), guid, "The evidence holds no identifiers.");
assert.equal(
  live.document.pointInTimeNotice,
  "Point-in-time evidence: quota and SKU listings do not guarantee capacity at deploy time.",
);
for (const name of ["prod", "nonprod"]) {
  assert.deepEqual(section(live, name).policy.allowedLocations, null, "Only the default security initiative is assigned.");
  for (const region of ["eastus2", "centralus"]) {
    const evidence = regionEvidence(live, region, name);
    assert.equal(evidence.allowedByPolicy, true);
    assert.equal(evidence.availableServices.length, 5);
    assert.deepEqual(evidence.residencyBoundaries, ["United States", "UnitedStates"]);
    assert.deepEqual(evidence.eligibleComputeSkus, ["Standard_D4ds_v5"]);
    // Required vCPUs derived from the workload plan: 3 nodes (AKS profile baseline) x 4 vCPUs. Quota is 0.
    assert.deepEqual(evidence.quota, {
      required: 12,
      available: 0,
      unit: "vCPUs",
      limitedBy: "standardDDSv5Family vCPUs",
      assumption: "3 nodes assumed; set workload.aksNodeCount to change",
    });
    assert.equal(section(live, name).details[region].vcpuQuota.requiredSource, "3 nodes (profile-default) x 4 vCPUs");
    assert.equal(evidence.proposedVnetCidr, name === "prod" ? "10.0.0.0/16" : "10.1.0.0/16");
    assert.deepEqual(evidence.foundryDeployments.map(({ available }) => available), [true, true]);
  }
  // Zones 1-3 of Standard_D4ds_v5 are restricted for these subscriptions in eastus2.
  assert.equal(regionEvidence(live, "eastus2", name).availabilityZonesSupported, false);
  assert.equal(regionEvidence(live, "centralus", name).availabilityZonesSupported, true);
}
assert.deepEqual(
  section(live).details.eastus2.foundryQuota.map(({ model, usageName, available, lifecycleStatus }) => [
    model,
    usageName,
    available,
    lifecycleStatus,
  ]),
  [
    ["gpt-4.1", "OpenAI.GlobalStandard.gpt4.1", 1000, "Legacy"],
    ["text-embedding-3-small", "OpenAI.GlobalStandard.text-embedding-3-small", 1000, "GenerallyAvailable"],
  ],
);
assert.deepEqual(section(live).details.eastus2.aksVersions.slice(-2), ["1.36", "1.37"]);
// B3-1: a quota shortfall (with a known required count) blocks deployment, not planning. eastus2 is rejected for its
// zones; Central US stays selected with the shortfall listed as a deployment blocker.
assert.equal(live.regionalPlan.status, "review-required");
assert.equal(live.regionalPlan.selectedPrimary?.region, "centralus");
for (const region of ["eastus2", "centralus"]) {
  assert.equal(checkOf(live.regionalPlan, region, "quota.workload.headroom").classification, "blocks-deploy");
  assert.equal(
    checkOf(live.regionalPlan, region, "quota.workload.headroom").summary,
    "Quota headroom is insufficient: 0 vCPUs available (limited by standardDDSv5Family vCPUs), 12 required. This blocks deployment, not planning: request a quota increase and collect the evidence again before deploying. 3 nodes assumed; set workload.aksNodeCount to change.",
  );
}
assert.deepEqual(live.regionalPlan.deploymentBlockers.map(({ region, limitedBy }) => [region, limitedBy]), [
  ["centralus", "standardDDSv5Family vCPUs"],
]);
// PostgreSQL: eastus2 reports zone-redundant HA disabled at region level although the SKU lists it.
assert.deepEqual(
  [section(live).details.eastus2.postgresql.regionZoneRedundantHa, section(live).details.eastus2.postgresql.skuZoneRedundantHa],
  [false, true],
);
assert.equal(pgCandidate(live.postgresqlPlan, "eastus2").disposition, "rejected");
assert(pgCandidate(live.postgresqlPlan, "eastus2").reasons.some(({ code }) => code === "postgresql.zone.unsupported"));
assert.equal(pgCandidate(live.postgresqlPlan, "centralus").disposition, "eligible");
assert.equal(live.postgresqlPlan.status, "fallback-required");
assert.equal(live.postgresqlPlan.selectedRegion, "centralus");
assert.deepEqual(
  live.postgresqlPlan.reviewItems.map(({ code }) => code),
  [
    "postgresql.review.capacity",
    "postgresql.review.estimatedmonthlycost",
    "postgresql.review.quota",
    "postgresql.review.recovery",
    "postgresql.review.supportedextensions",
    "postgresql.version.minor-unobserved",
  ],
);

// 2. Full evidence: with quota granted, collected evidence and no other input give a usable plan with review items.
const full = run(variant("full", (responses) => grantQuota(responses)));
assert.equal(full.regionalPlan.status, "review-required", "Usable plan with review items, not blocked.");
assert.equal(full.regionalPlan.selectedPrimary.region, "centralus", "eastus2 fails availability zones.");
assert.equal(candidate(full.regionalPlan, "centralus").disposition, "eligible");
for (const id of [
  "region.policy.allowed-locations",
  "region.services.available",
  "region.availability-zones.supported",
  "region.skus.eligible",
  "quota.workload.headroom",
  "region.data-residency.compatible",
]) {
  assert.equal(checkOf(full.regionalPlan, "centralus", id).classification, "pass", id);
}
// C2: gpt-4.1 2025-04-14 is Legacy and retires on 2027-04-14, within 12 months of planningAt: review, not pass.
assert.equal(checkOf(full.regionalPlan, "centralus", "region.foundry-model.available").classification, "review");
assert.deepEqual(
  full.regionalPlan.reviewItems.map(({ id }) => id).sort(),
  ["capacity.workload.available", "region.foundry-model.available", "review.latency-rank", "review.monthly-cost"],
);
assert.match(
  full.regionalPlan.reviewItems.find(({ id }) => id === "capacity.workload.available").summary,
  /do not guarantee capacity at deploy time/,
);
assert.match(
  full.regionalPlan.reviewItems.find(({ id }) => id === "region.foundry-model.available").summary,
  /gpt-4\.1 2025-04-14 with GlobalStandard is listed; it retires on 2027-04-14, within the 12-month planning horizon/,
);
const zonesOpen = run(
  variant("zones-open", (responses) => {
    grantQuota(responses);
    both(responses, "vm list-skus eastus2", (skus) => {
      skus.find(({ name }) => name === "Standard_D4ds_v5").restrictions = [];
    });
  }),
);
assert.equal(zonesOpen.regionalPlan.selectedPrimary.region, "eastus2");
assert.equal(zonesOpen.regionalPlan.status, "review-required");
const fullSummary = redactedSummary(full.document);
assert.equal(fullSummary.redacted, true);
assert.doesNotMatch(JSON.stringify(fullSummary), guid);
assert.deepEqual(Object.keys(fullSummary.environments), ["prod", "nonprod"]);

// 3. A restricted VM size: a Location restriction on Standard_D4ds_v5 in centralus.
const restricted = run(
  variant("restricted", (responses) => {
    grantQuota(responses);
    both(responses, "vm list-skus centralus", (skus) => {
      skus.find(({ name }) => name === "Standard_D4ds_v5").restrictions = [
        {
          reasonCode: "NotAvailableForSubscription",
          restrictionInfo: { locations: ["centralus"] },
          type: "Location",
          values: ["centralus"],
        },
      ];
    });
  }),
);
assert.equal(checkOf(restricted.regionalPlan, "centralus", "region.skus.eligible").classification, "fail");
assert.equal(candidate(restricted.regionalPlan, "centralus").disposition, "rejected");
assert.deepEqual(section(restricted).details.centralus.vmSizes[0].reasons, [
  "restricted in this region (NotAvailableForSubscription)",
]);
assert.equal(restricted.regionalPlan.status, "blocked", "eastus2 already fails zones; nothing is left.");

// 4. No quota: the real capture (family limit 0) blocks deployment once a required count is known; without a node
// count it is a review item, and requiredVcpus overrides the derived count.
assert.equal(checkOf(live.regionalPlan, "centralus", "quota.workload.headroom").classification, "blocks-deploy");
const overridden = regionalInput();
overridden.regionalRequirements.requiredVcpus = 8;
const override = run(variant("override", (responses) => grantQuota(responses, "8")), { regional: overridden });
assert.deepEqual(regionEvidence(override, "centralus").quota, { required: 8, available: 8, unit: "vCPUs", limitedBy: "Total Regional vCPUs" });
assert.equal(section(override).details.centralus.vcpuQuota.requiredSource, "override");
const sized = run(variant("sized", (responses) => grantQuota(responses)), { regional: regionalInput({ nodeCount: 5 }) });
assert.deepEqual(regionEvidence(sized, "centralus").quota, { required: 20, available: 100, unit: "vCPUs", limitedBy: "Total Regional vCPUs" }, "5 nodes x 4 vCPUs.");
assert.equal(
  checkOf(sized.regionalPlan, "centralus", "quota.workload.headroom").summary,
  "Quota headroom is sufficient: 100 vCPUs available, 20 required.",
  "A node count the founder set carries no assumption.",
);
const noSizing = regionalInput();
delete noSizing.workloadPlan.computeSizing;
const unsized = run(LIVE, { regional: noSizing });
assert.equal(checkOf(unsized.regionalPlan, "centralus", "quota.workload.headroom").classification, "review");

// 5. A model missing in one region: no text-embedding-3-small in centralus.
const modelMissing = run(
  variant("model-missing", (responses) => {
    grantQuota(responses);
    both(responses, "cognitiveservices model list centralus", (models, role) => {
      responses[role]["cognitiveservices model list centralus"] = models.filter(
        ({ model }) => model.name !== "text-embedding-3-small",
      );
    });
    both(responses, "vm list-skus eastus2", (skus) => {
      skus.find(({ name }) => name === "Standard_D4ds_v5").restrictions = [];
    });
  }),
);
assert.equal(checkOf(modelMissing.regionalPlan, "eastus2", "region.foundry-model.available").classification, "review");
assert.equal(checkOf(modelMissing.regionalPlan, "centralus", "region.foundry-model.available").classification, "fail");
assert.deepEqual(
  candidate(modelMissing.regionalPlan, "centralus").foundryModelChecks.map(({ model, classification }) => [
    model,
    classification,
  ]),
  [
    ["gpt-4.1", "review"],
    ["text-embedding-3-small", "fail"],
  ],
);
const modelNoQuota = run(
  variant("model-no-quota", (responses) => {
    grantQuota(responses);
    both(responses, "cognitiveservices usage list centralus", (rows) => {
      rows.find(({ name }) => name.value === "OpenAI.GlobalStandard.gpt4.1").currentValue = 1000;
    });
  }),
);
assert.match(
  checkOf(modelNoQuota.regionalPlan, "centralus", "region.foundry-model.available").summary,
  /gpt-4\.1 with GlobalStandard is unavailable\./,
);

// 6. PostgreSQL HA not available: the real eastus2 capture (region-level flag Disabled); and a SKU without
// ZoneRedundant in centralus.
assert.equal(pgCandidate(live.postgresqlPlan, "eastus2").evidence.zoneSupport.available, false);
const noHa = run(
  variant("postgresql-no-ha", (responses) => {
    both(responses, "postgres flexible-server list-skus centralus", (capabilities) => {
      for (const edition of capabilities[0].supportedServerEditions) {
        for (const sku of edition.supportedServerSkus) sku.supportedHaMode = ["SameZone"];
      }
    });
  }),
);
assert.equal(pgCandidate(noHa.postgresqlPlan, "centralus").disposition, "rejected");
assert.equal(noHa.postgresqlPlan.status, "blocked");
assert.equal(
  pgCandidate(noHa.postgresqlPlan, "centralus").checks.find(({ id }) => id === "region.postgresql.recovery-supported")
    .classification,
  "fail",
);

// 7. Partial evidence: some reads fail. Blocking items are blocked: missing evidence; review items stay review.
const partial = run(
  variant("partial", (responses, fixture) => {
    grantQuota(responses);
    fixture.errors = {
      "prod:vm list-usage centralus": "ERROR: (AuthorizationFailed) The client does not have authorization to perform action.",
      "prod:cognitiveservices model list": "ERROR: (MissingSubscriptionRegistration) The subscription is not registered.",
      "prod:postgres flexible-server list-skus eastus2": "ERROR: Too Many Requests (429)",
      "prod:policy assignment list": "ERROR: (AuthorizationFailed) The client does not have authorization.",
    };
  }),
);
assert.deepEqual(
  section(partial).readErrors.map(({ region, item, code }) => [region, item, code]),
  [
    [null, "policy", "azure.read.permission-denied"],
    ["eastus2", "foundry-models", "azure.provider.not-registered"],
    ["eastus2", "postgresql-skus", "azure.request.throttled"],
    ["centralus", "vcpu-quota", "azure.read.permission-denied"],
    ["centralus", "foundry-models", "azure.provider.not-registered"],
  ],
);
assert.equal(section(partial, "nonprod").readErrors.length, 0, "Each target has its own section.");
assert.equal(
  checkOf(partial.regionalPlan, "centralus", "quota.workload.headroom").summary,
  "Blocked: missing evidence: quota headroom.",
);
assert.equal(
  checkOf(partial.regionalPlan, "centralus", "region.policy.allowed-locations").summary,
  "Blocked: missing evidence: allowed-location policy.",
);
assert.equal(
  checkOf(partial.regionalPlan, "centralus", "region.foundry-model.available").summary,
  "Blocked: missing evidence: Foundry model availability.",
);
assert.equal(partial.regionalPlan.status, "blocked");
assert(pgCandidate(partial.postgresqlPlan, "eastus2").reasons.some(
  ({ code }) => code === "postgresql.evidence.missing.serviceavailability",
));
// The non-production section is unaffected and plans on its own.
const nonprodPlan = planRegions(regionalWithEvidence(regionalInput(), partial.document, "nonprod"));
assert.equal(nonprodPlan.status, "review-required");

// One-subscription mode is unchanged: one startup section.
const single = run(variant("single", (responses) => grantQuota(responses)), {
  environment: { SSLZ_STARTUP_SUBSCRIPTION_ID: liveFixture.subscriptions.prod },
});
assert.deepEqual(single.document.target, { mode: "startup", environments: ["startup"] });
assert.deepEqual(Object.keys(single.document.environments), ["startup"]);
assert.equal(single.regionalPlan.status, "review-required");

// Defaults with no input; no model reads without selected models.
process.env.AZ_FIXTURE = LIVE;
const defaults = collect({ environment: target, now }).document;
assert.equal(defaults.requirements.regionsSource, "defaults");
assert.deepEqual(defaults.requirements.regions, ["eastus2", "centralus"]);
assert.equal(defaults.requirements.computeSku, "Standard_D4ds_v5");
assert(!defaults.readOnlyCommands.includes("cognitiveservices model list"));

// 8. The guard: no write command can be built, and only allowlisted reads ever reach the Azure CLI.
for (const command of Object.keys(READ_COMMANDS)) {
  assert(!command.split(" ").some((part) => WRITE_VERBS.has(part)), `${command} must not contain a write verb`);
  assert(/(^| )(list|show|get-versions|list-skus|list-usage)( |$)/.test(command), command);
}
const subscription = target.SSLZ_PROD_SUBSCRIPTION_ID;
for (const [command, parameters, flags] of [
  ["provider register", { "--namespace": "Microsoft.App" }],
  ["group create", { "--location": "eastus2" }],
  ["deployment sub create", {}],
  ["rest", {}],
  ["vm create", {}],
  ["account list-locations", {}],
  ["policy assignment create", {}],
  ["cognitiveservices account deployment create", {}],
  ["postgres flexible-server create", {}],
  ["vm list-skus", { "--location": "eastus2", "--query": "[]" }],
  ["vm list-usage", { "--location": "eastus2;az group delete" }],
  ["vm list-usage", { "--location": "$(az group create)" }],
  ["provider show", { "--namespace": "Microsoft.App --debug" }],
  ["vm list-usage", { "--location": "eastus2" }, ["--yes"]],
]) {
  assert.throws(() => buildAzArgs(command, parameters, flags, subscription), /^Error: Refused/, command);
}
assert.throws(() => buildAzArgs("vm list-usage", { "--location": "eastus2" }, [], "not-a-subscription"), /Refused/);
assert.deepEqual(buildAzArgs("vm list-usage", { "--location": "eastus2" }, [], subscription), [
  "vm",
  "list-usage",
  "--location",
  "eastus2",
  "--subscription",
  subscription,
  "--output",
  "json",
]);
const source = readFileSync(script, "utf8");
assert.equal(source.match(/execFileSync\(/g).length, 1, "One process call site, in runAz.");
assert.match(source, /const argv = buildAzArgs\(command, parameters, flags, subscriptionId\);/);
assert.doesNotMatch(source, /shell:\s*true|\bexec\(|spawn\(|node:https?|fetch\(/);
for (const scenario of [live, full, restricted, override, modelMissing, noHa, partial, single]) {
  assert(scenario.traced.every(allowlisted));
  assert(scenario.traced.every((line) => !line.split(" ").some((part) => WRITE_VERBS.has(part))));
}

// CLI: targets from SSLZ_* only, redacted summary by default, save only under .sslz/generated with mode 600.
function cli(args, environment, fixture = LIVE) {
  rmSync(trace, { force: true });
  return spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      AZURE_CLI_PATH: process.env.AZURE_CLI_PATH,
      AZURE_CLI_PREFIX_ARGS: process.env.AZURE_CLI_PREFIX_ARGS,
      AZ_TRACE_FILE: trace,
      AZ_FIXTURE: fixture,
      // Never the developer's session target file (B4-2): only what the case sets.
      SSLZ_TARGET_FILE: resolve(root, ".sslz/generated/tests-no-session-target.json"),
      ...environment,
    },
  });
}
const noTarget = cli(["collect"], {});
assert.equal(noTarget.status, 2);
assert.match(noTarget.stderr, /No target subscription is set\. .*Nothing in Azure was read or changed\./);
assert(!existsSync(trace), "No Azure CLI call without a target.");
const oneOnly = cli(["collect"], { SSLZ_PROD_SUBSCRIPTION_ID: subscription });
assert.equal(oneOnly.status, 2);
assert(!existsSync(trace));
assert.equal(cli(["collect", "--subscription", subscription], target).status, 2, "No subscription argument exists.");

// The CLI stamps evidence with the real time, so these inputs plan a minute from now.
const cliPlanningAt = new Date(Date.now() + 60_000).toISOString();
const inputPath = join(scratch, "regional-input.json");
writeFileSync(inputPath, JSON.stringify({ ...regionalInput(), planningAt: cliPlanningAt }));
const fullFixturePath = variant("cli-full", (responses) => grantQuota(responses));
const saveName = `tests-${process.pid}-regional-evidence`;
const savePath = `.sslz/generated/${saveName}/regional-evidence.json`;
try {
  const saved = cli(["collect", "--input", inputPath, "--save", savePath], target, fullFixturePath);
  assert.equal(saved.status, 0, saved.stderr);
  const summary = JSON.parse(saved.stdout);
  assert.equal(summary.redacted, true);
  assert.equal(summary.savedTo, savePath);
  assert.doesNotMatch(saved.stdout + saved.stderr, guid);
  assert.equal(statSync(resolve(root, savePath)).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(resolve(root, savePath), "utf8"), guid);

  const planCli = (planner, input, extra = []) =>
    spawnSync(
      process.execPath,
      [resolve(root, `scripts/${planner}`), "plan", "--input", input, "--evidence", resolve(root, savePath), ...extra],
      { encoding: "utf8" },
    );
  const regionalCli = planCli("startup-regional-plan.mjs", inputPath);
  assert.equal(regionalCli.status, 1, regionalCli.stderr);
  assert.equal(JSON.parse(regionalCli.stdout).status, "review-required");
  const nonprodCli = planCli("startup-regional-plan.mjs", inputPath, ["--evidence-environment", "nonprod"]);
  assert.equal(JSON.parse(nonprodCli.stdout).selectedPrimary.proposedVnetCidr, "10.1.0.0/16");
  const missingSection = planCli("startup-regional-plan.mjs", inputPath, ["--evidence-environment", "startup"]);
  assert.equal(missingSection.status, 2);
  assert.match(missingSection.stderr, /--evidence has no startup section/);
  const pgInputPath = join(scratch, "postgresql-input.json");
  writeFileSync(pgInputPath, JSON.stringify({ ...postgresqlInput(), planningAt: cliPlanningAt }));
  const pgCli = planCli("startup-postgresql-plan.mjs", pgInputPath);
  assert.equal(JSON.parse(pgCli.stdout).status, "fallback-required", pgCli.stderr);
  const notEvidence = spawnSync(
    process.execPath,
    [resolve(root, "scripts/startup-regional-plan.mjs"), "plan", "--input", inputPath, "--evidence", inputPath],
    { encoding: "utf8" },
  );
  assert.equal(notEvidence.status, 2);
  assert.match(notEvidence.stderr, /--evidence must be a startup-regional-evidence\.mjs output/);
} finally {
  rmSync(resolve(root, `.sslz/generated/${saveName}`), { recursive: true, force: true });
}
for (const outside of ["evidence.json", ".sslz/evidence.json", ".sslz/generated/../x.json", ".sslz/generated/x.txt"]) {
  const refused = cli(["collect", "--save", outside], target);
  assert.equal(refused.status, 2, outside);
  assert.match(refused.stderr, /--save must name a \.json file inside \.sslz\/generated\//);
  assert(!existsSync(trace), "Refused before any Azure CLI call.");
}
const signedOutPath = variant("signed-out", (responses, fixture) => {
  fixture.errors = Object.fromEntries(
    Object.keys(READ_COMMANDS).map((command) => [command, "ERROR: Please run 'az login' to setup account."]),
  );
});
const allFailed = cli(["collect", "--output", "json"], target, signedOutPath);
assert.equal(allFailed.status, 1, "Every read failed.");
assert(
  Object.values(JSON.parse(allFailed.stdout).environments)
    .flatMap(({ readErrors }) => readErrors)
    .every(({ code }) => code === "azure.signed-out"),
);

// 9. C1: deployment quota, not fine-tuning quota. In the real 2026-12-13 capture gpt-4o-mini lists two Data Zone
// Standard SKUs: the deployment SKU (usage OpenAI.DataZoneStandard.gpt-4o-mini, limit 1000) and a fine-tuning SKU
// (...gpt-4o-mini-finetune, limit 8). The usage list has the fine-tuning row first, which the collector used to read.
const usageRows = liveFixture.responses.prod["cognitiveservices usage list eastus2"].map(({ name }) => name.value);
assert(
  usageRows.indexOf("OpenAI.DataZoneStandard.gpt-4o-mini-finetune") < usageRows.indexOf("OpenAI.DataZoneStandard.gpt-4o-mini"),
  "The capture lists the fine-tuning row first.",
);
const miniInput = regionalInput({
  models: [
    { model: "gpt-4o-mini", deploymentType: "DataZoneStandard" },
    { model: "text-embedding-3-small", deploymentType: "DataZoneStandard" },
  ],
});
const mini = run(LIVE, { regional: miniInput });
for (const name of ["prod", "nonprod"]) {
  for (const region of ["eastus2", "centralus"]) {
    const row = section(mini, name).details[region].foundryQuota.find(({ model }) => model === "gpt-4o-mini");
    assert.equal(row.usageName, "OpenAI.DataZoneStandard.gpt-4o-mini", `${name} ${region}: deployment usage row`);
    assert.equal(row.limit, 1000, `${name} ${region}: gpt-4o-mini reads its deployment quota (1000), not 8`);
    assert.equal(row.available, 1000);
    // C9: the row's label says "Tokens Per Minute (thousands)", so 1000 means 1,000,000 tokens per minute.
    assert.equal(row.unit, "Count");
    assert.equal(row.quotaUnit, "thousand tokens per minute");
    assert.equal(row.tokensPerMinuteAvailable, 1000000);
  }
}
// C9: the redacted summary the agent reads carries the unit next to the number.
const miniSummaryRow = redactedSummary(mini.document)
  .environments.prod.regions.find(({ region }) => region === "centralus")
  .foundry.find(({ model }) => model === "gpt-4o-mini");
assert.equal(miniSummaryRow.quotaAvailable, 1000);
assert.equal(miniSummaryRow.quotaUnit, "thousand tokens per minute");
assert.equal(miniSummaryRow.tokensPerMinuteAvailable, 1000000);
// Provisioned quota is in PTUs, with no fixed token conversion; any other label is passed through, not interpreted.
assert.deepEqual(
  modelQuotaUnit({ unit: "Count", name: { localizedValue: "Provisioned Managed Throughput Unit - gpt-4o" } }, "GlobalProvisionedManaged"),
  {
    unit: "provisioned throughput units (PTU); tokens per minute per PTU depend on the model",
    tokensPerUnit: null,
    label: "Provisioned Managed Throughput Unit - gpt-4o",
  },
);
assert.deepEqual(modelQuotaUnit({ unit: "Count", name: { localizedValue: "Enqueued tokens (thousands) - x" } }, "GlobalBatch"), {
  unit: "Count (Enqueued tokens (thousands) - x)",
  tokensPerUnit: null,
  label: "Enqueued tokens (thousands) - x",
});
assert.equal(modelQuotaUnit(undefined, "Standard").unit, null);
// A model offered only for fine-tuning with that deployment type is not listed for deployment.
const fineTuneOnly = run(
  variant("fine-tune-only", (responses) => {
    for (const role of Object.keys(responses)) {
      for (const model of responses[role]["cognitiveservices model list eastus2"]) {
        if (model.model.name !== "gpt-4o-mini") continue;
        model.model.skus = model.model.skus.filter(
          (sku) => sku.name !== "DataZoneStandard" || /-finetune$/i.test(sku.usageName),
        );
      }
    }
  }),
  { regional: miniInput },
);
const fineTuneRow = section(fineTuneOnly).details.eastus2.foundryQuota.find(({ model }) => model === "gpt-4o-mini");
assert.equal(fineTuneRow.listed, false, "Only a fine-tuning SKU: not deployable.");
assert.notEqual(fineTuneRow.usageName, "OpenAI.DataZoneStandard.gpt-4o-mini-finetune");

// 10. C2: lifecycle and retirement. gpt-4o-mini 2024-07-18 is Deprecating and retires on 2027-04-14 in the capture.
const lifecycleRegion = (result, model) =>
  candidate(result.regionalPlan, "centralus").foundryModelChecks.find((item) => item.model === model);
const miniGranted = run(variant("mini-granted", (responses) => grantQuota(responses)), { regional: miniInput });
const miniCheck = lifecycleRegion(miniGranted, "gpt-4o-mini");
assert.equal(miniCheck.classification, "review", "Deprecating: not available, review before deploy.");
assert.equal(miniCheck.lifecycleStatus, "Deprecating");
assert.equal(miniCheck.retirementDate, "2027-04-14T00:00:00.000Z");
assert.match(miniCheck.summary, /gpt-4o-mini 2024-07-18 with DataZoneStandard is listed but Deprecating.*retires on 2027-04-14/);
assert.equal(lifecycleRegion(miniGranted, "text-embedding-3-small").classification, "pass");
assert.match(lifecycleRegion(miniGranted, "text-embedding-3-small").summary, /is available \(retires 2028-02-09\)/);
assert.equal(miniGranted.regionalPlan.status, "review-required", "Review does not block the plan.");
const regionSummary = redactedSummary(miniGranted.document).environments.prod.regions.find(({ region }) => region === "centralus").foundry;
assert.deepEqual(
  regionSummary.map(({ model, version, lifecycleStatus, retirementDate }) => [model, version, lifecycleStatus, retirementDate]),
  [
    ["gpt-4o-mini", "2024-07-18", "Deprecating", "2027-04-14T00:00:00.000Z"],
    ["text-embedding-3-small", "1", "GenerallyAvailable", "2028-02-09T00:00:00.000Z"],
  ],
);

// A shorter horizon: gpt-4.1 (Legacy, retiring 2027-04-14) passes with a 3-month horizon, and its date is shown.
const shortHorizon = regionalInput();
shortHorizon.regionalRequirements.planningHorizonMonths = 3;
const shortRun = run(variant("short-horizon", (responses) => grantQuota(responses)), { regional: shortHorizon });
assert.equal(lifecycleRegion(shortRun, "gpt-4.1").classification, "pass");
assert.match(lifecycleRegion(shortRun, "gpt-4.1").summary, /gpt-4\.1 2025-04-14 with GlobalStandard is available \(retires 2027-04-14\)/);

// Deprecated fails; so does a retirement date on or before planningAt.
function lifecycleVariant(name, change) {
  return variant(name, (responses) => {
    grantQuota(responses);
    for (const role of Object.keys(responses)) {
      for (const region of ["eastus2", "centralus"]) {
        for (const entry of responses[role][`cognitiveservices model list ${region}`]) {
          if (entry.model.name === "gpt-4o-mini") change(entry.model);
        }
      }
    }
  });
}
const deprecated = run(lifecycleVariant("deprecated", (model) => (model.lifecycleStatus = "Deprecated")), { regional: miniInput });
assert.equal(lifecycleRegion(deprecated, "gpt-4o-mini").classification, "fail");
assert.match(lifecycleRegion(deprecated, "gpt-4o-mini").summary, /is listed but retired \(retirement 2027-04-14\); its lifecycle status is Deprecated/);
assert.equal(checkOf(deprecated.regionalPlan, "centralus", "region.foundry-model.available").classification, "fail");
const retired = run(
  lifecycleVariant("retired", (model) => {
    model.lifecycleStatus = "GenerallyAvailable";
    for (const sku of model.skus) sku.deprecationDate = "2026-12-01T00:00:00+00:00";
  }),
  { regional: miniInput },
);
assert.equal(lifecycleRegion(retired, "gpt-4o-mini").classification, "fail");
assert.match(lifecycleRegion(retired, "gpt-4o-mini").summary, /retired \(retirement 2026-12-01\)/);

// A version that is not listed fails; the listed version matches.
const pinned = regionalInput({
  models: [{ model: "gpt-4o-mini", deploymentType: "DataZoneStandard", version: "2024-07-18" }],
});
assert.equal(lifecycleRegion(run(variant("pinned", (responses) => grantQuota(responses)), { regional: pinned }), "gpt-4o-mini").classification, "review");
const unknownVersion = regionalInput({
  models: [{ model: "gpt-4o-mini", deploymentType: "DataZoneStandard", version: "2099-01-01" }],
});
const unknownRun = run(variant("unknown-version", (responses) => grantQuota(responses)), { regional: unknownVersion });
assert.equal(lifecycleRegion(unknownRun, "gpt-4o-mini").classification, "fail");
assert.match(lifecycleRegion(unknownRun, "gpt-4o-mini").summary, /gpt-4o-mini 2099-01-01 with DataZoneStandard is unavailable/);

// 12. Two-tier vCPU quota: a deployment needs headroom in its VM family AND in Total Regional vCPUs ("cores"). The
// plan lists a deployment blocker when either is short and names the tier that binds (B3-1: planning goes on).
function setQuota(responses, family, regional) {
  for (const role of Object.keys(responses)) {
    for (const [key, rows] of Object.entries(responses[role])) {
      if (!key.startsWith("vm list-usage ")) continue;
      for (const row of rows) {
        if (row.name.value === "standardDDSv5Family") Object.assign(row, { limit: String(family), currentValue: 0 });
        if (row.name.value === "cores") Object.assign(row, { limit: String(regional), currentValue: 4 });
      }
    }
  }
}
// Family has 100 vCPUs free; the regional total has 10 - 4 = 6 free; 12 are required.
const regionalShort = run(variant("regional-short", (responses) => setQuota(responses, 100, 10)));
assert.deepEqual(section(regionalShort).details.centralus.vcpuQuota.families, [
  { family: "standardDDSv5Family", limit: 100, currentValue: 0, available: 100 },
]);
assert.deepEqual(section(regionalShort).details.centralus.vcpuQuota.regional, { limit: 10, currentValue: 4, available: 6 });
assert.equal(regionEvidence(regionalShort, "centralus").quota.available, 6);
assert.equal(regionEvidence(regionalShort, "centralus").quota.limitedBy, "Total Regional vCPUs");
assert.equal(regionalShort.regionalPlan.status, "review-required");
for (const region of ["eastus2", "centralus"]) {
  const quotaCheck = checkOf(regionalShort.regionalPlan, region, "quota.workload.headroom");
  assert.equal(quotaCheck.classification, "blocks-deploy");
  assert.match(quotaCheck.summary, /^Quota headroom is insufficient: 6 vCPUs available \(limited by Total Regional vCPUs\), 12 required\./);
}
// The reverse: the family is short (8 free) while the regional total has 96 free.
const familyShort = run(variant("family-short", (responses) => setQuota(responses, 8, 100)));
assert.equal(familyShort.regionalPlan.status, "review-required");
assert.match(
  checkOf(familyShort.regionalPlan, "centralus", "quota.workload.headroom").summary,
  /8 vCPUs available \(limited by standardDDSv5Family vCPUs\), 12 required/,
);
// B3-1: the shortfall blocks deployment, not planning: Central US stays selected and the plan lists the blocker.
assert.equal(familyShort.regionalPlan.selectedPrimary?.region, "centralus");
assert.deepEqual(
  familyShort.regionalPlan.deploymentBlockers.map(({ region, id, limitedBy }) => [region, id, limitedBy]),
  [["centralus", "quota.workload.headroom", "standardDDSv5Family vCPUs"]],
);
// B3-21: an exact fit (12 of 12) for AKS is a review item, not a pass: upgrades add surge nodes.
const exactFit = run(variant("exact-fit", (responses) => setQuota(responses, 12, 100)));
const exactCheck = checkOf(exactFit.regionalPlan, "centralus", "quota.workload.headroom");
assert.equal(exactCheck.classification, "review");
assert.match(exactCheck.summary, /exact fit: 12 vCPUs available \(limited by standardDDSv5Family vCPUs\), 12 required\. AKS upgrades add surge nodes/);
assert.equal(exactFit.regionalPlan.status, "review-required");
assert.ok(exactFit.regionalPlan.reviewItems.some(({ id, region }) => id === "quota.workload.headroom" && region === "centralus"));
// B3-20: the summary shows both quota tiers, including Total Regional vCPUs.
const exactSummary = redactedSummary(exactFit.document).environments.prod.regions.find(({ region }) => region === "centralus");
assert.deepEqual(exactSummary.vcpuQuota.totalRegional, { limit: 100, used: 4, available: 96 });
assert.deepEqual(exactSummary.vcpuQuota.families, [{ family: "standardDDSv5Family", limit: 12, used: 0, available: 12 }]);
// Both have headroom: the check passes.
const bothFine = run(variant("both-fine", (responses) => setQuota(responses, 100, 100)));
assert.equal(checkOf(bothFine.regionalPlan, "centralus", "quota.workload.headroom").classification, "pass");
// A missing regional row leaves headroom unknown, never assumed.
const noRegionalRow = run(
  variant("no-regional-row", (responses) => {
    setQuota(responses, 100, 100);
    for (const role of Object.keys(responses)) {
      for (const key of Object.keys(responses[role])) {
        if (key.startsWith("vm list-usage ")) responses[role][key] = responses[role][key].filter((row) => row.name.value !== "cores");
      }
    }
  }),
);
assert.equal(regionEvidence(noRegionalRow, "centralus").quota.available, null);
assert.notEqual(checkOf(noRegionalRow.regionalPlan, "centralus", "quota.workload.headroom").classification, "pass");

rmSync(scratch, { recursive: true, force: true });
console.log("Startup regional evidence collector tests passed.");
