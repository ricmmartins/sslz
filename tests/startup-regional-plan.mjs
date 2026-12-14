#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { planRegions } from "../scripts/startup-regional-plan.mjs";
import { planWorkload } from "../scripts/startup-workload-plan.mjs";
import { validateDocument } from "../scripts/validate-agent-contracts.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const script = resolve(root, "scripts/startup-regional-plan.mjs");
const fixtureDirectory = resolve(root, "tests/fixtures/regional-planner");
const inputSchema = JSON.parse(
  readFileSync(
    resolve(root, "agent/schemas/regional-planning-input.schema.json"),
    "utf8",
  ),
);
const planSchema = JSON.parse(
  readFileSync(
    resolve(root, "agent/schemas/regional-capacity-plan.schema.json"),
    "utf8",
  ),
);
const catalog = JSON.parse(
  readFileSync(resolve(root, "agent/checks/check-catalog.json"), "utf8"),
);
const baseInput = JSON.parse(
  readFileSync(
    resolve(root, "agent/examples/regional-planning-input.json"),
    "utf8",
  ),
);
const catalogIds = new Set(catalog.checks.map((item) => item.id));

function merge(base, overrides) {
  if (
    !base ||
    !overrides ||
    typeof base !== "object" ||
    typeof overrides !== "object" ||
    Array.isArray(base) ||
    Array.isArray(overrides)
  ) {
    return structuredClone(overrides);
  }

  const result = structuredClone(base);
  for (const [key, value] of Object.entries(overrides)) {
    result[key] =
      key in result && value && typeof value === "object" && !Array.isArray(value)
        ? merge(result[key], value)
        : structuredClone(value);
  }
  return result;
}

function fixtureInput(fixture) {
  const input = structuredClone(baseInput);
  input.startupInput = merge(input.startupInput, fixture.startupOverrides ?? {});
  input.workloadPlan = planWorkload(input.startupInput);
  input.regionalRequirements = merge(
    input.regionalRequirements,
    fixture.requirementOverrides ?? {},
  );
  input.evidence.regions = input.evidence.regions.map((evidence) =>
    merge(evidence, fixture.regionEvidenceOverrides?.[evidence.region] ?? {}),
  );
  return input;
}

function checkById(candidate, id) {
  return candidate.checks.find((item) => item.id === id);
}

function assertExpected(plan, expected, name) {
  assert.equal(plan.status, expected.status, name);
  if (expected.selectedPrimary !== undefined) {
    assert.equal(plan.selectedPrimary?.region ?? null, expected.selectedPrimary, name);
  }
  if (expected.primaryDisposition) {
    assert.equal(plan.rankedCandidates[0].disposition, expected.primaryDisposition, name);
  }
  if (expected.secondaryDisposition) {
    assert.equal(
      plan.secondaryCandidates[0].disposition,
      expected.secondaryDisposition,
      name,
    );
  }
  if (expected.secondaryRecommendation !== undefined) {
    assert.equal(
      plan.secondaryRecommendation?.region ?? null,
      expected.secondaryRecommendation,
      name,
    );
  }
  if (expected.failedCheck) {
    assert.equal(
      checkById(plan.rankedCandidates[0], expected.failedCheck).classification,
      "fail",
      name,
    );
  }
  if (expected.secondaryFailedCheck) {
    assert.equal(
      checkById(
        plan.secondaryCandidates[0],
        expected.secondaryFailedCheck,
      ).classification,
      "fail",
      name,
    );
  }
  if (expected.quotaClassification) {
    assert.equal(
      checkById(plan.rankedCandidates[0], "quota.workload.headroom")
        .classification,
      expected.quotaClassification,
      name,
    );
  }
  if (expected.capacityClassification) {
    assert.equal(
      checkById(plan.rankedCandidates[0], "capacity.workload.available")
        .classification,
      expected.capacityClassification,
      name,
    );
  }
  if (expected.overallFreshness) {
    assert.equal(plan.evidence.overallFreshness, expected.overallFreshness, name);
  }
  if (expected.rankedRegions) {
    assert.deepEqual(
      plan.rankedCandidates.map((candidate) => candidate.region),
      expected.rankedRegions,
      name,
    );
  }
}

const fixtureFiles = readdirSync(fixtureDirectory)
  .filter((name) => name.endsWith(".json"))
  .sort();

