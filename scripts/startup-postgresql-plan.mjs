#!/usr/bin/env node

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateDocument } from "./validate-agent-contracts.mjs";
import { planSummary, savePlan } from "./startup-plan-output.mjs";
import { guardAgentOutput, rehydrate } from "./target-binding.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCHEMA_VERSION = "1.0.0";
const PLANNER_VERSION = "1.0.0";
const POSTGRESQL_CHECK_IDS = Object.freeze({
  editionVersion: "region.postgresql.edition-version-supported",
  extensions: "region.postgresql.extensions-supported",
  quota: "quota.postgresql.eligible",
  capacity: "capacity.postgresql.available",
  recovery: "region.postgresql.recovery-supported",
  providerParity: "workload.postgresql.provider-parity",
});
const POSTGRESQL_CHECK_ORDER = Object.freeze(Object.values(POSTGRESQL_CHECK_IDS));


const USAGE =
  "Usage: startup-postgresql-plan.mjs plan --input <path> [--evidence <regional-evidence.json> [--evidence-environment prod|nonprod|startup]] [--save .sslz/generated/<name>/postgresql-plan.json] [--output json]\n--save writes the full plan to that file and prints a short summary instead of the whole plan.";
function load(relativePath) {
  return JSON.parse(readFileSync(resolve(root, relativePath), "utf8"));
}

const inputSchema = load(
  "agent/schemas/postgresql-regional-plan-input.schema.json",
);
const outputSchema = load("agent/schemas/postgresql-regional-plan.schema.json");

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function digest(value) {
  return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}

// C3 (Phase B2): an observation is current unless it is older than maxEvidenceAgeHours at planningAt, or has
// expired by then. One observed after planningAt is current (the collector runs after the input is written).
function freshness(source, input) {
  const planningAt = Date.parse(input.planningAt);
  const observedAt = Date.parse(source.observedAt);
  const expiresAt = Date.parse(source.expiresAt);
  if (
    !Number.isFinite(planningAt) ||
    !Number.isFinite(observedAt) ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= planningAt ||
    expiresAt <= observedAt
  ) {
    return "stale";
  }
  return planningAt - observedAt <= input.maxEvidenceAgeHours * 60 * 60 * 1000
    ? "current"
    : "stale";
}

function addReason(reasons, code, classification, summary) {
  reasons.push({ code, classification, summary });
}

// B7: PostgreSQL evidence may be partial. Items that decide whether a region works (service, SKU, major version,
// zones, policy, residency) block as "Blocked: missing evidence" (unresolved). Items that only need review before
// deploy (extensions, recovery minimums, quota, capacity, cost, the exact minor version) are "Needs review before
// deploy" (review): they never block the plan, but the deploy-readiness gate still requires every check to pass.
const POSTGRESQL_EVIDENCE_LABELS = {
  serviceAvailability: "PostgreSQL Flexible Server availability",
  supportedEditions: "supported editions and SKUs",
  supportedVersions: "supported engine versions",
  zoneSupport: "zone and HA support",
  allowedByPolicy: "allowed-location policy",
  residencyBoundaries: "data-residency boundary",
};
const POSTGRESQL_REVIEW_LABELS = {
  supportedExtensions: "supported extensions",
  recovery: "recovery minimums (RTO/RPO)",
  quota: "quota",
  capacity: "point-in-time capacity (quota and SKU listings do not guarantee capacity at deploy time)",
  estimatedMonthlyCost: "estimated monthly cost",
};

function withoutUndefined(value) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

function versionState(evidence, requirements) {
  if (evidence.supportedVersions) {
    if (!exactVersionSupported(evidence, requirements)) return "unsupported";
    return minorChosen(requirements) ? "supported" : "major-only";
  }
  if (evidence.supportedMajorVersions) {
    return evidence.supportedMajorVersions.includes(requirements.engineVersion.major)
      ? "major-only"
      : "unsupported";
  }
  return "missing";
}

// B4-8: with no minor version chosen, only the major version can be checked.
const minorChosen = (requirements) => Number.isInteger(requirements.engineVersion.minor);

function exactVersionSupported(evidence, requirements) {
  if (!minorChosen(requirements)) {
    return evidence.supportedVersions.some(({ major }) => major === requirements.engineVersion.major);
  }
  return evidence.supportedVersions.some(
    (version) =>
      version.major === requirements.engineVersion.major &&
      version.minor === requirements.engineVersion.minor,
  );
}

