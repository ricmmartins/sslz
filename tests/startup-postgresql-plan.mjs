#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  POSTGRESQL_CHECK_IDS,
  POSTGRESQL_CHECK_ORDER,
  planPostgresql,
  postgresqlDecisionDigest,
  withCollectedEvidence,
} from "../scripts/startup-postgresql-plan.mjs";
import { validateDocument } from "../scripts/validate-agent-contracts.mjs";

const root = resolve(".");
const script = resolve(root, "scripts/startup-postgresql-plan.mjs");
const base = JSON.parse(
  readFileSync(
    resolve(root, "agent/examples/postgresql-regional-plan-input.json"),
    "utf8",
  ),
);
const scenarios = JSON.parse(
  readFileSync(
    resolve(root, "tests/fixtures/postgresql-planner/scenarios.json"),
    "utf8",
  ),
);
const outputSchema = JSON.parse(
  readFileSync(
    resolve(root, "agent/schemas/postgresql-regional-plan.schema.json"),
    "utf8",
  ),
);

function setPath(value, path, replacement) {
  const parts = path.split(".");
  const property = parts.pop();
  const parent = parts.reduce((current, part) => current[part], value);
  parent[property] = structuredClone(replacement);
}

function reasonCodes(plan) {
  return new Set(
    plan.candidates.flatMap((candidate) =>
      candidate.reasons.map((reason) => reason.code),
    ),
  );
}

function checkById(candidate, id) {
  return candidate.checks.find((item) => item.id === id);
}

function candidateByRegion(plan, region) {
  return plan.candidates.find((candidate) => candidate.region === region);
}

function planWith(...mutations) {
  const input = structuredClone(base);
  for (const [path, value] of mutations) {
    setPath(input, path, value);
  }
  return planPostgresql(input);
}

for (const scenario of scenarios) {
  const input = structuredClone(base);
  for (const [path, value] of scenario.mutations) {
    setPath(input, path, value);
  }
  const first = planPostgresql(input);
  const second = planPostgresql(structuredClone(input));
  assert.deepEqual(second, first, `${scenario.name}: result must be deterministic`);
  validateDocument(outputSchema, first);
  assert.equal(first.status, scenario.expectedStatus, scenario.name);
  assert.equal(first.selectedRegion, scenario.expectedRegion, scenario.name);
  for (const code of scenario.expectedCodes) {
    assert(reasonCodes(first).has(code), `${scenario.name}: missing ${code}`);
  }
  assert.equal(first.azureOperations, "none");
  assert.equal(first.deploymentBoundary, "planning-only");
  assert.equal(first.capacityReservationClaimed, false);
  assert.deepEqual(first.requiredChecks, POSTGRESQL_CHECK_ORDER);
  for (const candidate of first.candidates) {
    assert.deepEqual(
      candidate.checks.map(({ id }) => id),
      first.requiredChecks,
      `${scenario.name}: every required check must have a runtime result`,
    );
    assert.equal(
      new Set(candidate.checks.map(({ id }) => id)).size,
      first.requiredChecks.length,
      `${scenario.name}: runtime check IDs must be unique`,
    );
  }
}

const fallback = planPostgresql(base);
assert.equal(fallback.status, "fallback-required");
assert.deepEqual(fallback.fallback, {
  required: true,
  fromRegion: "eastus2",
  toRegion: "centralus",
  rationale: [
    "postgresql.edition.unsupported",
    "postgresql.version.unsupported",
  ],
  requiresNewPlanArtifactsManifestApproval: true,
});
assert.deepEqual(
  {
    deploymentBoundary: fallback.providerParameters.bicep.deploymentBoundary,
    location: fallback.providerParameters.bicep.location,
    tier: fallback.providerParameters.bicep.tier,
    sku: fallback.providerParameters.bicep.sku,
    engineMajorVersion:
      fallback.providerParameters.bicep.engineMajorVersion,
    engineMinorVersion:
      fallback.providerParameters.bicep.engineMinorVersion,
    extensions: fallback.providerParameters.bicep.extensions,
    zoneRedundant: fallback.providerParameters.bicep.zoneRedundant,
    evidenceDigest: fallback.providerParameters.bicep.evidenceDigest,
    capacityReservationClaimed:
      fallback.providerParameters.bicep.capacityReservationClaimed,
  },
  Object.fromEntries(
    Object.entries(fallback.providerParameters.terraform).map(([key, value]) => [
      key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase()),
      value,
    ]),
  ),
  "Bicep and Terraform planning parameters must be semantically equivalent",
);
assert.equal(
  fallback.decisionDigest,
  postgresqlDecisionDigest(
    Object.fromEntries(
      Object.entries(fallback).filter(([key]) => key !== "decisionDigest"),
    ),
  ),
);