for (const fixtureFile of fixtureFiles) {
  const fixture = JSON.parse(
    readFileSync(resolve(fixtureDirectory, fixtureFile), "utf8"),
  );
  const input = fixtureInput(fixture);
  validateDocument(inputSchema, input);

  const first = planRegions(input);
  const second = planRegions(structuredClone(input));
  assert.deepEqual(second, first, `${fixture.name}: output must be deterministic`);
  validateDocument(planSchema, first);
  assertExpected(first, fixture.expected, fixture.name);
  assert.equal(first.profileVersion, input.workloadPlan.profileVersion);
  assert.deepEqual(first.workloadSelection, {
    computeProfile: input.workloadPlan.computeProfile,
    profileExtensions: input.workloadPlan.profileExtensions,
    aksIngress: input.workloadPlan.aksIngress,
  });
  assert.equal(first.iacGenerated, false);
  assert.equal(first.azureOperations, "none");
  assert.equal(first.executableRegionalMode, first.status === "ready" ? "single-region-ready" : null);
  for (const checkId of first.requiredChecks) {
    assert(catalogIds.has(checkId), `${fixture.name}: unknown check ${checkId}`);
  }
  for (const candidate of [
    ...first.rankedCandidates,
    ...first.secondaryCandidates,
  ]) {
    for (const item of candidate.checks) {
      assert(catalogIds.has(item.id), `${fixture.name}: unknown check ${item.id}`);
    }
  }

  const temporaryDirectory = mkdtempSync(join(tmpdir(), "sslz-regional-plan-"));
  const inputPath = join(temporaryDirectory, "input.json");
  writeFileSync(inputPath, `${JSON.stringify(input)}\n`);
  const before = readdirSync(temporaryDirectory).sort();
  const result = spawnSync(
    process.execPath,
    [script, "plan", "--input", inputPath, "--output", "json"],
    {
      cwd: temporaryDirectory,
      encoding: "utf8",
    },
  );
  const after = readdirSync(temporaryDirectory).sort();
  assert.deepEqual(after, before, `${fixture.name}: planner wrote a file`);
  assert.equal(
    result.status,
    first.status === "ready" ? 0 : 1,
    `${fixture.name}: unexpected exit status\n${result.stderr}`,
  );
  assert.deepEqual(JSON.parse(result.stdout), first, fixture.name);

  if (fixtureFile === "primary-secondary-parity.json") {
    const primaryChecks = first.selectedPrimary.checks
      .filter((item) => item.id !== "network.regional-address-space.non-overlapping")
      .map(({ id, classification }) => ({ id, classification }));
    const secondaryChecks = first.secondaryRecommendation.checks
      .filter((item) => item.id !== "network.regional-address-space.non-overlapping")
      .map(({ id, classification }) => ({ id, classification }));
    assert.deepEqual(
      secondaryChecks,
      primaryChecks,
      "Primary and secondary must receive identical selected-profile checks",
    );
    assert.equal(first.reviewOnly, true);
    assert.equal(first.executableRegionalMode, null);
  }
}

const basePlan = planRegions(baseInput);
assert.equal(basePlan.recoveryTargets.rtoMinutes, null);
assert.equal(basePlan.recoveryTargets.rpoMinutes, null);
assert(
  basePlan.unresolvedDecisions.some(
    (decision) => decision.id === "reliability.rto.required",
  ),
);
assert(
  basePlan.unresolvedDecisions.some(
    (decision) => decision.id === "reliability.rpo.required",
  ),
);
assert.deepEqual(basePlan.costAssumptions.secondaryBaseline, {
  minimum: 75,
  maximum: 180,
  assumptions: [
    "The estimate covers a reviewed secondary baseline only; workload usage, replication, and transfer are separate.",
  ],
});
assert(
  basePlan.selectedPrimary.alternateOptions.some(
    (option) =>
      option.type === "foundry-deployment" &&
      option.value === "gpt-4.1:DataZoneStandard",
  ),
);
assert.equal(
  basePlan.evidence.primaryPointInTimeCapacityAt,
  "2026-08-08T11:30:00Z",
);

const staleQuotaFailureInput = structuredClone(baseInput);
staleQuotaFailureInput.regionalRequirements.primaryCandidates = ["eastus2"];
staleQuotaFailureInput.regionalRequirements.secondaryCandidates = [];
staleQuotaFailureInput.evidence.regions = [
  merge(staleQuotaFailureInput.evidence.regions[0], {
    observedAt: "2026-08-06T11:00:00Z",
    quota: {
      required: 8,
      available: 2,
      unit: "vCPUs",
    },
  }),
];
const staleQuotaFailurePlan = planRegions(staleQuotaFailureInput);
assert(
  staleQuotaFailurePlan.requiredActions.some(
    (action) =>
      action.id === "quota.workload.headroom.resolve.eastus2" &&
      action.type === "support" &&
      action.summary.includes("stale evidence"),
  ),
  "A stale failing check must retain its specific remediation action",
);