function exactEditionSupported(evidence, requirements) {
  return evidence.supportedEditions.some(
    (edition) =>
      edition.tier === requirements.tier && edition.sku === requirements.sku,
  );
}

function runtimeCheck(id, classification, evidence, summary) {
  const evidenceTimestamp = evidence?.source.observedAt ?? null;
  const evidenceState = evidence?.freshness ?? "not-applicable";
  return {
    id,
    classification: evidenceState === "stale" ? "unresolved" : classification,
    freshness: evidenceState,
    evidenceTimestamp,
    summary:
      evidenceState === "stale"
        ? `${summary} The supporting evidence is stale or expired.`
        : summary,
  };
}

function normalizeTerraformParameters(parameters) {
  return Object.fromEntries(
    Object.entries(parameters).map(([key, value]) => [
      key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase()),
      value,
    ]),
  );
}

function providerParametersEquivalent(parameters) {
  return (
    canonicalJson(parameters.bicep) ===
    canonicalJson(normalizeTerraformParameters(parameters.terraform))
  );
}

function candidateChecks(input, evidence, evidenceFreshness, evidenceDigest) {
  const requirements = input.requirements;
  const checkEvidence = {
    source: evidence.source,
    freshness: evidenceFreshness,
  };
  const editionSupported = evidence.supportedEditions
    ? exactEditionSupported(evidence, requirements)
    : null;
  const version = versionState(evidence, requirements);
  const editionVersionClassification =
    editionSupported === false || version === "unsupported"
      ? "fail"
      : editionSupported === null || version === "missing"
        ? "unresolved"
        : version === "major-only"
          ? "review"
          : "pass";
  const missingExtensions = evidence.supportedExtensions
    ? requirements.extensions.filter(
        (extension) => !evidence.supportedExtensions.includes(extension),
      )
    : null;
  const quotaClassification = !evidence.quota
    ? "review"
    : evidence.quota.status === "unknown"
      ? "review"
      : evidence.quota.status === "shortage" ||
          evidence.quota.available < evidence.quota.required
        ? // B3-1: a quota shortfall blocks deployment, not selection or IaC generation.
          "blocks-deploy"
        : "pass";
  const capacityClassification = !evidence.capacity
    ? "review"
    : evidence.capacity.status === "unknown"
      ? "review"
      : evidence.capacity.status === "unavailable"
        ? "fail"
        : "pass";
  const zoneSupported = !requirements.zoneRedundant
    ? true
    : evidence.zoneSupport
      ? evidence.zoneSupport.available &&
        evidence.zoneSupport.zones.length >= requirements.minimumZones
      : null;
  const recoverySupported = evidence.recovery
    ? evidence.recovery.minimumRtoMinutes <= requirements.rtoMinutes &&
      evidence.recovery.minimumRpoMinutes <= requirements.rpoMinutes
    : null;
  const recoveryClassification =
    zoneSupported === false || recoverySupported === false
      ? "fail"
      : zoneSupported === null
        ? "unresolved"
        : recoverySupported === null
          ? "review"
          : "pass";
  const parameters = providerParameters(input, evidence.region, evidenceDigest);
  return [
    runtimeCheck(
      POSTGRESQL_CHECK_IDS.editionVersion,
      editionVersionClassification,
      checkEvidence,
      editionVersionClassification === "pass"
        ? "The exact PostgreSQL edition, tier, SKU, and engine version are supported."
        : editionVersionClassification === "fail"
          ? "The exact PostgreSQL edition, tier, SKU, or engine version is unsupported."
          : version === "major-only"
            ? "Needs review before deploy: the SKU listing shows the major version only, not the exact minor version."
            : "Blocked: missing evidence: supported editions, SKUs or engine versions.",
    ),
    runtimeCheck(
      POSTGRESQL_CHECK_IDS.extensions,
      missingExtensions === null ? "review" : missingExtensions.length === 0 ? "pass" : "fail",
      checkEvidence,
      missingExtensions === null
        ? "Needs review before deploy: supported extensions were not supplied."
        : missingExtensions.length === 0
          ? "Every required PostgreSQL extension is supported."
          : `Required extensions are unsupported: ${missingExtensions.join(", ")}.`,
    ),
    runtimeCheck(
      POSTGRESQL_CHECK_IDS.quota,
      quotaClassification,
      checkEvidence,
      quotaClassification === "pass"
        ? "Quota is eligible for the exact PostgreSQL selection."
        : quotaClassification === "blocks-deploy"
          ? "Quota is insufficient for the exact PostgreSQL selection. This blocks deployment, not planning: request a quota increase and collect the evidence again before deploying."
          : evidence.quota
            ? "Needs review before deploy: quota eligibility is unknown."
            : "Needs review before deploy: quota was not supplied.",
    ),
    runtimeCheck(
      POSTGRESQL_CHECK_IDS.capacity,
      capacityClassification,
      checkEvidence,
      capacityClassification === "pass"
        ? "Point-in-time capacity is available for the exact PostgreSQL selection."
        : capacityClassification === "fail"
          ? "Point-in-time capacity is unavailable for the exact PostgreSQL selection."
          : "Needs review before deploy: point-in-time capacity is unknown. SKU listings do not guarantee capacity at deploy time.",
    ),
    runtimeCheck(
      POSTGRESQL_CHECK_IDS.recovery,
      recoveryClassification,
      checkEvidence,
      recoveryClassification === "pass"
        ? "Zone support and observed recovery capabilities meet the RTO/RPO constraints."
        : recoveryClassification === "fail"
          ? "Zone support or observed recovery capabilities do not meet the constraints."
          : recoveryClassification === "review"
            ? "Needs review before deploy: recovery minimums (RTO/RPO) were not supplied; zone support meets the constraint."
            : "Blocked: missing evidence: zone and HA support.",
    ),
    runtimeCheck(
      POSTGRESQL_CHECK_IDS.providerParity,
      providerParametersEquivalent(parameters) ? "pass" : "fail",
      null,
      providerParametersEquivalent(parameters)
        ? "Bicep and Terraform PostgreSQL planning parameters are semantically equivalent."
        : "Bicep and Terraform PostgreSQL planning parameters diverge.",
    ),
  ];
}

