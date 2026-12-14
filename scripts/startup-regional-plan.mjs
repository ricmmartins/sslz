#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateDocument } from "./validate-agent-contracts.mjs";
import { planSummary, savePlan } from "./startup-plan-output.mjs";
import { guardAgentOutput, rehydrate } from "./target-binding.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCHEMA_VERSION = "1.1.0";
const PLANNER_VERSION = "1.1.0";
const PROFILE_ORDER = [
  "container-apps",
  "aks",
  "postgresql",
  "foundry",
  "gpu",
];
const CHECK_IDS = {
  policy: "region.policy.allowed-locations",
  services: "region.services.available",
  zones: "region.availability-zones.supported",
  skus: "region.skus.eligible",
  quota: "quota.workload.headroom",
  capacity: "capacity.workload.available",
  foundry: "region.foundry-model.available",
  residency: "region.data-residency.compatible",
  addressSpace: "network.regional-address-space.non-overlapping",
};
const CHECK_ORDER = [
  CHECK_IDS.policy,
  CHECK_IDS.services,
  CHECK_IDS.zones,
  CHECK_IDS.skus,
  CHECK_IDS.quota,
  CHECK_IDS.capacity,
  CHECK_IDS.foundry,
  CHECK_IDS.residency,
  CHECK_IDS.addressSpace,
];

function load(relativePath) {
  return JSON.parse(readFileSync(resolve(root, relativePath), "utf8"));
}

const regionalInputSchema = load(
  "agent/schemas/regional-planning-input.schema.json",
);
const profiles = Object.fromEntries(
  PROFILE_ORDER.map((id) => [id, load(`agent/profiles/${id}.json`)]),
);

function unique(values) {
  return [...new Set(values)];
}

// C3 (Phase B2): evidence is current unless it was observed more than maxEvidenceAgeHours before planningAt.
// Evidence observed after planningAt is current: the collector runs after the input is written, so its timestamp
// is normally later than planningAt.
function evidenceFreshness(observedAt, input) {
  const observed = Date.parse(observedAt ?? "");
  if (!Number.isFinite(observed)) {
    return "unresolved";
  }
  const ageMilliseconds = Date.parse(input.planningAt) - observed;
  return ageMilliseconds > input.maxEvidenceAgeHours * 60 * 60 * 1000
    ? "stale"
    : "current";
}

function check(input, id, classification, observedAt, summary) {
  if (classification === "not-required") {
    return {
      id,
      classification,
      freshness: "not-applicable",
      evidenceTimestamp: null,
      summary,
    };
  }

  return {
    id,
    classification,
    freshness: evidenceFreshness(observedAt, input),
    evidenceTimestamp: observedAt ?? null,
    summary,
  };
}

function classificationFromBoolean(value) {
  if (value === null || value === undefined) {
    return "unresolved";
  }
  return value ? "pass" : "fail";
}

function parseIpv4Cidr(cidr) {
  const [address, prefixText] = cidr.split("/");
  const octets = address.split(".").map(Number);
  const prefix = Number(prefixText);
  if (
    octets.length !== 4 ||
    octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255) ||
    !Number.isInteger(prefix) ||
    prefix < 0 ||
    prefix > 32
  ) {
    return null;
  }

  const numericAddress = octets.reduce(
    (value, octet) => value * 256 + octet,
    0,
  );
  const blockSize = 2 ** (32 - prefix);
  const start = Math.floor(numericAddress / blockSize) * blockSize;
  return { start, end: start + blockSize - 1 };
}

function cidrsOverlap(first, second) {
  const firstRange = parseIpv4Cidr(first);
  const secondRange = parseIpv4Cidr(second);
  if (!firstRange || !secondRange) {
    return null;
  }
  return (
    firstRange.start <= secondRange.end &&
    secondRange.start <= firstRange.end
  );
}

function selectedProfileDefinitions(workloadPlan) {
  const selectedIds = [
    workloadPlan.computeProfile,
    ...workloadPlan.profileExtensions,
  ].filter(Boolean);
  return selectedIds.map((id) => {
    if (!profiles[id]) {
      throw new Error(`Unsupported workload profile: ${id}`);
    }
    return profiles[id];
  });
}

function buildRequirements(input) {
  const selectedProfiles = selectedProfileDefinitions(input.workloadPlan);
  const regionalDefinitions = selectedProfiles.map(
    (profile) => profile.regionalRequirements,
  );
  const services = unique([
    ...regionalDefinitions.flatMap((definition) => definition.services),
    ...[...input.regionalRequirements.additionalRequiredServices].sort(),
  ]);

  return {
    services,
    requireAvailabilityZones:
      input.regionalRequirements.requireAvailabilityZones,
    requireComputeSku: regionalDefinitions.some(
      (definition) => definition.computeSkuEvidence,
    ),
    requireGpuSku: regionalDefinitions.some(
      (definition) => definition.gpuSkuEvidence,
    ),
    requireFoundry: regionalDefinitions.some(
      (definition) => definition.foundryDeploymentEvidence,
    ),
  };
}