// B7: empty or partial evidence is reported per item as blocked: missing evidence, never a planner failure.
const emptyEvidenceInput = structuredClone(baseInput);
emptyEvidenceInput.evidence.regions = [];
const emptyEvidencePlan = planRegions(emptyEvidenceInput);
validateDocument(planSchema, emptyEvidencePlan);
assert.equal(emptyEvidencePlan.status, "blocked");
assert.equal(emptyEvidencePlan.selectedPrimary, null);
for (const candidate of emptyEvidencePlan.rankedCandidates) {
  assert.equal(candidate.disposition, "unresolved");
  assert.equal(candidate.estimatedMonthlyCost, null);
  assert(candidate.missingEvidence.includes("quota"));
  assert(candidate.checks.every(({ summary }) => summary.startsWith("Blocked: missing evidence")));
}
assert(emptyEvidencePlan.requiredActions.some(({ id }) => id === "evidence.collect.eastus2"));

const partialEvidenceInput = structuredClone(baseInput);
partialEvidenceInput.evidence.regions = [
  {
    region: "eastus2",
    observedAt: baseInput.evidence.regions[0].observedAt,
    availableServices: baseInput.evidence.regions[0].availableServices,
    availabilityZonesSupported: true,
    quota: { required: null, available: 24, unit: "vCPUs" },
  },
];
validateDocument(inputSchema, partialEvidenceInput);
const partialEvidencePlan = planRegions(partialEvidenceInput);
validateDocument(planSchema, partialEvidencePlan);
const partialPrimary = partialEvidencePlan.rankedCandidates.find(({ region }) => region === "eastus2");
assert.equal(partialPrimary.disposition, "unresolved");
assert.equal(checkById(partialPrimary, "region.services.available").classification, "pass");
assert.equal(checkById(partialPrimary, "region.availability-zones.supported").classification, "pass");
for (const [id, classification, text] of [
  ["region.policy.allowed-locations", "unresolved", "Blocked: missing evidence: allowed-location policy."],
  ["region.data-residency.compatible", "unresolved", "Blocked: missing evidence: data-residency boundary."],
  // Review before deploy, never a blocker: quota with no required count, and unknown or absent capacity.
  ["quota.workload.headroom", "review", "Needs review before deploy: 24 vCPUs available; no required vCPUs count is known to compare."],
  ["capacity.workload.available", "review", "Needs review before deploy: point-in-time capacity is unknown. Quota and SKU listings do not guarantee capacity at deploy time."],
]) {
  assert.equal(checkById(partialPrimary, id).classification, classification, id);
  assert.equal(checkById(partialPrimary, id).summary, text, id);
}
assert.deepEqual(partialPrimary.missingEvidence, [
  "allowedByPolicy",
  "eligibleComputeSkus",
  "eligibleGpuSkus",
  "capacity",
  "residencyBoundaries",
  "proposedVnetCidr",
  "foundryDeployments",
  "latencyRank",
  "estimatedMonthlyCost",
]);
assert.equal(partialPrimary.proposedVnetCidr, "unresolved");
const unknownCapacity = planRegions(
  merge(baseInput, {}),
);
assert.equal(unknownCapacity.status, planRegions(baseInput).status, "Full evidence still plans as before.");
const capacityUnknownInput = structuredClone(baseInput);
capacityUnknownInput.evidence.regions[0].capacity.status = "unknown";
assert.match(
  checkById(
    planRegions(capacityUnknownInput).rankedCandidates.find(({ region }) => region === "eastus2"),
    "capacity.workload.available",
  ).summary,
  /Quota and SKU listings do not guarantee capacity at deploy time\./,
);