function evaluateCandidate(input, evidence) {
  const reasons = [];
  const requirements = input.requirements;
  const evidenceFreshness = freshness(evidence.source, input);
  if (evidenceFreshness !== "current") {
    addReason(
      reasons,
      "postgresql.evidence.stale",
      "unresolved",
      "The PostgreSQL observation is stale or expired.",
    );
  }
  if (!input.allowedLocations.includes(evidence.region)) {
    addReason(
      reasons,
      "postgresql.policy.location-denied",
      "fail",
      "The candidate is outside the configured Allowed Locations set.",
    );
  }
  if (evidence.allowedByPolicy === false) {
    addReason(
      reasons,
      "postgresql.policy.denied",
      "fail",
      "Authoritative policy evidence denies PostgreSQL in this region.",
    );
  } else if (evidence.allowedByPolicy === null) {
    addReason(
      reasons,
      "postgresql.policy.unknown",
      "unresolved",
      "Policy eligibility is unknown.",
    );
  }
  for (const [field, label] of Object.entries(POSTGRESQL_EVIDENCE_LABELS)) {
    if (evidence[field] === undefined && !(field === "supportedVersions" && evidence.supportedMajorVersions)) {
      addReason(
        reasons,
        `postgresql.evidence.missing.${field.toLowerCase()}`,
        "unresolved",
        `Blocked: missing evidence: ${label}.`,
      );
    }
  }
  for (const [field, label] of Object.entries(POSTGRESQL_REVIEW_LABELS)) {
    if (evidence[field] === undefined) {
      addReason(
        reasons,
        `postgresql.review.${field.toLowerCase()}`,
        "review",
        `Needs review before deploy: ${label} not supplied.`,
      );
    }
  }
  if (
    evidence.residencyBoundaries &&
    !evidence.residencyBoundaries.includes(requirements.dataResidency)
  ) {
    addReason(
      reasons,
      "postgresql.residency.rejected",
      "fail",
      "The region does not satisfy the required data-residency boundary.",
    );
  }
  if (evidence.serviceAvailability === "unavailable") {
    addReason(
      reasons,
      "postgresql.service.unavailable",
      "fail",
      "PostgreSQL Flexible Server is unavailable in this region.",
    );
  } else if (evidence.serviceAvailability === "unknown") {
    addReason(
      reasons,
      "postgresql.service.unknown",
      "unresolved",
      "PostgreSQL Flexible Server availability is unknown.",
    );
  }
  if (evidence.supportedEditions && !exactEditionSupported(evidence, requirements)) {
    addReason(
      reasons,
      "postgresql.edition.unsupported",
      "fail",
      `The exact ${requirements.tier}/${requirements.sku} selection is unsupported.`,
    );
  }
  const version = versionState(evidence, requirements);
  if (version === "unsupported") {
    addReason(
      reasons,
      "postgresql.version.unsupported",
      "fail",
      minorChosen(requirements)
        ? `The exact PostgreSQL ${requirements.engineVersion.major}.${requirements.engineVersion.minor} version is unsupported.`
        : `PostgreSQL ${requirements.engineVersion.major} is unsupported.`,
    );
  } else if (version === "major-only") {
    addReason(
      reasons,
      "postgresql.version.minor-unobserved",
      "review",
      minorChosen(requirements)
        ? `Needs review before deploy: PostgreSQL ${requirements.engineVersion.major} is listed, but the exact minor version ${requirements.engineVersion.major}.${requirements.engineVersion.minor} is not observable from the SKU listing.`
        : `Needs review before deploy: PostgreSQL ${requirements.engineVersion.major} is listed; no minor version was chosen, so it is unknown until it is chosen at deployment.`,
    );
  }
  const missingExtensions = evidence.supportedExtensions
    ? requirements.extensions.filter(
        (extension) => !evidence.supportedExtensions.includes(extension),
      )
    : [];
  if (missingExtensions.length > 0) {
    addReason(
      reasons,
      "postgresql.extension.unsupported",
      "fail",
      `Required extensions are unsupported: ${missingExtensions.join(", ")}.`,
    );
  }
  if (
    requirements.zoneRedundant &&
    evidence.zoneSupport &&
    (!evidence.zoneSupport.available ||
      evidence.zoneSupport.zones.length < requirements.minimumZones)
  ) {
    addReason(
      reasons,
      "postgresql.zone.unsupported",
      "fail",
      "The required zone-redundant topology is unsupported.",
    );
  }
  if (
    evidence.recovery &&
    (evidence.recovery.minimumRtoMinutes > requirements.rtoMinutes ||
      evidence.recovery.minimumRpoMinutes > requirements.rpoMinutes)
  ) {
    addReason(
      reasons,
      "postgresql.recovery.unmet",
      "fail",
      "Observed PostgreSQL recovery capability does not meet the RTO/RPO constraints.",
    );
  }
  if (
    evidence.quota &&
    (evidence.quota.status === "shortage" ||
      evidence.quota.available < evidence.quota.required)
  ) {
    addReason(
      reasons,
      "postgresql.quota.shortage",
      "blocks-deploy",
      "Eligible quota is below the exact selected SKU requirement. This blocks deployment, not planning: request a quota increase before deploying.",
    );
  } else if (evidence.quota?.status === "unknown") {
    addReason(
      reasons,
      "postgresql.quota.unknown",
      "review",
      "Quota eligibility is unknown.",
    );
  }
  if (evidence.capacity?.status === "unavailable") {
    addReason(
      reasons,
      "postgresql.capacity.unavailable",
      "fail",
      "Point-in-time capacity for the exact selection is unavailable.",
    );
  } else if (evidence.capacity?.status === "unknown") {
    addReason(
      reasons,
      "postgresql.capacity.unknown",
      "review",
      "Needs review before deploy: point-in-time capacity is unknown. SKU listings do not guarantee capacity at deploy time.",
    );
  }
  if (
    evidence.estimatedMonthlyCost !== undefined &&
    evidence.estimatedMonthlyCost > requirements.monthlyCostCeiling
  ) {
    addReason(
      reasons,
      "postgresql.cost.ceiling-exceeded",
      "fail",
      "The point-in-time estimate exceeds the configured monthly cost ceiling.",
    );
  }

  const failures = reasons.filter((reason) => reason.classification === "fail");
  const unresolved = reasons.filter(
    (reason) => reason.classification === "unresolved",
  );
  const evidenceDigest = digest(evidence);
  const checks = candidateChecks(
    input,
    evidence,
    evidenceFreshness,
    evidenceDigest,
  );
  const blockingChecks = checks.filter(
    ({ classification }) => !["pass", "review", "blocks-deploy"].includes(classification),
  );
  const failedChecks = blockingChecks.filter(
    ({ classification }) => classification === "fail",
  );
  const eligible =
    failures.length === 0 &&
    unresolved.length === 0 &&
    blockingChecks.length === 0 &&
    evidenceFreshness === "current";
  return {
    region: evidence.region,
    preferenceRank: evidence.preferenceRank,
    disposition: eligible
      ? "eligible"
      : failures.length > 0 || failedChecks.length > 0
        ? "rejected"
        : "unresolved",
    reasons: reasons.sort((left, right) => left.code.localeCompare(right.code)),
    checks,
    evidenceDigest,
    evidence: withoutUndefined({
      serviceAvailability: evidence.serviceAvailability,
      supportedEditions: evidence.supportedEditions,
      supportedVersions: evidence.supportedVersions,
      supportedMajorVersions: evidence.supportedMajorVersions,
      supportedExtensions: evidence.supportedExtensions,
      zoneSupport: evidence.zoneSupport,
      quota: evidence.quota,
      capacity: evidence.capacity,
      allowedByPolicy: evidence.allowedByPolicy,
      residencyBoundaries: evidence.residencyBoundaries,
      recovery: evidence.recovery,
      estimatedMonthlyCost: evidence.estimatedMonthlyCost,
      source: evidence.source,
      freshness: evidenceFreshness,
    }),
    exactSelection: {
      tier: requirements.tier,
      sku: requirements.sku,
      engineVersion: requirements.engineVersion,
      extensions: [...requirements.extensions].sort(),
      zoneRedundant: requirements.zoneRedundant,
    },
    capacityReservationClaimed: false,
  };
}