// B7: evidence may be empty or partial. Every absent item is reported as "Blocked: missing evidence" on its own
// check instead of failing the whole plan, so the founder sees exactly what to collect or supply next.
const EVIDENCE_FIELDS = [
  "allowedByPolicy",
  "availableServices",
  "availabilityZonesSupported",
  "eligibleComputeSkus",
  "eligibleGpuSkus",
  "quota",
  "capacity",
  "residencyBoundaries",
  "proposedVnetCidr",
  "foundryDeployments",
  "latencyRank",
  "estimatedMonthlyCost",
];

function missingEvidenceCandidate(input, region, role, preferenceRank) {
  const checks = CHECK_ORDER.map((id) =>
    check(
      input,
      id,
      "unresolved",
      null,
      `Blocked: missing evidence: nothing was collected or supplied for ${region}.`,
    ),
  );
  return finalizeCandidate(
    {
      region,
      rank: 1,
      role,
      checks,
      alternateOptions: [],
      proposedVnetCidr: "unresolved",
      estimatedMonthlyCost: null,
      missingEvidence: [...EVIDENCE_FIELDS],
    },
    preferenceRank,
    0,
  );
}

const REVIEW_FIELDS = {
  latencyRank: {
    id: "review.latency-rank",
    summary: "Needs review before deploy: no latency rank was supplied; candidates are ordered by preference only.",
  },
  estimatedMonthlyCost: {
    id: "review.monthly-cost",
    summary: "Needs review before deploy: no monthly cost estimate was supplied for this region.",
  },
};

function missingCheck(input, id, evidence, label) {
  return check(input, id, "unresolved", evidence.observedAt, `Blocked: missing evidence: ${label}.`);
}

function skuCheck(input, evidence, requirements) {
  if (!requirements.requireComputeSku && !requirements.requireGpuSku) {
    return check(
      input,
      CHECK_IDS.skus,
      "not-required",
      null,
      "The selected profile does not require regional VM SKU evidence.",
    );
  }

  const missingSelections = [];
  const ineligibleSelections = [];
  if (requirements.requireComputeSku) {
    const computeSku = input.regionalRequirements.computeSku;
    if (!computeSku) {
      missingSelections.push("compute SKU");
    } else if (!evidence.eligibleComputeSkus) {
      return missingCheck(input, CHECK_IDS.skus, evidence, `eligibility of ${computeSku}`);
    } else if (!evidence.eligibleComputeSkus.includes(computeSku)) {
      ineligibleSelections.push(computeSku);
    }
  }
  if (requirements.requireGpuSku) {
    const gpuSku = input.regionalRequirements.gpuSku;
    if (!gpuSku) {
      missingSelections.push("GPU SKU");
    } else if (!evidence.eligibleGpuSkus) {
      return missingCheck(input, CHECK_IDS.skus, evidence, `eligibility of ${gpuSku}`);
    } else if (!evidence.eligibleGpuSkus.includes(gpuSku)) {
      ineligibleSelections.push(gpuSku);
    }
  }

  if (missingSelections.length > 0) {
    return check(
      input,
      CHECK_IDS.skus,
      "unresolved",
      evidence.observedAt,
      `No ${missingSelections.join(" or ")} was selected for eligibility evaluation.`,
    );
  }
  if (ineligibleSelections.length > 0) {
    return check(
      input,
      CHECK_IDS.skus,
      "fail",
      evidence.observedAt,
      `The selected SKU evidence is ineligible: ${ineligibleSelections.join(", ")}.`,
    );
  }
  return check(
    input,
    CHECK_IDS.skus,
    "pass",
    evidence.observedAt,
    "The selected compute and GPU SKUs are eligible.",
  );
}

