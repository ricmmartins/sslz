#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";
import { validateDocument } from "./validate-agent-contracts.mjs";
import { validateAksIngressDecision } from "./aks-ingress-contract.mjs";
import { planSummary, savePlan } from "./startup-plan-output.mjs";
import { guardAgentOutput, rehydrate } from "./target-binding.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PROFILE_VERSION = "1.0.0";
const SCHEMA_VERSION = "1.0.0";
const PROFILE_ORDER = [
  "container-apps",
  "aks",
  "postgresql",
  "foundry",
  "gpu",
];
const KUBERNETES_REQUIREMENT_ORDER = [
  "kubernetes-api",
  "operator",
  "specialized-networking",
  "custom-scheduler",
  "service-mesh",
  "ecosystem-component",
];

function load(relativePath) {
  return JSON.parse(readFileSync(resolve(root, relativePath), "utf8"));
}

const profiles = Object.fromEntries(
  PROFILE_ORDER.map((id) => [id, load(`agent/profiles/${id}.json`)]),
);
const startupInputSchema = load("agent/schemas/startup-input.schema.json");

function unique(values) {
  return [...new Set(values)];
}

// Each architecture trigger, with whether a recorded review (architecture.review, C4) can clear it. Reviewable
// triggers are design decisions a reviewer can accept for a startup workload. The others put the workload outside
// what the startup profiles represent and need graduation, so a review never clears them.
const ARCHITECTURE_TRIGGERS = [
  {
    id: "regulated-controls",
    applies: (architecture) => architecture.regulatedControlsBeyondBaseline,
    reason: "Regulated controls beyond the SSLZ baseline require architecture review.",
    reviewable: true,
  },
  {
    id: "active-active-writes",
    applies: (architecture) => architecture.activeActiveMultiRegionWrites,
    reason: "Active/active multi-region writes are outside the startup profiles.",
    reviewable: false,
  },
  {
    id: "multiple-production-workloads",
    applies: (architecture) => (architecture.independentProductionWorkloads ?? 1) > 1,
    reason: "More than one independent production workload exceeds the startup profile boundary.",
    reviewable: false,
  },
  {
    id: "five-or-more-subscriptions",
    applies: (architecture) => (architecture.subscriptionCount ?? 2) >= 5,
    reason: "Five or more subscriptions require graduation from the startup profile.",
    reviewable: false,
  },
  {
    id: "hybrid-connectivity",
    applies: (architecture) => architecture.hybridConnectivity,
    reason: "Hybrid connectivity requires architecture review.",
    reviewable: true,
  },
  {
    id: "centralized-egress-inspection",
    applies: (architecture) => architecture.centralizedEgressInspection,
    reason: "Centralized egress inspection requires architecture review.",
    reviewable: true,
  },
  {
    id: "automatic-failover-without-data-strategy",
    applies: (architecture) => architecture.automaticFailoverWithoutDataStrategy,
    reason: "Automatic failover without a tested data strategy is unsupported.",
    reviewable: false,
  },
  {
    id: "enterprise-shared-services",
    applies: (architecture) => architecture.dedicatedPlatformTeamSharedServices,
    reason: "Enterprise-wide shared services are outside the startup profiles.",
    reviewable: false,
  },
];

function architectureTriggers(input) {
  const architecture = input.architecture ?? {};
  const triggers = ARCHITECTURE_TRIGGERS.filter((trigger) => trigger.applies(architecture)).map(
    ({ id, reason, reviewable }) => ({ id, reason, reviewable }),
  );
  for (const requirement of [...(architecture.unsupportedRequirements ?? [])].sort()) {
    triggers.push({
      id: "unsupported-requirement",
      requirement,
      reason: `No startup profile covers this requirement: ${requirement}`,
      reviewable: true,
    });
  }
  return triggers;
}

function reviewDecisionFor(review, trigger) {
  return (review?.decisions ?? []).find(
    (decision) =>
      decision.trigger === trigger.id &&
      (trigger.id !== "unsupported-requirement" || decision.requirement === trigger.requirement),
  );
}

