#!/usr/bin/env node

// B4: the read-only regional evidence collector, exercised against a mocked Azure CLI only.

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
const fullFixture = readJson("tests/fixtures/regional-evidence/full.json");
const scratch = mkdtempSync(join(tmpdir(), "sslz-regional-evidence-"));
const trace = join(scratch, "trace.txt");
const guid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const now = new Date("2026-12-13T10:00:00Z");
const planningAt = "2026-12-13T11:00:00Z";
const target = {
  SSLZ_PROD_SUBSCRIPTION_ID: fullFixture.subscriptionId,
  SSLZ_NONPROD_SUBSCRIPTION_ID: "33333333-3333-4333-8333-333333333333",
};

process.env.AZURE_CLI_PATH = process.execPath;
process.env.AZURE_CLI_PREFIX_ARGS = JSON.stringify([resolve(root, "tests/mock-az-regional.mjs")]);
process.env.AZ_TRACE_FILE = trace;

// An AKS + Foundry + PostgreSQL founder input, so every regional check is required.
function regionalInput() {
  const input = readJson("agent/examples/regional-planning-input.json");
  const workload = input.startupInput.workload;
  workload.requiresKubernetes = true;
  workload.kubernetesRequirements = ["operator"];
  workload.aksIngress = readJson("agent/examples/aks-ingress-public.json");
  workload.requiresRelationalDatabase = true;
  workload.usesFoundryModels = true;
  workload.managedModelFit = "yes";
  input.startupInput.reliability.rtoMinutes = 60;
  input.startupInput.reliability.rpoMinutes = 15;
  input.workloadPlan = planWorkload(input.startupInput);
  input.planningAt = planningAt;
  input.regionalRequirements.computeSku = "Standard_D4ds_v5";
  input.regionalRequirements.requiredVcpus = 8;
  input.regionalRequirements.foundry = [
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
  const fixture = structuredClone(fullFixture);
  change(fixture);
  const path = join(scratch, `${name}.json`);
  writeFileSync(path, JSON.stringify(fixture));
  return path;
}

function run(fixture, { regional = regionalInput(), postgresql = postgresqlInput(), environment = target } = {}) {
  process.env.AZ_FIXTURE = fixture;
  rmSync(trace, { force: true });
  const { document, reads } = collect({ regionalInput: regional, postgresqlInput: postgresql, environment, now });
  validateDocument(evidenceSchema, document);
  const regionalPlan = planRegions(regionalWithEvidence(regional, document));
  validateDocument(regionalPlanSchema, regionalPlan);
  const postgresqlPlan = planPostgresql(postgresqlWithEvidence(postgresql, document));
  validateDocument(postgresqlPlanSchema, postgresqlPlan);
  const traced = existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n") : [];
  return { document, reads, regionalPlan, postgresqlPlan, traced };
}

const candidate = (plan, region) => plan.rankedCandidates.find((item) => item.region === region);
const checkOf = (plan, region, id) => candidate(plan, region).checks.find((item) => item.id === id);
const pgCandidate = (plan, region) => plan.candidates.find((item) => item.region === region);
const allowlisted = (line) => Object.keys(READ_COMMANDS).some((command) => line.startsWith(`${command} `));

// 1. Full evidence.
const full = run("full.json");
assert.equal(full.document.collectedAt, now.toISOString());
assert.equal(
  full.document.pointInTimeNotice,
  "Point-in-time evidence: quota and SKU listings do not guarantee capacity at deploy time.",
);
assert.deepEqual(full.document.requirements.regions, ["eastus2", "centralus"]);
assert.equal(full.document.readErrors.length, 0);
assert.equal(full.reads, full.traced.length);
assert(full.traced.every(allowlisted), "Every traced call is an allowlisted read.");
assert.doesNotMatch(JSON.stringify(full.document), guid, "The evidence holds no identifiers.");
const east = full.document.regional.regions.find(({ region }) => region === "eastus2");
assert.deepEqual(east.eligibleComputeSkus, ["Standard_D4ds_v5"]);
assert.equal(east.availabilityZonesSupported, true);
assert.deepEqual(east.quota, { required: 8, available: 46, unit: "vCPUs" });
assert.deepEqual(east.capacity, { status: "unknown", observedAt: now.toISOString() });
assert.deepEqual(east.residencyBoundaries, ["United States", "UnitedStates"]);
assert.equal(east.availableServices.length, 5);
assert.deepEqual(full.document.details.eastus2.aksVersions, ["1.31", "1.32"]);
assert.deepEqual(
  full.document.details.eastus2.foundryQuota.map(({ model, available }) => [model, available]),
  [["gpt-4.1", 50], ["text-embedding-3-small", 140]],
);
assert.deepEqual(full.document.providers.map(({ registrationState }) => registrationState), Array(5).fill("Registered"));
for (const region of ["eastus2", "centralus"]) {
  for (const id of [
    "region.services.available",
    "region.availability-zones.supported",
    "region.skus.eligible",
    "quota.workload.headroom",
    "region.foundry-model.available",
    "region.data-residency.compatible",
  ]) {
    assert.equal(checkOf(full.regionalPlan, region, id).classification, "pass", `${region} ${id}`);
  }
  assert.equal(checkOf(full.regionalPlan, region, "capacity.workload.available").classification, "unresolved");
  assert.match(
    checkOf(full.regionalPlan, region, "capacity.workload.available").summary,
    /do not guarantee capacity at deploy time/,
  );
}
assert.equal(full.regionalPlan.status, "blocked", "Policy, VNet, latency and cost are never collected.");
assert(candidate(full.regionalPlan, "eastus2").missingEvidence.includes("allowedByPolicy"));
const pgEast = pgCandidate(full.postgresqlPlan, "eastus2");
assert.equal(pgEast.disposition, "unresolved");
assert.deepEqual(pgEast.evidence.zoneSupport, { available: true, zones: ["1", "2", "3"] });
assert(pgEast.reasons.some(({ code }) => code === "postgresql.version.minor-unobserved"));
assert(!pgEast.reasons.some(({ classification }) => classification === "fail"));
const fullSummary = redactedSummary(full.document);
assert.equal(fullSummary.redacted, true);
assert.doesNotMatch(JSON.stringify(fullSummary), guid);
assert.equal(fullSummary.regions[0].postgresql.zoneRedundantHa, true);

// 2. A restricted VM size: D4ds_v5 is not offered to this subscription in eastus2, and zones 1-2 are restricted in
// centralus, which leaves a single zone.
const restricted = run(
  variant("restricted", (fixture) => {
    fixture.regions.eastus2.vmSkus[0].restrictions = [
      {
        type: "Location",
        reasonCode: "NotAvailableForSubscription",
        restrictionInfo: { locations: ["eastus2"], zones: [] },
        values: ["eastus2"],
      },
    ];
    fixture.regions.centralus.vmSkus[0].restrictions = [
      {
        type: "Zone",
        reasonCode: "NotAvailableForSubscription",
        restrictionInfo: { locations: ["centralus"], zones: ["1", "2"] },
        values: ["centralus"],
      },
    ];
  }),
);
assert.equal(checkOf(restricted.regionalPlan, "eastus2", "region.skus.eligible").classification, "fail");
assert.equal(candidate(restricted.regionalPlan, "eastus2").disposition, "rejected");
assert.deepEqual(restricted.document.details.eastus2.vmSizes[0].reasons, [
  "restricted in this region (NotAvailableForSubscription)",
]);
assert.equal(checkOf(restricted.regionalPlan, "centralus", "region.skus.eligible").classification, "pass");
assert.equal(checkOf(restricted.regionalPlan, "centralus", "region.availability-zones.supported").classification, "fail");
assert.deepEqual(restricted.document.details.centralus.vmSizes[0].zones, ["3"]);

// 3. No quota: the VM family limit is zero in eastus2.
const noQuota = run(
  variant("no-quota", (fixture) => {
    fixture.regions.eastus2.vmUsage[1].limit = "0";
  }),
);
assert.equal(checkOf(noQuota.regionalPlan, "eastus2", "quota.workload.headroom").classification, "fail");
assert.match(checkOf(noQuota.regionalPlan, "eastus2", "quota.workload.headroom").summary, /0 vCPUs available, 8 required/);
assert.equal(checkOf(noQuota.regionalPlan, "centralus", "quota.workload.headroom").classification, "pass");
const noRequirement = regionalInput();
delete noRequirement.regionalRequirements.requiredVcpus;
assert.match(
  checkOf(run("full.json", { regional: noRequirement }).regionalPlan, "eastus2", "quota.workload.headroom").summary,
  /^Blocked: missing evidence: required vCPUs/,
);

// 4. A model missing in one region: the embeddings model is not offered in centralus.
const modelMissing = run(
  variant("model-missing", (fixture) => {
    fixture.regions.centralus.models = fixture.regions.centralus.models.filter(
      ({ model }) => model.name !== "text-embedding-3-small",
    );
  }),
);
assert.equal(checkOf(modelMissing.regionalPlan, "eastus2", "region.foundry-model.available").classification, "pass");
assert.equal(checkOf(modelMissing.regionalPlan, "centralus", "region.foundry-model.available").classification, "fail");
assert.deepEqual(
  candidate(modelMissing.regionalPlan, "centralus").foundryModelChecks.map(({ model, classification }) => [
    model,
    classification,
  ]),
  [
    ["gpt-4.1", "pass"],
    ["text-embedding-3-small", "fail"],
  ],
);
const modelNoQuota = run(
  variant("model-no-quota", (fixture) => {
    fixture.regions.eastus2.modelUsage[0].currentValue = 50;
  }),
);
assert.equal(checkOf(modelNoQuota.regionalPlan, "eastus2", "region.foundry-model.available").classification, "fail");
assert.match(
  checkOf(modelNoQuota.regionalPlan, "eastus2", "region.foundry-model.available").summary,
  /gpt-4\.1 with GlobalStandard is unavailable\./,
);

// 5. PostgreSQL HA not available: the selected SKU has no zone-redundant HA in centralus.
const noHa = run(
  variant("postgresql-no-ha", (fixture) => {
    const capability = fixture.regions.centralus.postgresSkus[0];
    capability.zoneRedundantHaSupported = false;
    capability.supportedFlexibleServerEditions[1].supportedServerSkus[0].supportedHaMode = ["SameZone"];
  }),
);
const pgCentral = pgCandidate(noHa.postgresqlPlan, "centralus");
assert.equal(pgCentral.disposition, "rejected");
assert(pgCentral.reasons.some(({ code }) => code === "postgresql.zone.unsupported"));
assert.equal(
  pgCentral.checks.find(({ id }) => id === "region.postgresql.recovery-supported").classification,
  "fail",
);
assert.deepEqual(noHa.document.details.centralus.postgresql.zones, []);
assert.equal(pgCandidate(noHa.postgresqlPlan, "eastus2").disposition, "unresolved");
assert.equal(redactedSummary(noHa.document).regions[1].postgresql.zoneRedundantHa, false);

// 6. Partial evidence: some reads fail. Each missing item is blocked: missing evidence; nothing fails or throws.
const partial = run(
  variant("partial", (fixture) => {
    fixture.errors = {
      "centralus:vm list-usage": "ERROR: (AuthorizationFailed) The client does not have authorization to perform action.",
      "cognitiveservices model list": "ERROR: (MissingSubscriptionRegistration) The subscription is not registered.",
      "eastus2:postgres flexible-server list-skus": "ERROR: Too Many Requests (429)",
    };
  }),
);
assert.deepEqual(
  partial.document.readErrors.map(({ region, item, code }) => [region, item, code]),
  [
    ["eastus2", "foundry-models", "azure.provider.not-registered"],
    ["eastus2", "postgresql-skus", "azure.request.throttled"],
    ["centralus", "vcpu-quota", "azure.read.permission-denied"],
    ["centralus", "foundry-models", "azure.provider.not-registered"],
  ],
);
assert.equal(checkOf(partial.regionalPlan, "centralus", "quota.workload.headroom").classification, "unresolved");
assert.equal(
  checkOf(partial.regionalPlan, "centralus", "quota.workload.headroom").summary,
  "Blocked: missing evidence: quota headroom.",
);
assert.equal(checkOf(partial.regionalPlan, "eastus2", "quota.workload.headroom").classification, "pass");
assert.equal(
  checkOf(partial.regionalPlan, "eastus2", "region.foundry-model.available").summary,
  "Blocked: missing evidence: Foundry model availability.",
);
assert.deepEqual(
  candidate(partial.regionalPlan, "eastus2").foundryModelChecks.map(({ classification }) => classification),
  ["unresolved", "unresolved"],
);
assert(pgCandidate(partial.postgresqlPlan, "eastus2").reasons.some(
  ({ code }) => code === "postgresql.evidence.missing.serviceavailability",
));
assert.equal(partial.postgresqlPlan.status, "blocked");
assert.deepEqual(redactedSummary(partial.document).regions[1].vcpuQuota, "missing evidence");

// Empty evidence also plans (B7), and a collector run with no input uses the documented defaults.
process.env.AZ_FIXTURE = "full.json";
const defaults = collect({ environment: target, now }).document;
assert.equal(defaults.requirements.regionsSource, "defaults");
assert.deepEqual(defaults.requirements.regions, ["eastus2", "centralus"]);
assert.equal(defaults.requirements.computeSku, "Standard_D4ds_v5");
assert(!defaults.readOnlyCommands.includes("cognitiveservices model list"), "No models selected, no model reads.");

// 7. The guard: no write command can be built, and only allowlisted reads ever reach the Azure CLI.
for (const command of Object.keys(READ_COMMANDS)) {
  assert(
    !command.split(" ").some((part) => WRITE_VERBS.has(part)),
    `${command} must not contain a write verb`,
  );
  assert(/(^| )(list|show|get-versions|list-locations|list-skus|list-usage)( |$)/.test(command), command);
}
const subscription = target.SSLZ_PROD_SUBSCRIPTION_ID;
for (const [command, parameters, flags] of [
  ["provider register", { "--namespace": "Microsoft.App" }],
  ["group create", { "--location": "eastus2" }],
  ["deployment sub create", {}],
  ["rest", {}],
  ["vm create", {}],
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
for (const scenario of [full, restricted, noQuota, modelMissing, noHa, partial]) {
  assert(scenario.traced.every(allowlisted));
  assert(scenario.traced.every((line) => !line.split(" ").some((part) => WRITE_VERBS.has(part))));
}

// CLI: target from SSLZ_* only, redacted summary by default, save only under .sslz/generated with mode 600.
function cli(args, environment) {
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
      AZ_FIXTURE: "full.json",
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

const inputPath = join(scratch, "regional-input.json");
writeFileSync(inputPath, JSON.stringify(regionalInput()));
const saveName = `tests-${process.pid}-regional-evidence`;
const savePath = `.sslz/generated/${saveName}/regional-evidence.json`;
try {
  const saved = cli(["collect", "--input", inputPath, "--save", savePath], target);
  assert.equal(saved.status, 0, saved.stderr);
  const summary = JSON.parse(saved.stdout);
  assert.equal(summary.redacted, true);
  assert.equal(summary.savedTo, savePath);
  assert.doesNotMatch(saved.stdout + saved.stderr, guid);
  assert.equal(statSync(resolve(root, savePath)).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(resolve(root, savePath), "utf8"), guid);

  const regionalCli = spawnSync(
    process.execPath,
    [resolve(root, "scripts/startup-regional-plan.mjs"), "plan", "--input", inputPath, "--evidence", resolve(root, savePath)],
    { encoding: "utf8" },
  );
  assert.equal(regionalCli.status, 1, regionalCli.stderr);
  assert.equal(JSON.parse(regionalCli.stdout).status, "blocked");
  const pgInputPath = join(scratch, "postgresql-input.json");
  writeFileSync(pgInputPath, JSON.stringify(postgresqlInput()));
  const pgCli = spawnSync(
    process.execPath,
    [resolve(root, "scripts/startup-postgresql-plan.mjs"), "plan", "--input", pgInputPath, "--evidence", resolve(root, savePath)],
    { encoding: "utf8" },
  );
  assert.equal(pgCli.status, 1, pgCli.stderr);
  assert.equal(JSON.parse(pgCli.stdout).status, "blocked");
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
writeFileSync(
  join(scratch, "signed-out.json"),
  JSON.stringify({ ...fullFixture, errors: Object.fromEntries(Object.keys(READ_COMMANDS).map((command) => [command, "ERROR: Please run 'az login' to setup account."])) }),
);
const allFailed = cli(["collect"], { ...target, AZ_FIXTURE: join(scratch, "signed-out.json") });
assert.equal(allFailed.status, 1, "Every read failed.");
assert(JSON.parse(allFailed.stdout).readErrors.every(({ code }) => code === "azure.signed-out"));

rmSync(scratch, { recursive: true, force: true });
console.log("Startup regional evidence collector tests passed.");