function quotaCheck(input, evidence) {
  if (!evidence.quota) {
    return missingCheck(input, CHECK_IDS.quota, evidence, "quota headroom");
  }
  const { required, available, unit } = evidence.quota;
  // An assumption behind the required count (the default AKS node count) is repeated where the founder reads it.
  const assumed = (summary) => (evidence.quota.assumption ? `${summary} ${evidence.quota.assumption}.` : summary);
  // Quota blocks only when the required number is known; without it the headroom is a review item.
  if (required === null) {
    return check(
      input,
      CHECK_IDS.quota,
      "review",
      evidence.observedAt,
      available === null
        ? `Needs review before deploy: no required ${unit} count is known and available ${unit} were not observed.`
        : `Needs review before deploy: ${available} ${unit} available; no required ${unit} count is known to compare.`,
    );
  }
  if (available === null) {
    return missingCheck(input, CHECK_IDS.quota, evidence, `available ${unit}`);
  }
  // The collector's available headroom is the lower of the VM family and Total Regional vCPUs; name the one that binds.
  const tier = evidence.quota.limitedBy ? ` (limited by ${evidence.quota.limitedBy})` : "";
  // B3-1: a quota shortfall, in any tier and in a primary or recovery region, blocks deployment, not planning. The
  // region stays eligible so the plan and the IaC review can go ahead; the plan lists the shortfall as a deployment
  // blocker. Missing capability (services, zones, SKU) still rejects the region.
  if (available < required) {
    return check(
      input,
      CHECK_IDS.quota,
      "blocks-deploy",
      evidence.observedAt,
      assumed(
        `Quota headroom is insufficient: ${available} ${unit} available${tier}, ${required} required. ` +
          "This blocks deployment, not planning: request a quota increase and collect the evidence again before deploying.",
      ),
    );
  }
  // B3-21: an exact fit leaves no room for the surge nodes AKS adds during upgrades.
  if (available === required && input.workloadPlan.computeProfile === "aks") {
    return check(
      input,
      CHECK_IDS.quota,
      "review",
      evidence.observedAt,
      assumed(
        `Needs review before deploy: quota is an exact fit: ${available} ${unit} available${tier}, ${required} required. ` +
          "AKS upgrades add surge nodes (at least one by default), which need spare vCPUs; request more quota before the first upgrade.",
      ),
    );
  }
  return check(
    input,
    CHECK_IDS.quota,
    "pass",
    evidence.observedAt,
    assumed(`Quota headroom is sufficient: ${available} ${unit} available, ${required} required.`),
  );
}

// Capacity cannot be observed by any read-only call, so unknown or absent capacity is a review item before deploy,
// not a planning blocker. Reported unavailability still fails.
const CAPACITY_REVIEW =
  "Needs review before deploy: point-in-time capacity is unknown. Quota and SKU listings do not guarantee capacity at deploy time.";

function capacityCheck(input, evidence) {
  if (!evidence.capacity) {
    return check(input, CHECK_IDS.capacity, "review", evidence.observedAt, CAPACITY_REVIEW);
  }
  const classifications = {
    available: "pass",
    unavailable: "fail",
    unknown: "review",
  };
  const summaries = {
    available:
      "Point-in-time capacity evidence reports availability; this is not a reservation.",
    unavailable:
      "Point-in-time capacity evidence reports that the selected capacity is unavailable.",
    unknown: CAPACITY_REVIEW,
  };
  return check(
    input,
    CHECK_IDS.capacity,
    classifications[evidence.capacity.status],
    evidence.capacity.observedAt,
    summaries[evidence.capacity.status],
  );
}

// B6: regionalRequirements.foundry may list several models (for example a chat model and an embeddings model).
// Each one is checked separately; the region passes only when every selected model passes.
function selectedFoundryModels(input) {
  const selection = input.regionalRequirements.foundry;
  if (!selection) return [];
  return Array.isArray(selection) ? selection : [selection];
}

// C2 (Phase B2): a listed model is not "available" when its version is being retired. Deprecated, or a retirement
// date on or before planningAt, fails. Deprecating, or a retirement date before planningAt plus the planning horizon
// (regionalRequirements.planningHorizonMonths, default 12), is a review item that names the date: Azure stops
// offering a Deprecating version to subscriptions that have not deployed it.
const DEFAULT_PLANNING_HORIZON_MONTHS = 12;

function horizonEnd(input) {
  const end = new Date(Date.parse(input.planningAt));
  end.setUTCMonth(
    end.getUTCMonth() + (input.regionalRequirements.planningHorizonMonths ?? DEFAULT_PLANNING_HORIZON_MONTHS),
  );
  return end.getTime();
}