function providerParameters(input, selectedRegion, selectedEvidenceDigest) {
  const common = {
    deploymentBoundary: "planning-only",
    location: selectedRegion,
    tier: input.requirements.tier,
    sku: input.requirements.sku,
    engineMajorVersion: input.requirements.engineVersion.major,
    engineMinorVersion: input.requirements.engineVersion.minor ?? null,
    extensions: [...input.requirements.extensions].sort(),
    zoneRedundant: input.requirements.zoneRedundant,
    evidenceDigest: selectedEvidenceDigest,
    capacityReservationClaimed: false,
  };
  return {
    bicep: common,
    terraform: Object.fromEntries(
      Object.entries(common).map(([key, value]) => [
        key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
        value,
      ]),
    ),
  };
}

function planPostgresql(input) {
  validateDocument(inputSchema, input);
  // C6 (Phase B2): an input may carry no evidence of its own when the planner reads collected evidence.
  if (input.evidence.length === 0) {
    throw new Error(
      "No PostgreSQL evidence: run with --evidence <saved regional evidence> or supply evidence entries in the input.",
    );
  }
  const candidates = input.evidence
    .map((item) => evaluateCandidate(input, item))
    .sort((left, right) => {
      const dispositionRank = { eligible: 0, unresolved: 1, rejected: 2 };
      return (
        dispositionRank[left.disposition] -
          dispositionRank[right.disposition] ||
        left.preferenceRank - right.preferenceRank ||
        (left.evidence.estimatedMonthlyCost ?? Infinity) -
          (right.evidence.estimatedMonthlyCost ?? Infinity) ||
        left.region.localeCompare(right.region)
      );
    });
  const target = candidates.find(
    (candidate) => candidate.region === input.targetRegion,
  );
  const selected =
    target?.disposition === "eligible"
      ? target
      : candidates.find(
          (candidate) =>
            candidate.disposition === "eligible" &&
            candidate.region !== input.targetRegion,
        ) ?? null;
  const status = !selected
    ? "blocked"
    : selected.region === input.targetRegion
      ? "ready"
      : "fallback-required";
  const fallback = {
    required: status === "fallback-required",
    fromRegion: input.targetRegion,
    toRegion: status === "fallback-required" ? selected.region : null,
    rationale:
      status === "fallback-required"
        ? target
          ? target.reasons.map((reason) => reason.code)
          : ["postgresql.target.evidence-missing"]
        : [],
    requiresNewPlanArtifactsManifestApproval: status === "fallback-required",
  };
  const plan = {
    schemaVersion: SCHEMA_VERSION,
    plannerVersion: PLANNER_VERSION,
    planId: input.planId,
    status,
    targetRegion: input.targetRegion,
    selectedRegion: selected?.region ?? null,
    requirements: {
      ...input.requirements,
      extensions: [...input.requirements.extensions].sort(),
    },
    requiredChecks: [...POSTGRESQL_CHECK_ORDER],
    candidates,
    fallback,
    selectedEvidenceDigest: selected?.evidenceDigest ?? null,
    providerParameters:
      selected === null
        ? null
        : providerParameters(input, selected.region, selected.evidenceDigest),
    deploymentBoundary: "planning-only",
    azureOperations: "none",
    capacityReservationClaimed: false,
    decisionDigest: "sha256:pending",
  };
  // Review items do not block selection; listed only when present so full-evidence decision digests are unchanged.
  const reviewItems = selected
    ? selected.reasons
        .filter(({ classification }) => classification === "review")
        .map(({ code, summary }) => ({ region: selected.region, code, summary }))
    : [];
  if (reviewItems.length > 0) plan.reviewItems = reviewItems;
  // B3-1: a quota shortfall in the selected region is listed for deployment; it never blocks selection.
  const deploymentBlockers = selected
    ? selected.reasons
        .filter(({ classification }) => classification === "blocks-deploy")
        .map(({ code, summary }) => ({ region: selected.region, code, summary }))
    : [];
  if (deploymentBlockers.length > 0) plan.deploymentBlockers = deploymentBlockers;
  plan.decisionDigest = digest(
    Object.fromEntries(
      Object.entries(plan).filter(([key]) => key !== "decisionDigest"),
    ),
  );
  validateDocument(outputSchema, plan);
  return plan;
}