// The triggers a recorded review does not clear, with the reason a founder sees.
function unreviewedTriggers(input, triggers) {
  const review = input.architecture?.review;
  return triggers
    .filter((trigger) => !trigger.reviewable || !reviewDecisionFor(review, trigger))
    .map((trigger) =>
      !trigger.reviewable && reviewDecisionFor(review, trigger)
        ? `${trigger.reason} A recorded review cannot clear it: it needs graduation beyond the startup profiles.`
        : trigger.reason,
    );
}

function completedReview(input, triggers) {
  const review = input.architecture.review;
  return {
    status: "completed",
    reviewedBy: review.reviewedBy,
    reviewedAt: review.reviewedAt,
    ...(review.scope ? { scope: review.scope } : {}),
    decisions: triggers.map((trigger) => {
      const { trigger: id, requirement, decision, rationale, conditions } = reviewDecisionFor(review, trigger);
      return {
        trigger: id,
        ...(requirement ? { requirement } : {}),
        decision,
        rationale,
        ...(conditions?.length ? { conditions } : {}),
      };
    }),
  };
}

function baseAssumptions(input) {
  const assumptions = [
    "One primary workload is planned.",
    "Separate production and nonproduction subscriptions are used.",
    "Managed Azure services are preferred unless a stated requirement needs direct control.",
    "The planner does not assume service, model, SKU, quota, or capacity availability.",
  ];

  if (!input.architecture) {
    assumptions.push("No architecture stop condition was provided in the input.");
  }
  if (input.workload.managedModelFit === undefined) {
    assumptions.push("Managed-model fit has not been assessed.");
  }
  if (input.workload.kubernetesRequirements === undefined) {
    assumptions.push("No detailed Kubernetes capability requirements were provided.");
  }

  return assumptions;
}

function unresolvedReliabilityDecisions(input) {
  const decisions = [];

  if (input.reliability.rtoMinutes === null) {
    decisions.push({
      id: "reliability.rto.required",
      severity: "advisory",
      question: "What recovery time objective does the workload require?",
      reason: "The input does not define an RTO.",
    });
  }
  if (input.reliability.rpoMinutes === null) {
    decisions.push({
      id: "reliability.rpo.required",
      severity: "advisory",
      question: "What recovery point objective does the workload require?",
      reason: "The input does not define an RPO.",
    });
  }
  if (
    input.reliability.regionalMode !== "single-region-ready" &&
    !input.reliability.failoverOwnerConfirmed
  ) {
    decisions.push({
      id: "reliability.failover-owner.required",
      severity: "advisory",
      question: "Who owns regional failover and recovery testing?",
      reason: "A regional recovery mode was requested without a confirmed failover owner.",
    });
  }

  return decisions;
}

function costAssumptions(input, selectedProfiles) {
  const items = [
    "Estimates are deferred until region, sizing, service tier, usage, and availability checks complete.",
  ];
  for (const profileId of selectedProfiles) {
    items.push(...profiles[profileId].costAssumptions);
  }

  return {
    currency: "USD",
    monthlyPlatformMaximum: input.budget.monthlyPlatformMaximum,
    items: unique(items),
  };
}