const fallbackTarget = candidateByRegion(fallback, "eastus2");
const fallbackSelection = candidateByRegion(fallback, "centralus");
assert.equal(
  checkById(
    fallbackTarget,
    POSTGRESQL_CHECK_IDS.editionVersion,
  ).classification,
  "fail",
);
for (const id of POSTGRESQL_CHECK_ORDER.filter(
  (item) => item !== POSTGRESQL_CHECK_IDS.editionVersion,
)) {
  assert.equal(
    checkById(fallbackTarget, id).classification,
    "pass",
    `${id} should pass independently of the target edition/version failure`,
  );
}
assert(
  fallbackSelection.checks.every(
    ({ classification }) => classification === "pass",
  ),
  "The selected fallback must pass every required PostgreSQL runtime check",
);
const invalidRuntimeCheckId = structuredClone(fallback);
invalidRuntimeCheckId.candidates[0].checks[0].id =
  "region.postgresql.decorative-only";
assert.throws(
  () => validateDocument(outputSchema, invalidRuntimeCheckId),
  /unsupported value/,
  "The output schema must reject non-catalog runtime check IDs",
);

const extensionFailure = candidateByRegion(
  planWith(["evidence.1.supportedExtensions", ["pgcrypto"]]),
  "centralus",
);
assert.equal(
  checkById(
    extensionFailure,
    POSTGRESQL_CHECK_IDS.extensions,
  ).classification,
  "fail",
);

// B3-1: a quota shortfall blocks deployment, not selection: centralus stays eligible and selected, and the plan
// lists the shortfall as a deployment blocker.
const quotaShortPlan = planWith(["evidence.1.quota.status", "shortage"]);
const quotaFailure = candidateByRegion(quotaShortPlan, "centralus");
assert.equal(
  checkById(quotaFailure, POSTGRESQL_CHECK_IDS.quota).classification,
  "blocks-deploy",
);
assert.equal(quotaFailure.disposition, "eligible");
assert.equal(quotaShortPlan.selectedRegion, "centralus");
assert.deepEqual(
  quotaShortPlan.deploymentBlockers.map(({ region, code }) => [region, code]),
  [["centralus", "postgresql.quota.shortage"]],
);
assert.equal(planPostgresql(base).deploymentBlockers, undefined, "No blocker list without a shortfall.");
// A capability gap still rejects the region: an unsupported extension leaves centralus rejected.
assert.equal(candidateByRegion(planWith(["evidence.1.supportedExtensions", ["pgcrypto"]]), "centralus").disposition, "rejected");
const quotaUnknown = candidateByRegion(
  planWith(["evidence.1.quota.status", "unknown"]),
  "centralus",
);
assert.equal(
  checkById(quotaUnknown, POSTGRESQL_CHECK_IDS.quota).classification,
  "review",
);

const capacityFailure = candidateByRegion(
  planWith(["evidence.1.capacity.status", "unavailable"]),
  "centralus",
);
assert.equal(
  checkById(capacityFailure, POSTGRESQL_CHECK_IDS.capacity).classification,
  "fail",
);
const capacityUnknown = candidateByRegion(
  planWith(["evidence.1.capacity.status", "unknown"]),
  "centralus",
);
assert.equal(
  checkById(capacityUnknown, POSTGRESQL_CHECK_IDS.capacity).classification,
  "review",
);

const recoveryFailure = candidateByRegion(
  planWith(["evidence.1.zoneSupport.available", false]),
  "centralus",
);
assert.equal(
  checkById(recoveryFailure, POSTGRESQL_CHECK_IDS.recovery).classification,
  "fail",
);