function lifecycleOf(deployment) {
  return String(deployment.lifecycleStatus ?? "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

function foundryModelCheck(input, evidence, selection) {
  const label = `${selection.model}${selection.version ? ` ${selection.version}` : ""} with ${selection.deploymentType}`;
  const deployment = evidence.foundryDeployments.find(
    (item) =>
      item.model === selection.model &&
      item.deploymentType === selection.deploymentType &&
      (!selection.version || !item.version || item.version.split(", ").includes(selection.version)),
  );
  if (!deployment) {
    return { ...selection, classification: "fail", summary: `${label} has no availability evidence in this region.` };
  }
  const lifecycle = {
    ...(deployment.version && !selection.version ? { version: deployment.version } : {}),
    ...(deployment.lifecycleStatus ? { lifecycleStatus: deployment.lifecycleStatus } : {}),
    ...(deployment.retirementDate ? { retirementDate: deployment.retirementDate } : {}),
  };
  const shown = `${selection.model}${deployment.version || selection.version ? ` ${selection.version ?? deployment.version}` : ""} with ${selection.deploymentType}`;
  const classification = classificationFromBoolean(deployment.available);
  if (classification !== "pass") {
    return {
      ...selection,
      ...lifecycle,
      classification,
      summary: classification === "fail" ? `${label} is unavailable.` : `${label} availability is unresolved.`,
    };
  }
  const statuses = lifecycleOf(deployment);
  const retires = deployment.retirementDate ? Date.parse(deployment.retirementDate) : null;
  const retiresText = deployment.retirementDate ? deployment.retirementDate.slice(0, 10) : null;
  if (statuses.includes("deprecated") || (retires !== null && retires <= Date.parse(input.planningAt))) {
    return {
      ...selection,
      ...lifecycle,
      classification: "fail",
      summary: `${shown} is listed but retired${retiresText ? ` (retirement ${retiresText})` : ""}${
        statuses.includes("deprecated") ? "; its lifecycle status is Deprecated" : ""
      }. Choose a supported version.`,
    };
  }
  const horizon = input.regionalRequirements.planningHorizonMonths ?? DEFAULT_PLANNING_HORIZON_MONTHS;
  if (statuses.includes("deprecating") || (retires !== null && retires < horizonEnd(input))) {
    return {
      ...selection,
      ...lifecycle,
      classification: "review",
      summary: `Needs review before deploy: ${shown} is listed${
        statuses.includes("deprecating") ? " but Deprecating, so subscriptions that have never deployed it may be refused" : ""
      }${retiresText ? `; it retires on ${retiresText}${retires < horizonEnd(input) ? `, within the ${horizon}-month planning horizon` : ""}` : ""}. Plan a successor model.`,
    };
  }
  return {
    ...selection,
    ...lifecycle,
    classification,
    summary: `${shown} is available${retiresText ? ` (retires ${retiresText})` : ""}.`,
  };
}

function foundryCheck(input, evidence, requirements) {
  if (!requirements.requireFoundry) {
    return {
      check: check(
        input,
        CHECK_IDS.foundry,
        "not-required",
        null,
        "The selected workload profile does not require Foundry deployment evidence.",
      ),
      models: [],
    };
  }

  const selections = selectedFoundryModels(input);
  if (selections.length === 0) {
    return {
      check: check(
        input,
        CHECK_IDS.foundry,
        "unresolved",
        evidence.observedAt,
        "The required Foundry model and deployment type were not selected.",
      ),
      models: [],
    };
  }
  if (!evidence.foundryDeployments) {
    return {
      check: missingCheck(input, CHECK_IDS.foundry, evidence, "Foundry model availability"),
      models: selections.map((selection) => ({
        ...selection,
        classification: "unresolved",
        summary: `Blocked: missing evidence: availability of ${selection.model} with ${selection.deploymentType}.`,
      })),
    };
  }

  const models = selections.map((selection) => foundryModelCheck(input, evidence, selection));
  const classification = models.some((item) => item.classification === "fail")
    ? "fail"
    : models.some((item) => item.classification === "unresolved")
      ? "unresolved"
      : models.some((item) => item.classification === "review")
        ? "review"
        : "pass";
  return {
    check: check(
      input,
      CHECK_IDS.foundry,
      classification,
      evidence.observedAt,
      models.map((item) => item.summary).join(" "),
    ),
    models,
  };
}

function addressSpaceCheck(input, evidence, role, primaryEvidence) {
  if (
    role === "primary" ||
    input.startupInput.reliability.regionalMode === "single-region-ready"
  ) {
    return check(
      input,
      CHECK_IDS.addressSpace,
      "not-required",
      null,
      "Cross-region address-space validation is not required for this candidate role and mode.",
    );
  }
  if (!primaryEvidence?.proposedVnetCidr) {
    return check(
      input,
      CHECK_IDS.addressSpace,
      "unresolved",
      evidence.observedAt,
      "A primary VNet proposal is required before secondary overlap can be evaluated.",
    );
  }
  if (!evidence.proposedVnetCidr) {
    return missingCheck(input, CHECK_IDS.addressSpace, evidence, "proposed VNet CIDR");
  }

  const overlap = cidrsOverlap(
    primaryEvidence.proposedVnetCidr,
    evidence.proposedVnetCidr,
  );
  if (overlap === null) {
    return check(
      input,
      CHECK_IDS.addressSpace,
      "unresolved",
      evidence.observedAt,
      "One or both proposed VNet CIDRs are invalid.",
    );
  }
  return check(
    input,
    CHECK_IDS.addressSpace,
    overlap ? "fail" : "pass",
    evidence.observedAt,
    overlap
      ? "The proposed secondary VNet overlaps the selected primary VNet."
      : "The proposed secondary VNet does not overlap the selected primary VNet.",
  );
}

function evaluateCandidate(
  input,
  evidence,
  region,
  role,
  preferenceRank,
  requirements,
  primaryEvidence,
) {
  if (!evidence) {
    return missingEvidenceCandidate(input, region, role, preferenceRank);
  }

  const missingEvidence = EVIDENCE_FIELDS.filter((field) => evidence[field] === undefined);
  const foundry = foundryCheck(input, evidence, requirements);
  const missingServices = evidence.availableServices
    ? requirements.services.filter((service) => !evidence.availableServices.includes(service))
    : null;
  const policyClassification = classificationFromBoolean(
    evidence.allowedByPolicy,
  );
  const zoneClassification = requirements.requireAvailabilityZones
    ? classificationFromBoolean(evidence.availabilityZonesSupported)
    : "not-required";
  const residencyBoundary = input.startupInput.reliability.dataResidency;
  const checks = [
    check(
      input,
      CHECK_IDS.policy,
      policyClassification,
      evidence.observedAt,
      policyClassification === "pass"
        ? "Allowed-location policy permits this region."
        : policyClassification === "fail"
          ? "Allowed-location policy rejects this region."
          : evidence.allowedByPolicy === undefined
            ? "Blocked: missing evidence: allowed-location policy."
            : "Allowed-location policy evidence is unresolved.",
    ),
    missingServices === null
      ? missingCheck(input, CHECK_IDS.services, evidence, "service availability")
      : check(
          input,
          CHECK_IDS.services,
          missingServices.length === 0 ? "pass" : "fail",
          evidence.observedAt,
          missingServices.length === 0
            ? "All selected-profile services are available."
            : `Required services are unavailable: ${missingServices.join(", ")}.`,
        ),
    check(
      input,
      CHECK_IDS.zones,
      zoneClassification,
      requirements.requireAvailabilityZones ? evidence.observedAt : null,
      !requirements.requireAvailabilityZones
        ? "Availability-zone support was not required."
        : zoneClassification === "pass"
          ? "Availability-zone support is present."
          : zoneClassification === "fail"
            ? "Availability-zone support is absent."
            : evidence.availabilityZonesSupported === undefined
              ? "Blocked: missing evidence: availability-zone support."
              : "Availability-zone support is unresolved.",
    ),
    skuCheck(input, evidence, requirements),
    quotaCheck(input, evidence),
    capacityCheck(input, evidence),
    foundry.check,
    !evidence.residencyBoundaries
      ? missingCheck(input, CHECK_IDS.residency, evidence, "data-residency boundary")
      : check(
          input,
          CHECK_IDS.residency,
          evidence.residencyBoundaries.includes(residencyBoundary) ? "pass" : "fail",
          evidence.observedAt,
          evidence.residencyBoundaries.includes(residencyBoundary)
            ? `The region is compatible with the ${residencyBoundary} data-residency boundary.`
            : `The region is not compatible with the ${residencyBoundary} data-residency boundary.`,
        ),
    addressSpaceCheck(input, evidence, role, primaryEvidence),
  ];
  const alternateOptions = (evidence.alternates ?? [])
    .filter((alternate) => alternate.available)
    .map(({ type, value }) => ({ type, value }))
    .sort((left, right) =>
      `${left.type}:${left.value}`.localeCompare(`${right.type}:${right.value}`),
    );

  return finalizeCandidate(
    {
      region,
      rank: 1,
      role,
      checks,
      alternateOptions,
      proposedVnetCidr: evidence.proposedVnetCidr ?? "unresolved",
      estimatedMonthlyCost: evidence.estimatedMonthlyCost ?? null,
      missingEvidence,
      ...(foundry.models.length ? { foundryModelChecks: foundry.models } : {}),
    },
    preferenceRank,
    evidence.latencyRank ?? 0,
  );
}

function finalizeCandidate(candidate, preferenceRank, latencyRank) {
  const failures = candidate.checks.filter(
    (item) => item.classification === "fail",
  ).length;
  const unresolved = candidate.checks.filter(
    (item) => item.classification === "unresolved",
  ).length;
  const stale = candidate.checks.filter(
    (item) => item.freshness === "stale",
  ).length;
  const deployBlockers = candidate.checks.filter(
    (item) => item.classification === "blocks-deploy",
  ).length;
  const disposition =
    failures > 0
      ? "rejected"
      : unresolved > 0 || stale > 0
        ? "unresolved"
        : "eligible";

  return {
    ...candidate,
    disposition,
    score: {
      failures,
      unresolved,
      stale,
      preferenceRank,
      latencyRank,
      deployBlockers,
    },
  };
}

function rankCandidates(candidates) {
  const dispositionRank = { eligible: 0, unresolved: 1, rejected: 2 };
  return [...candidates]
    .sort(
      (left, right) =>
        dispositionRank[left.disposition] - dispositionRank[right.disposition] ||
        left.score.failures - right.score.failures ||
        left.score.unresolved - right.score.unresolved ||
        left.score.stale - right.score.stale ||
        // B3-1: among eligible regions, prefer one that can be deployed without waiting for quota.
        (left.score.deployBlockers ?? 0) - (right.score.deployBlockers ?? 0) ||
        left.score.latencyRank - right.score.latencyRank ||
        (left.estimatedMonthlyCost ?? Infinity) - (right.estimatedMonthlyCost ?? Infinity) ||
        left.score.preferenceRank - right.score.preferenceRank ||
        left.region.localeCompare(right.region),
    )
    .map((candidate, index) => ({ ...candidate, rank: index + 1 }));
}

function requiredCheckIds(input, requirements) {
  const ids = [
    CHECK_IDS.policy,
    CHECK_IDS.services,
    CHECK_IDS.quota,
    CHECK_IDS.capacity,
    CHECK_IDS.residency,
  ];
  if (requirements.requireAvailabilityZones) {
    ids.push(CHECK_IDS.zones);
  }
  if (requirements.requireComputeSku || requirements.requireGpuSku) {
    ids.push(CHECK_IDS.skus);
  }
  if (requirements.requireFoundry) {
    ids.push(CHECK_IDS.foundry);
  }
  if (input.startupInput.reliability.regionalMode !== "single-region-ready") {
    ids.push(CHECK_IDS.addressSpace);
  }
  return ids;
}

function unresolvedDecisions(input) {
  const decisions = [];
  if (input.startupInput.reliability.rtoMinutes === null) {
    decisions.push({
      id: "reliability.rto.required",
      severity: "advisory",
      question: "What recovery time objective does the workload require?",
      reason: "The planner preserved the missing RTO and did not invent a default.",
    });
  }
  if (input.startupInput.reliability.rpoMinutes === null) {
    decisions.push({
      id: "reliability.rpo.required",
      severity: "advisory",
      question: "What recovery point objective does the workload require?",
      reason: "The planner preserved the missing RPO and did not invent a default.",
    });
  }
  if (input.startupInput.reliability.regionalMode !== "single-region-ready") {
    decisions.push({
      id: "regional.mode.review-required",
      severity: "blocking",
      question: "Has the Hot/Cool topology and service-specific recovery design been reviewed?",
      reason:
        "The first release can review cool or warm regional evidence but cannot mark that topology executable.",
    });
  }
  return decisions;
}

function actionForCheck(candidate, item) {
  const suffix = candidate.region;
  const actionTypes = {
    [CHECK_IDS.policy]: "manual",
    [CHECK_IDS.services]: "information",
    [CHECK_IDS.zones]: "information",
    [CHECK_IDS.skus]: "support",
    [CHECK_IDS.quota]: "support",
    [CHECK_IDS.capacity]: "information",
    [CHECK_IDS.foundry]: "information",
    [CHECK_IDS.residency]: "manual",
    [CHECK_IDS.addressSpace]: "manual",
  };
  if (item.classification === "fail") {
    return {
      id: `${item.id}.resolve.${suffix}`,
      type: actionTypes[item.id],
      region: candidate.region,
      summary:
        item.freshness === "stale"
          ? `Resolve ${item.id} and refresh its stale evidence before selecting ${candidate.region}.`
          : `Resolve ${item.id} before selecting ${candidate.region}.`,
    };
  }
  if (item.classification === "blocks-deploy") {
    return {
      id: `${item.id}.resolve.${suffix}`,
      type: actionTypes[item.id],
      region: candidate.region,
      summary:
        item.freshness === "stale"
          ? `Resolve ${item.id} in ${candidate.region} and refresh its stale evidence before deploying; planning and IaC generation can go ahead.`
          : `Resolve ${item.id} in ${candidate.region} before deploying; planning and IaC generation can go ahead.`,
    };
  }
  if (item.classification === "unresolved") {
    return {
      id: `evidence.collect.${suffix}`,
      type: "information",
      region: candidate.region,
      summary: `Collect unresolved ${item.id} evidence for ${candidate.region}.`,
    };
  }
  if (item.freshness === "stale") {
    return {
      id: `evidence.refresh.${suffix}`,
      type: "information",
      region: candidate.region,
      summary: `Refresh stale regional evidence for ${candidate.region}.`,
    };
  }
  return null;
}

function requiredActions(primaryCandidates, selectedPrimary, secondaryCandidates, mode) {
  const candidates = [];
  if (!selectedPrimary && primaryCandidates[0]) {
    candidates.push(primaryCandidates[0]);
  }
  if (mode !== "single-region-ready") {
    const selectedSecondary = secondaryCandidates.find(
      (candidate) => candidate.disposition === "eligible",
    );
    if (!selectedSecondary && secondaryCandidates[0]) {
      candidates.push(secondaryCandidates[0]);
    }
  }

  // B3-1: a selected region's deployment blockers also need an action, though they do not block selection.
  const selectedSecondary =
    mode !== "single-region-ready"
      ? secondaryCandidates.find((candidate) => candidate.disposition === "eligible")
      : null;
  for (const selected of [selectedPrimary, selectedSecondary]) {
    if (selected && !candidates.includes(selected)) {
      candidates.push({
        ...selected,
        checks: selected.checks.filter((item) => item.classification === "blocks-deploy"),
      });
    }
  }
  const actions = candidates.flatMap((candidate) =>
    candidate.checks
      .map((item) => actionForCheck(candidate, item))
      .filter(Boolean),
  );
  const seen = new Set();
  return actions.filter((action) => {
    if (seen.has(action.id)) {
      return false;
    }
    seen.add(action.id);
    return true;
  });
}

function overallFreshness(candidate) {
  if (!candidate) {
    return "unresolved";
  }
  if (
    candidate.checks.some(
      (item) =>
        item.freshness === "unresolved" ||
        item.classification === "unresolved",
    )
  ) {
    return "unresolved";
  }
  return candidate.checks.some((item) => item.freshness === "stale")
    ? "stale"
    : "current";
}

// Items that do not decide whether a region works but must be reviewed before deploy: unknown capacity, quota with no
// required count, and a missing latency rank or cost estimate. They never block the plan; a plan that has them is
// review-required, not ready, so deploy readiness still needs them resolved.
function planReviewItems(candidates) {
  return candidates.flatMap((candidate) => [
    ...candidate.checks
      .filter(({ classification }) => classification === "review")
      .map(({ id, summary }) => ({ region: candidate.region, role: candidate.role, id, summary })),
    ...(candidate.missingEvidence ?? [])
      .filter((field) => REVIEW_FIELDS[field])
      .map((field) => ({
        region: candidate.region,
        role: candidate.role,
        id: REVIEW_FIELDS[field].id,
        summary: REVIEW_FIELDS[field].summary,
      })),
  ]);
}

function planRegions(input) {
  validateDocument(regionalInputSchema, input);
  if (input.workloadPlan.status !== "ready") {
    throw new Error("Regional planning requires a ready workload profile plan.");
  }

  const evidenceByRegion = new Map();
  for (const evidence of input.evidence.regions) {
    if (evidenceByRegion.has(evidence.region)) {
      throw new Error(`Duplicate regional evidence: ${evidence.region}`);
    }
    evidenceByRegion.set(evidence.region, evidence);
  }

  const requirements = buildRequirements(input);
  const primaryCandidates = rankCandidates(
    input.regionalRequirements.primaryCandidates.map((region, index) =>
      evaluateCandidate(
        input,
        evidenceByRegion.get(region),
        region,
        "primary",
        index,
        requirements,
        null,
      ),
    ),
  );
  const selectedPrimary =
    primaryCandidates.find((candidate) => candidate.disposition === "eligible") ??
    null;
  const selectedPrimaryEvidence = selectedPrimary
    ? evidenceByRegion.get(selectedPrimary.region)
    : null;
  const secondaryCandidates = rankCandidates(
    input.regionalRequirements.secondaryCandidates
      .filter((region) => region !== selectedPrimary?.region)
      .map((region, index) =>
        evaluateCandidate(
          input,
          evidenceByRegion.get(region),
          region,
          "secondary",
          index,
          requirements,
          selectedPrimaryEvidence,
        ),
      ),
  );
  const secondaryRecommendation =
    secondaryCandidates.find(
      (candidate) => candidate.disposition === "eligible",
    ) ?? null;
  const requestedRegionalMode = input.startupInput.reliability.regionalMode;
  const reviewOnly = requestedRegionalMode !== "single-region-ready";
  const reviewItems = planReviewItems(
    [selectedPrimary, reviewOnly ? secondaryRecommendation : null].filter(Boolean),
  );
  // B3-1: deployment blockers of the selected regions (a quota shortfall) never block the plan; they make it
  // review-required, so deployment readiness still needs them cleared.
  const deploymentBlockers = [selectedPrimary, reviewOnly ? secondaryRecommendation : null]
    .filter(Boolean)
    .flatMap((candidate) =>
      candidate.checks
        .filter(({ classification }) => classification === "blocks-deploy")
        .map(({ id, summary }) => ({
          region: candidate.region,
          role: candidate.role,
          id,
          summary,
          limitedBy: evidenceByRegion.get(candidate.region)?.quota?.limitedBy ?? null,
        })),
    );
  const status = reviewOnly
    ? selectedPrimary && secondaryRecommendation
      ? "review-required"
      : "blocked"
    : selectedPrimary
      ? reviewItems.length > 0 || deploymentBlockers.length > 0
        ? "review-required"
        : "ready"
      : "blocked";
  const evidenceCandidate = selectedPrimary ?? primaryCandidates[0] ?? null;
  const evidenceRecord = evidenceCandidate
    ? evidenceByRegion.get(evidenceCandidate.region)
    : null;
  const secondaryBaseline = input.regionalRequirements.secondaryBaseline;

  return {
    schemaVersion: SCHEMA_VERSION,
    plannerVersion: PLANNER_VERSION,
    profileVersion: input.workloadPlan.profileVersion,
    workloadSelection: {
      computeProfile: input.workloadPlan.computeProfile,
      profileExtensions: [...input.workloadPlan.profileExtensions],
      aksIngress: structuredClone(input.workloadPlan.aksIngress),
    },
    status,
    requestedRegionalMode,
    executableRegionalMode: status === "ready" ? "single-region-ready" : null,
    reviewOnly,
    recoveryTargets: {
      rtoMinutes: input.startupInput.reliability.rtoMinutes,
      rpoMinutes: input.startupInput.reliability.rpoMinutes,
    },
    requiredChecks: requiredCheckIds(input, requirements),
    rankedCandidates: primaryCandidates,
    selectedPrimary,
    secondaryCandidates,
    secondaryRecommendation,
    evidence: {
      planningAt: input.planningAt,
      maxEvidenceAgeHours: input.maxEvidenceAgeHours,
      primaryPointInTimeCapacityAt:
        evidenceRecord?.capacity?.observedAt ?? null,
      overallFreshness: overallFreshness(evidenceCandidate),
    },
    costAssumptions: {
      currency: "USD",
      selectedPrimaryEstimate:
        selectedPrimary?.estimatedMonthlyCost ?? null,
      secondaryBaseline: {
        minimum: secondaryBaseline.minimum,
        maximum: secondaryBaseline.maximum,
        assumptions: secondaryBaseline.assumptions,
      },
    },
    requiredActions: requiredActions(
      primaryCandidates,
      selectedPrimary,
      secondaryCandidates,
      requestedRegionalMode,
    ),
    reviewItems,
    ...(deploymentBlockers.length > 0 ? { deploymentBlockers } : {}),
    unresolvedDecisions: unresolvedDecisions(input),
    iacGenerated: false,
    azureOperations: "none",
  };
}

function usage() {
  return [
    "Usage:",
    "  startup-regional-plan.mjs plan --input <path|-> [--evidence <regional-evidence.json> [--evidence-environment prod|nonprod|startup]]",
    "      [--save .sslz/generated/<name>/regional-plan-<environment>.json] [--output json]",
    "",
    "The planner evaluates supplied evidence only. It makes no Azure calls and generates no IaC.",
    "--evidence replaces the input's evidence with the regions collected by startup-regional-evidence.mjs.",
    "--save writes the full plan to that file and prints a short summary instead of the whole plan.",
    "Run it once per environment (prod and nonprod) to see both; prod is the default when the evidence has both.",
  ].join("\n");
}

function parseArguments(args) {
  if (args.includes("--help") || args.includes("-h")) {
    return { help: true };
  }
  if (args[0] !== "plan") {
    throw new Error("The only supported command is plan.");
  }

  let inputPath;
  let evidencePath;
  let evidenceEnvironment;
  let savePath;
  let output = "json";
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--save" && args[index + 1]) {
      savePath = args[index + 1];
      index += 1;
    } else if (argument === "--input") {
      inputPath = args[index + 1];
      index += 1;
    } else if (argument === "--evidence") {
      evidencePath = args[index + 1];
      index += 1;
    } else if (argument === "--evidence-environment") {
      evidenceEnvironment = args[index + 1];
      index += 1;
    } else if (argument === "--output") {
      output = args[index + 1];
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  if (!inputPath) {
    throw new Error("--input is required.");
  }
  if (output !== "json") {
    throw new Error("The only supported output is json.");
  }
  if (evidenceEnvironment && !["prod", "nonprod", "startup"].includes(evidenceEnvironment)) {
    throw new Error("--evidence-environment must be prod, nonprod or startup.");
  }
  return { help: false, inputPath, evidencePath, evidenceEnvironment, savePath };
}

// Replaces the input's evidence with the regions from a startup-regional-evidence.mjs document.
function collectedSection(collected, environment) {
  if (collected?.kind !== "sslz-regional-evidence" || typeof collected.environments !== "object") {
    throw new Error("--evidence must be a startup-regional-evidence.mjs output (kind sslz-regional-evidence).");
  }
  const name = environment ?? (collected.environments.prod ? "prod" : "startup");
  const section = collected.environments[name];
  if (!section) {
    throw new Error(`--evidence has no ${name} section. Sections: ${Object.keys(collected.environments).join(", ")}.`);
  }
  return section;
}

function withCollectedEvidence(input, collected, environment) {
  return { ...input, evidence: { regions: collectedSection(collected, environment).regional.regions } };
}

function main() {
  guardAgentOutput();
  try {
    const options = parseArguments(process.argv.slice(2));
    if (options.help) {
      process.stdout.write(`${usage()}\n`);
      return;
    }
    const source =
      options.inputPath === "-"
        ? readFileSync(0, "utf8")
        : readFileSync(resolve(process.cwd(), options.inputPath), "utf8");
    let input = rehydrate(JSON.parse(source));
    if (options.evidencePath) {
      input = withCollectedEvidence(
        input,
        rehydrate(JSON.parse(readFileSync(resolve(process.cwd(), options.evidencePath), "utf8"))),
        options.evidenceEnvironment,
      );
    }
    const plan = planRegions(input);
    const output = options.savePath ? planSummary("regional", plan, savePlan(options.savePath, plan)) : plan;
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    process.exitCode = plan.status === "ready" ? 0 : 1;
  } catch (error) {
    process.stderr.write(`Regional planning failed: ${error.message}\n`);
    process.exitCode = 2;
  }
}

export { collectedSection, planRegions, withCollectedEvidence };

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