// B6: several Foundry models (chat plus embeddings), each checked separately.
const twoModelInput = structuredClone(baseInput);
twoModelInput.startupInput.workload.usesFoundryModels = true;
twoModelInput.startupInput.workload.managedModelFit = "yes";
twoModelInput.workloadPlan = planWorkload(twoModelInput.startupInput);
twoModelInput.regionalRequirements.foundry = [
  { model: "gpt-4.1", deploymentType: "GlobalStandard" },
  { model: "text-embedding-3-small", deploymentType: "GlobalStandard" },
];
for (const region of twoModelInput.evidence.regions) {
  region.foundryDeployments = [
    { model: "gpt-4.1", deploymentType: "GlobalStandard", available: true },
    ...(region.region === "eastus2"
      ? [{ model: "text-embedding-3-small", deploymentType: "GlobalStandard", available: true }]
      : []),
  ];
}
validateDocument(inputSchema, twoModelInput);
const twoModelPlan = planRegions(twoModelInput);
validateDocument(planSchema, twoModelPlan);
const twoModelEast = twoModelPlan.rankedCandidates.find(({ region }) => region === "eastus2");
const twoModelCentral = twoModelPlan.rankedCandidates.find(({ region }) => region === "centralus");
assert.equal(checkById(twoModelEast, "region.foundry-model.available").classification, "pass");
assert.deepEqual(
  twoModelEast.foundryModelChecks.map(({ model, classification }) => [model, classification]),
  [["gpt-4.1", "pass"], ["text-embedding-3-small", "pass"]],
);
assert.equal(checkById(twoModelCentral, "region.foundry-model.available").classification, "fail");
assert.deepEqual(
  twoModelCentral.foundryModelChecks.map(({ model, classification }) => [model, classification]),
  [["gpt-4.1", "pass"], ["text-embedding-3-small", "fail"]],
);
assert.match(
  checkById(twoModelCentral, "region.foundry-model.available").summary,
  /gpt-4\.1 with GlobalStandard is available\. text-embedding-3-small with GlobalStandard has no availability evidence in this region\./,
);
assert.equal(twoModelCentral.disposition, "rejected");
const singleObjectInput = structuredClone(twoModelInput);
singleObjectInput.regionalRequirements.foundry = { model: "gpt-4.1", deploymentType: "GlobalStandard" };
assert.equal(
  checkById(
    planRegions(singleObjectInput).rankedCandidates.find(({ region }) => region === "centralus"),
    "region.foundry-model.available",
  ).classification,
  "pass",
  "A single model object is still accepted.",
);
assert.throws(
  () => validateDocument(inputSchema, { ...twoModelInput, regionalRequirements: { ...twoModelInput.regionalRequirements, foundry: [] } }),
  /oneOf/,
);

// C3: evidence observed after planningAt is current; only evidence older than maxEvidenceAgeHours is stale.
function withObservedAt(input, observedAt) {
  const copy = structuredClone(input);
  for (const evidence of copy.evidence.regions) {
    evidence.observedAt = observedAt;
    if (evidence.capacity) evidence.capacity.observedAt = observedAt;
  }
  return copy;
}
const planningTime = Date.parse(baseInput.planningAt);
const hours = (count) => new Date(planningTime + count * 60 * 60 * 1000).toISOString();
const freshnessOf = (plan) => [...new Set(plan.rankedCandidates.flatMap(({ checks }) => checks.map(({ freshness }) => freshness)))]
  .filter((value) => value !== "not-applicable");
const afterPlanning = planRegions(withObservedAt(baseInput, hours(0.25)));
assert.deepEqual(freshnessOf(afterPlanning), ["current"], "Collected 15 minutes after planningAt: current.");
assert.equal(afterPlanning.status, basePlan.status);
assert.deepEqual(freshnessOf(planRegions(withObservedAt(baseInput, hours(-baseInput.maxEvidenceAgeHours)))), ["current"]);
const tooOld = planRegions(withObservedAt(baseInput, hours(-baseInput.maxEvidenceAgeHours - 1)));
assert.deepEqual(freshnessOf(tooOld), ["stale"], "Older than the window: stale.");
assert.notEqual(tooOld.status, "ready");