const staleChecks = candidateByRegion(
  planWith(["evidence.1.source.observedAt", "2026-08-01T17:35:00Z"]),
  "centralus",
);
for (const id of POSTGRESQL_CHECK_ORDER.filter(
  (item) => item !== POSTGRESQL_CHECK_IDS.providerParity,
)) {
  assert.equal(checkById(staleChecks, id).freshness, "stale");
  assert.equal(checkById(staleChecks, id).classification, "unresolved");
}
assert.deepEqual(
  checkById(staleChecks, POSTGRESQL_CHECK_IDS.providerParity),
  {
    id: POSTGRESQL_CHECK_IDS.providerParity,
    classification: "pass",
    freshness: "not-applicable",
    evidenceTimestamp: null,
    summary:
      "Bicep and Terraform PostgreSQL planning parameters are semantically equivalent.",
  },
);

const ranking = structuredClone(base);
ranking.evidence[0] = structuredClone(ranking.evidence[1]);
ranking.evidence[0].region = "westus3";
ranking.evidence[0].preferenceRank = 2;
ranking.evidence[0].estimatedMonthlyCost = 620;
ranking.evidence[0].source.reference = "fixture.postgresql.westus3.valid";
ranking.allowedLocations.push("westus3");
const ranked = planPostgresql(ranking);
assert.deepEqual(
  ranked.candidates.filter((candidate) => candidate.disposition === "eligible")
    .map((candidate) => candidate.region),
  ["centralus", "westus3"],
  "Equal candidates must use region name as a stable final tie-breaker",
);

const temporaryDirectory = mkdtempSync(join(tmpdir(), "sslz-postgresql-plan-"));
const inputPath = join(temporaryDirectory, "input.json");
writeFileSync(inputPath, `${JSON.stringify(base)}\n`);
const before = readdirSync(temporaryDirectory).sort();
const result = spawnSync(
  process.execPath,
  [script, "plan", "--input", inputPath, "--output", "json"],
  { cwd: temporaryDirectory, encoding: "utf8" },
);
assert.equal(result.status, 1, result.stderr);
assert.deepEqual(readdirSync(temporaryDirectory).sort(), before);
assert.deepEqual(JSON.parse(result.stdout), fallback);

// B7: partial evidence, as the read-only collector produces it, is accepted and blocked per missing item.
const partialInput = structuredClone(base);
partialInput.evidence = [
  {
    region: "eastus2",
    preferenceRank: 1,
    serviceAvailability: "available",
    supportedEditions: [{ tier: "GeneralPurpose", sku: "Standard_D4ds_v5" }],
    supportedMajorVersions: [15, 16],
    zoneSupport: { available: true, zones: ["1", "2", "3"] },
    allowedByPolicy: true,
    residencyBoundaries: ["UnitedStates", "US"],
    source: base.evidence[0].source,
  },
  {
    region: "centralus",
    preferenceRank: 2,
    serviceAvailability: "available",
    supportedEditions: [{ tier: "GeneralPurpose", sku: "Standard_D4ds_v5" }],
    supportedMajorVersions: [16],
    zoneSupport: { available: false, zones: [] },
    source: base.evidence[0].source,
  },
];
const partialPlan = planPostgresql(partialInput);
validateDocument(outputSchema, partialPlan);
const partialTarget = partialPlan.candidates.find(({ region }) => region === "eastus2");
// Collected evidence alone (editions, major versions, zones, policy, residency) is usable: the region is eligible
// and every item that only needs review before deploy is listed, not blocking.
assert.equal(partialTarget.disposition, "eligible");
assert.equal(partialPlan.status, "ready");
assert.deepEqual(
  partialTarget.reasons.map(({ code, classification }) => [code, classification]),
  [
    ["postgresql.review.capacity", "review"],
    ["postgresql.review.estimatedmonthlycost", "review"],
    ["postgresql.review.quota", "review"],
    ["postgresql.review.recovery", "review"],
    ["postgresql.review.supportedextensions", "review"],
    ["postgresql.version.minor-unobserved", "review"],
  ],
);
assert(partialTarget.reasons.every(({ summary }) => summary.startsWith("Needs review before deploy")));
assert.deepEqual(
  partialPlan.reviewItems.map(({ code }) => code),
  partialTarget.reasons.map(({ code }) => code),
);
assert.deepEqual(
  partialTarget.checks.map(({ classification }) => classification),
  ["review", "review", "review", "review", "review", "pass"],
);
assert(!("reviewItems" in planPostgresql(base)), "Full evidence carries no review items.");
// A blocking item that is missing (here the allowed-location policy) still blocks.
const noPolicy = structuredClone(partialInput);
delete noPolicy.evidence[0].allowedByPolicy;
const noPolicyTarget = planPostgresql(noPolicy).candidates.find(({ region }) => region === "eastus2");
assert.equal(noPolicyTarget.disposition, "unresolved");
assert(noPolicyTarget.reasons.some(
  ({ code, classification }) => code === "postgresql.evidence.missing.allowedbypolicy" && classification === "unresolved",
));
assert.equal(partialTarget.evidence.supportedMajorVersions.length, 2);
// PostgreSQL HA (zone redundancy) not available: rejected, not merely unresolved.
const noHa = partialPlan.candidates.find(({ region }) => region === "centralus");
assert.equal(noHa.disposition, "rejected");
assert(noHa.reasons.some(({ code }) => code === "postgresql.zone.unsupported"));
assert.equal(
  noHa.checks.find(({ id }) => id === "region.postgresql.recovery-supported").classification,
  "fail",
);
const wrongMajor = structuredClone(partialInput);
wrongMajor.evidence[0].supportedMajorVersions = [14, 15];
assert(
  planPostgresql(wrongMajor).candidates
    .find(({ region }) => region === "eastus2")
    .reasons.some(({ code }) => code === "postgresql.version.unsupported"),
);