// B11: the Defender plan selection and workspace placement are recorded in the startup input so they survive the
// conversation. Defender for Servers needs an explicit new or existing workspace; Azure's default is never accepted.
function defenderDecision(input) {
  const defender = input.security?.defender;
  if (!defender) {
    return {
      decision: {
        status: "not-recorded",
        source: "none",
        workspaceRequired: null,
        paidPlans: null,
        workspacePlacement: null,
      },
      unresolved: [
        {
          id: "security.defender.selection-required",
          severity: "advisory",
          question:
            "Which paid Defender plans do you want, and if Defender for Servers is on, should its workspace be new or existing, and where?",
          reason:
            "No Defender plan selection or workspace placement is recorded in the input; Azure's default workspace placement is not accepted.",
        },
      ],
    };
  }
  const workspaceRequired = defender.paidPlans.defenderForServers === true;
  const placement = defender.workspacePlacement;
  const unresolved = [];
  if (workspaceRequired && !["new", "existing"].includes(placement.mode)) {
    unresolved.push({
      id: "security.defender-workspace.placement-required",
      severity: "blocking",
      question: "Defender for Servers is selected: should its workspace be new or existing, and in which region?",
      reason: "Defender for Servers needs an explicit workspace placement; Azure's default placement is not accepted.",
    });
  } else if (placement.mode === "new" && !placement.region) {
    unresolved.push({
      id: "security.defender-workspace.region-required",
      severity: "blocking",
      question: "In which region should the new Defender workspace be created?",
      reason: "A new workspace placement needs a region.",
    });
  }
  // B3-11: the Defender for Servers plan tier; P2 (the template default) when Defender for Servers is on and none is recorded.
  if (defender.serversPlan && !workspaceRequired) {
    throw new Error("security.defender.serversPlan is set, but Defender for Servers is off (paidPlans.defenderForServers).");
  }
  return {
    decision: {
      status: unresolved.length ? "placement-required" : "recorded",
      source: "founder-decision",
      workspaceRequired,
      paidPlans: structuredClone(defender.paidPlans),
      ...(workspaceRequired
        ? {
            serversPlan: defender.serversPlan ?? "P2",
            serversPlanSource: defender.serversPlan ? "founder-decision" : "template-default",
          }
        : {}),
      workspacePlacement: structuredClone(placement),
    },
    unresolved,
  };
}

function architectureReviewPlan(input, reasons) {
  return {
    schemaVersion: SCHEMA_VERSION,
    profileVersion: PROFILE_VERSION,
    status: "architecture-review",
    computeProfile: null,
    profileExtensions: [],
    aksIngress: null,
    rationale: [
      {
        decision: "architecture-review",
        reason: "The workload exceeds one or more documented SSLZ startup boundaries.",
        sourceRequirements: ["architecture"],
      },
    ],
    assumptions: baseAssumptions(input),
    requiredChecks: ["workload.profile.requirements-supported"],
    unresolvedDecisions: [
      {
        id: "architecture.review.required",
        severity: "blocking",
        question: "What reviewed architecture will satisfy the unsupported requirements?",
        reason: reasons.join(" "),
      },
      ...unresolvedReliabilityDecisions(input),
    ],
    costAssumptions: costAssumptions(input, []),
    architectureReview: {
      required: true,
      reasons,
    },
    iacGenerated: false,
    azureOperations: "none",
  };
}

// B3-2: Defender for Resource Manager is part of the SSLZ baseline. The IaC input requires it and the landing-zone
// template always enables it, so a plan that turns it off is refused here, with the reason, instead of at generation.
const DEFENDER_RESOURCE_MANAGER_REASON =
  "Defender for Resource Manager is part of the SSLZ security baseline: the landing-zone template always turns it " +
  "on and IaC generation requires it. Record it as on. If the founder does not want it, the SSLZ baseline does not " +
  "fit as is; raise it for architecture review instead of turning it off.";

function defenderBaselineError(startupInput) {
  return startupInput?.security?.defender?.paidPlans?.defenderForResourceManager === false
    ? `security.defender.paidPlans.defenderForResourceManager is false. ${DEFENDER_RESOURCE_MANAGER_REASON}`
    : null;
}