function parseArguments(args) {
  if (args[0] !== "plan") {
    throw new Error(
      USAGE,
    );
  }
  let inputPath = null;
  let evidencePath = null;
  let evidenceEnvironment;
  let savePath = null;
  for (let index = 1; index < args.length; index += 1) {
    if (args[index] === "--save" && args[index + 1]) {
      savePath = args[index + 1];
      index += 1;
    } else if (args[index] === "--input") {
      inputPath = args[index + 1];
      index += 1;
    } else if (args[index] === "--evidence" && args[index + 1]) {
      evidencePath = args[index + 1];
      index += 1;
    } else if (
      args[index] === "--evidence-environment" &&
      ["prod", "nonprod", "startup"].includes(args[index + 1])
    ) {
      evidenceEnvironment = args[index + 1];
      index += 1;
    } else if (args[index] === "--output" && args[index + 1] === "json") {
      index += 1;
    } else {
      throw new Error(`Unsupported argument: ${args[index]}`);
    }
  }
  if (!inputPath) {
    throw new Error("--input is required.");
  }
  return { inputPath, evidencePath, evidenceEnvironment, savePath };
}

// Replaces the input's evidence with the PostgreSQL items from a startup-regional-evidence.mjs document.
function withCollectedEvidence(input, collected, environment) {
  if (collected?.kind !== "sslz-regional-evidence" || typeof collected.environments !== "object") {
    throw new Error("--evidence must be a startup-regional-evidence.mjs output (kind sslz-regional-evidence).");
  }
  const name = environment ?? (collected.environments.prod ? "prod" : "startup");
  const section = collected.environments[name];
  if (!section) {
    throw new Error(`--evidence has no ${name} section. Sections: ${Object.keys(collected.environments).join(", ")}.`);
  }
  if (section.postgresql.length === 0) {
    throw new Error("--evidence holds no PostgreSQL regions. Collect evidence for at least one candidate region.");
  }
  return { ...input, evidence: section.postgresql };
}

function main() {
  guardAgentOutput();
  // B3-10: --help prints the usage and exits 0.
  if (process.argv.slice(2).some((argument) => argument === "--help" || argument === "-h")) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  try {
    const { inputPath, evidencePath, evidenceEnvironment, savePath } = parseArguments(process.argv.slice(2));
    let input = rehydrate(JSON.parse(readFileSync(resolve(inputPath), "utf8")));
    if (evidencePath) {
      input = withCollectedEvidence(
        input,
        rehydrate(JSON.parse(readFileSync(resolve(evidencePath), "utf8"))),
        evidenceEnvironment,
      );
    }
    const plan = planPostgresql(input);
    const output = savePath ? planSummary("postgresql", plan, savePlan(savePath, plan)) : plan;
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    process.exitCode = plan.status === "ready" ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
}

export {
  POSTGRESQL_CHECK_IDS,
  POSTGRESQL_CHECK_ORDER,
  canonicalJson,
  digest as postgresqlDecisionDigest,
  planPostgresql,
  withCollectedEvidence,
};

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