const source = readFileSync(script, "utf8");
assert.doesNotMatch(source, /node:(?:child_process|http|https)/);
assert.doesNotMatch(
  source,
  /\b(?:writeFile|appendFile|mkdir|rm|unlink|rename|copyFile)(?:Sync)?\b/,
);
assert.doesNotMatch(
  source,
  /(?:@azure|az\s+(?:account|provider|deployment)|terraform\s+(?:apply|plan)|provider\s+register)/i,
);
assert.doesNotMatch(JSON.stringify(fallback), /token|secret|password|credential/i);

// C3: an observation made after planningAt is current; only one older than maxEvidenceAgeHours, or expired, is stale.
function shiftedSources(hoursFromPlanning, validityHours = 24) {
  const input = structuredClone(base);
  const planning = Date.parse(input.planningAt);
  for (const evidence of input.evidence) {
    const observed = planning + hoursFromPlanning * 60 * 60 * 1000;
    evidence.source.observedAt = new Date(observed).toISOString();
    evidence.source.expiresAt = new Date(observed + validityHours * 60 * 60 * 1000).toISOString();
  }
  return input;
}
const staleCodes = (plan) =>
  plan.candidates.flatMap(({ reasons }) => reasons.map(({ code }) => code)).filter((code) => /stale|fresh/.test(code));
const collectedAfter = planPostgresql(shiftedSources(0.1));
assert.deepEqual(staleCodes(collectedAfter), [], "Observed 6 minutes after planningAt: current.");
assert.equal(collectedAfter.status, fallback.status);
assert.equal(collectedAfter.selectedRegion, fallback.selectedRegion);
assert.deepEqual(staleCodes(planPostgresql(shiftedSources(-base.maxEvidenceAgeHours, 48))), []);
const olderThanWindow = planPostgresql(shiftedSources(-base.maxEvidenceAgeHours - 1, 48));
assert(staleCodes(olderThanWindow).length > 0, "Older than the window: stale.");
assert.notEqual(olderThanWindow.status, fallback.status);
assert(staleCodes(planPostgresql(shiftedSources(-2, 1))).length > 0, "Expired before planningAt: stale.");

// C6: an input written before evidence is collected needs no placeholder evidence. The schema accepts an empty
// list, --evidence fills it, and planning with no evidence at all is refused with the way forward.
const inputSchemaForC6 = JSON.parse(readFileSync(resolve(root, "agent/schemas/postgresql-regional-plan-input.schema.json"), "utf8"));
const noEvidence = { ...structuredClone(base), evidence: [] };
validateDocument(inputSchemaForC6, noEvidence);
assert.throws(() => planPostgresql(noEvidence), /No PostgreSQL evidence: run with --evidence/);
const collectedExample = JSON.parse(readFileSync(resolve(root, "agent/examples/regional-evidence.json"), "utf8"));
const fromCollected = planPostgresql(withCollectedEvidence({ ...noEvidence, planningAt: collectedExample.collectedAt ?? noEvidence.planningAt }, collectedExample));
assert(fromCollected.candidates.length > 0, "Collected evidence replaces the empty list.");

console.log("PostgreSQL regional fallback fixture tests passed.");