function planWorkload(input) {
  const defenderError = defenderBaselineError(input);
  if (defenderError) {
    throw new Error(defenderError);
  }
  validateDocument(startupInputSchema, input);

  const triggers = architectureTriggers(input);
  const unreviewed = unreviewedTriggers(input, triggers);
  if (unreviewed.length > 0) {
    return architectureReviewPlan(input, unreviewed);
  }
  const review = triggers.length > 0 ? completedReview(input, triggers) : null;

  const workload = input.workload;
  const managedModelFit = workload.managedModelFit ?? "unknown";
  const detailedKubernetesRequirements = KUBERNETES_REQUIREMENT_ORDER.filter(
    (requirement) => (workload.kubernetesRequirements ?? []).includes(requirement),
  );
  const customerManagedGpuSelected =
    workload.requiresCustomerManagedGpu && managedModelFit !== "yes";
  const managedModelSubstituted =
    workload.requiresCustomerManagedGpu && managedModelFit === "yes";
  const kubernetesSources = [];

  if (workload.requiresKubernetes) {
    kubernetesSources.push("workload.requiresKubernetes");
  }
  kubernetesSources.push(
    ...detailedKubernetesRequirements.map(
      (requirement) => `workload.kubernetesRequirements.${requirement}`,
    ),
  );
  if (customerManagedGpuSelected) {
    kubernetesSources.push("workload.requiresCustomerManagedGpu");
  }

  const computeProfile = kubernetesSources.length > 0 ? "aks" : "container-apps";
  const extensions = [];
  const rationale = [];
  const unresolvedDecisions = unresolvedReliabilityDecisions(input);
  let aksIngress = null;

  if (computeProfile === "aks") {
    rationale.push({
      decision: "aks",
      reason:
        "AKS is selected because the workload explicitly requires Kubernetes capabilities or customer-managed GPU scheduling.",
      sourceRequirements: unique(kubernetesSources),
    });
  } else {
    rationale.push({
      decision: "container-apps",
      reason:
        "Container Apps is the default because no Kubernetes-specific requirement was provided.",
      sourceRequirements: ["workload.traffic"],
    });
  }

  if (workload.requiresRelationalDatabase) {
    extensions.push("postgresql");
    rationale.push({
      decision: "postgresql",
      reason: "The workload requires relational persistence.",
      sourceRequirements: ["workload.requiresRelationalDatabase"],
    });
  }

  if (workload.usesFoundryModels || managedModelSubstituted) {
    extensions.push("foundry");
    rationale.push({
      decision: "foundry",
      reason:
        managedModelSubstituted
          ? "A managed model fits the workload, so Foundry is selected instead of customer-managed GPU infrastructure."
          : "The workload explicitly uses Foundry-managed models.",
      sourceRequirements:
        managedModelSubstituted
          ? [
              "workload.requiresCustomerManagedGpu",
              "workload.managedModelFit",
            ]
          : ["workload.usesFoundryModels"],
    });
  }

  if (customerManagedGpuSelected) {
    extensions.push("gpu");
    rationale.push({
      decision: "gpu",
      reason:
        "Customer-managed GPU infrastructure is selected for the stated direct GPU control requirement.",
      sourceRequirements: ["workload.requiresCustomerManagedGpu"],
    });
  }

  if (computeProfile === "aks" && !workload.incidentOwnerConfirmed) {
    unresolvedDecisions.unshift({
      id: "operations.aks-owner.required",
      severity: "blocking",
      question: "Who owns AKS upgrades, capacity, networking, and production incidents?",
      reason: "AKS cannot proceed without a confirmed operations owner.",
    });
  }
  if (computeProfile === "aks" && !workload.aksIngress) {
    unresolvedDecisions.unshift({
      id: "network.aks-ingress.decision-explicit",
      severity: "blocking",
      question: "Is AKS ingress private or an explicitly constrained public Azure Load Balancer?",
      reason: "AKS selection never implies public exposure.",
    });
  } else if (computeProfile === "aks") {
    try {
      aksIngress = validateAksIngressDecision(workload.aksIngress);
    } catch (error) {
      return architectureReviewPlan(input, [error.message]);
    }
  } else if (workload.aksIngress) {
    return architectureReviewPlan(input, [
      "An AKS ingress decision was supplied for a non-AKS workload profile.",
    ]);
  }
  if (customerManagedGpuSelected && managedModelFit === "unknown") {
    unresolvedDecisions.unshift({
      id: "workload.managed-model-fit.required",
      severity: "blocking",
      question: "Can a Foundry-managed model satisfy the functional, data, latency, and throughput requirements?",
      reason: "Customer-managed GPU infrastructure cannot proceed until managed-model fit is reviewed.",
    });
  }

  // D2: AKS node count for quota sizing. The founder's workload.aksNodeCount wins; otherwise the AKS profile's
// documented baseline. Required vCPUs are node count x the selected VM size's vCPUs (resolved from SKU evidence).
function aksSizing(workload) {
  if (workload.aksNodeCount !== undefined) {
    return { nodeCount: workload.aksNodeCount, source: "startup-input" };
  }
  const nodeCount = profiles.aks.sizing.baselineNodeCount;
  return { nodeCount, source: "profile-default", assumption: nodeCountAssumption(nodeCount) };
}

// The wording a founder sees wherever the default node count sizes quota.
function nodeCountAssumption(nodeCount) {
  return `${nodeCount} nodes assumed; set workload.aksNodeCount to change`;
}

// B5: an absent architecture section leaves the review boundary unresolved; it never means "no review needed".
  const architectureUnresolved = input.architecture === undefined;
  if (architectureUnresolved) {
    unresolvedDecisions.unshift({
      id: "architecture.boundaries.required",
      severity: "blocking",
      question:
        "Do any of these apply: regulated controls beyond the baseline, active/active multi-region writes, more than one independent production workload, five or more subscriptions, hybrid or cross-cloud connectivity (VPN, ExpressRoute, replication links), centralized egress inspection, automatic failover without a tested data strategy, or enterprise shared services?",
      reason:
        "The input has no architecture section, so whether an architecture review is required is unresolved.",
    });
  }

  const defender = defenderDecision(input);
  unresolvedDecisions.push(...defender.unresolved);

  const selectedProfiles = [computeProfile, ...extensions];
  const requiredChecks = unique(
    selectedProfiles.flatMap((profileId) => profiles[profileId].requiredChecks),
  );
  const blocked = unresolvedDecisions.some(
    (decision) => decision.severity === "blocking",
  );

  return {
    schemaVersion: SCHEMA_VERSION,
    profileVersion: PROFILE_VERSION,
    status: blocked ? "blocked" : "ready",
    computeProfile,
    profileExtensions: extensions,
    aksIngress,
    rationale,
    assumptions: [
      ...baseAssumptions(input),
      ...(review
        ? [
            `Architecture review completed by ${review.reviewedBy} on ${review.reviewedAt.slice(0, 10)} for: ${review.decisions
              .map(({ trigger, requirement }) => requirement ?? trigger)
              .join(", ")}. The reviewed items are designed and operated outside the SSLZ startup profiles.`,
          ]
        : []),
    ],
    requiredChecks,
    unresolvedDecisions,
    costAssumptions: costAssumptions(input, selectedProfiles),
    defenderDecision: defender.decision,
    ...(computeProfile === "aks" ? { computeSizing: aksSizing(workload) } : {}),
    architectureReview: review
      ? { required: true, reasons: triggers.map(({ reason }) => reason), review }
      : {
          required: architectureUnresolved ? "unresolved" : false,
          reasons: [],
        },
    iacGenerated: false,
    azureOperations: "none",
  };
}

function usage() {
  return [
    "Usage:",
    "  startup-workload-plan.mjs plan --input <path|-> [--save .sslz/generated/<name>/workload-plan.json] [--output json]",
    "",
    "The planner reads local JSON only. It makes no Azure calls and generates no IaC.",
    "--save writes the full plan to that file and prints a short summary instead of the whole plan.",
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
  let savePath;
  let output = "json";
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--input") {
      inputPath = args[index + 1];
      index += 1;
    } else if (argument === "--save" && args[index + 1]) {
      savePath = args[index + 1];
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

  return { help: false, inputPath, savePath };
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
    const plan = planWorkload(rehydrate(JSON.parse(source)));
    const output = options.savePath ? planSummary("workload", plan, savePlan(options.savePath, plan)) : plan;
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    process.exitCode = plan.status === "ready" ? 0 : 1;
  } catch (error) {
    process.stderr.write(`Workload planning failed: ${error.message}\n`);
    process.exitCode = 2;
  }
}

export { DEFENDER_RESOURCE_MANAGER_REASON, defenderBaselineError, planWorkload };

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