// B3-1: a quota shortfall blocks deployment, not planning. The region stays eligible, the plan is review-required
// and names the shortfall and the tier that binds; a missing capability still blocks planning.
const shortQuota = { quota: { required: 12, available: 0, unit: "vCPUs", limitedBy: "standardDDSv5Family vCPUs" } };
const quotaShortInput = fixtureInput({
  requirementOverrides: { primaryCandidates: ["eastus2", "centralus"], secondaryCandidates: [] },
  regionEvidenceOverrides: { eastus2: shortQuota, centralus: shortQuota },
});
const quotaShortPlan = planRegions(quotaShortInput);
validateDocument(planSchema, quotaShortPlan);
assert.equal(quotaShortPlan.status, "review-required");
assert.ok(quotaShortPlan.selectedPrimary, "A quota shortfall leaves a selected primary region.");
assert.equal(quotaShortPlan.selectedPrimary.disposition, "eligible");
assert.equal(checkById(quotaShortPlan.selectedPrimary, "quota.workload.headroom").classification, "blocks-deploy");
assert.match(
  checkById(quotaShortPlan.selectedPrimary, "quota.workload.headroom").summary,
  /^Quota headroom is insufficient: 0 vCPUs available \(limited by standardDDSv5Family vCPUs\), 12 required\. This blocks deployment, not planning/,
);
assert.deepEqual(quotaShortPlan.deploymentBlockers, [
  {
    region: quotaShortPlan.selectedPrimary.region,
    role: "primary",
    id: "quota.workload.headroom",
    summary: checkById(quotaShortPlan.selectedPrimary, "quota.workload.headroom").summary,
    limitedBy: "standardDDSv5Family vCPUs",
  },
]);
assert.ok(
  quotaShortPlan.requiredActions.some(
    ({ id, type }) => id === `quota.workload.headroom.resolve.${quotaShortPlan.selectedPrimary.region}` && type === "support",
  ),
  "The shortfall keeps its support action.",
);
assert.equal(basePlan.deploymentBlockers, undefined, "No blocker list without a shortfall.");
// Among eligible regions, one with quota is preferred over one that must wait for quota.
const oneShort = planRegions(
  fixtureInput({
    requirementOverrides: { primaryCandidates: ["eastus2", "centralus"], secondaryCandidates: [] },
    regionEvidenceOverrides: { eastus2: shortQuota },
  }),
);
assert.equal(oneShort.selectedPrimary.region, "centralus");
assert.equal(oneShort.deploymentBlockers, undefined);
// A recovery region with a quota shortfall stays the recommendation; its shortfall is a deployment blocker too.
const coolShort = planRegions(
  fixtureInput({
    startupOverrides: {
      reliability: { regionalMode: "cool-infrastructure", rtoMinutes: 240, rpoMinutes: 60, failoverOwnerConfirmed: true },
    },
    requirementOverrides: { primaryCandidates: ["eastus2"], secondaryCandidates: ["centralus"] },
    regionEvidenceOverrides: { eastus2: shortQuota, centralus: shortQuota },
  }),
);
validateDocument(planSchema, coolShort);
assert.equal(coolShort.status, "review-required");
assert.equal(coolShort.selectedPrimary?.region, "eastus2");
assert.equal(coolShort.secondaryRecommendation?.region, "centralus");
assert.deepEqual(
  coolShort.deploymentBlockers.map(({ region, role, limitedBy }) => [region, role, limitedBy]),
  [
    ["eastus2", "primary", "standardDDSv5Family vCPUs"],
    ["centralus", "secondary", "standardDDSv5Family vCPUs"],
  ],
);
// Capability gaps still block planning: a missing service, absent zones or an ineligible SKU reject the region.
for (const [label, gap] of [
  ["service", { availableServices: [] }],
  ["zones", { availabilityZonesSupported: false }],
]) {
  const gapPlan = planRegions(
    fixtureInput({
      requirementOverrides: { primaryCandidates: ["eastus2"], secondaryCandidates: [] },
      regionEvidenceOverrides: { eastus2: { ...gap, ...shortQuota } },
    }),
  );
  assert.equal(gapPlan.status, "blocked", `A ${label} gap blocks planning.`);
  assert.equal(gapPlan.selectedPrimary, null, `A ${label} gap selects no region.`);
}

// B3-21: an exact quota fit warns only for AKS (upgrade surge nodes); for Container Apps it passes.
const exactFit = planRegions(
  fixtureInput({
    requirementOverrides: { primaryCandidates: ["eastus2"], secondaryCandidates: [] },
    regionEvidenceOverrides: { eastus2: { quota: { required: 12, available: 12, unit: "vCPUs" } } },
  }),
);
assert.equal(exactFit.workloadSelection.computeProfile, "container-apps");
assert.equal(checkById(exactFit.selectedPrimary, "quota.workload.headroom").classification, "pass");

const source = readFileSync(script, "utf8");
assert.doesNotMatch(source, /node:(?:child_process|http|https)/);
assert.doesNotMatch(
  source,
  /\b(?:writeFile|appendFile|mkdir|rm|unlink|rename|copyFile)(?:Sync)?\b/,
);
assert.doesNotMatch(
  source,
  /(?:@azure|az\s+(?:account|provider|deployment|aks|role)|bicepparam|terraform)/i,
);

console.log("Startup regional planner fixture tests passed.");
