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
import { planWorkload } from "../scripts/startup-workload-plan.mjs";
import { validateDocument } from "../scripts/validate-agent-contracts.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const script = resolve(root, "scripts/startup-workload-plan.mjs");
const fixtureDirectory = resolve(root, "tests/fixtures/workload-planner");
const inputSchema = JSON.parse(
  readFileSync(resolve(root, "agent/schemas/startup-input.schema.json"), "utf8"),
);
const planSchema = JSON.parse(
  readFileSync(
    resolve(root, "agent/schemas/workload-profile-plan.schema.json"),
    "utf8",
  ),
);
const catalog = JSON.parse(
  readFileSync(resolve(root, "agent/checks/check-catalog.json"), "utf8"),
);
const baseInput = JSON.parse(
  readFileSync(resolve(root, "agent/examples/startup-input.json"), "utf8"),
);
const examplePlan = JSON.parse(
  readFileSync(resolve(root, "agent/examples/workload-profile-plan.json"), "utf8"),
);
const catalogIds = new Set(catalog.checks.map((check) => check.id));
const privateIngress = JSON.parse(
  readFileSync(resolve(root, "agent/examples/aks-ingress-private.json"), "utf8"),
);
const publicIngress = JSON.parse(
  readFileSync(resolve(root, "agent/examples/aks-ingress-public.json"), "utf8"),
);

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

function assertRationale(plan) {
  const nondefaultDecisions = [
    ...(plan.computeProfile === "aks" ? ["aks"] : []),
    ...plan.profileExtensions,
  ];
  for (const decision of nondefaultDecisions) {
    const entry = plan.rationale.find((item) => item.decision === decision);
    assert(entry, `Missing rationale for nondefault decision: ${decision}`);
    assert(entry.reason.length > 0);
    assert(entry.sourceRequirements.length > 0);
  }
}

assert.deepEqual(
  planWorkload(baseInput),
  examplePlan,
  "The checked-in workload plan example must match planner output",
);

const fixtureFiles = readdirSync(fixtureDirectory)
  .filter((name) => name.endsWith(".json"))
  .sort();

for (const fixtureFile of fixtureFiles) {
  const fixture = JSON.parse(
    readFileSync(resolve(fixtureDirectory, fixtureFile), "utf8"),
  );
  const input = merge(baseInput, fixture.overrides);
  validateDocument(inputSchema, input);

  const first = planWorkload(input);
  const second = planWorkload(structuredClone(input));
  assert.deepEqual(second, first, `${fixture.name}: output must be deterministic`);
  validateDocument(planSchema, first);
  assert.equal(first.profileVersion, "1.0.0");
  assert.equal(first.status, fixture.expected.status, fixture.name);
  assert.equal(first.computeProfile, fixture.expected.computeProfile, fixture.name);
  assert.deepEqual(
    first.profileExtensions,
    fixture.expected.profileExtensions,
    fixture.name,
  );
  assert.equal(first.iacGenerated, false);
  assert.equal(first.azureOperations, "none");
  assertRationale(first);

  for (const checkId of first.requiredChecks) {
    assert(catalogIds.has(checkId), `${fixture.name}: unknown check ${checkId}`);
  }
  if (fixture.expected.blockingDecision) {
    assert(
      first.unresolvedDecisions.some(
        (decision) =>
          decision.id === fixture.expected.blockingDecision &&
          decision.severity === "blocking",
      ),
      `${fixture.name}: missing blocking decision`,
    );
  }

  const temporaryDirectory = mkdtempSync(join(tmpdir(), "sslz-workload-plan-"));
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
}

for (const requirement of [
  "kubernetes-api",
  "operator",
  "specialized-networking",
  "custom-scheduler",
  "service-mesh",
  "ecosystem-component",
]) {
  const plan = planWorkload(
    merge(baseInput, {
      workload: {
        requiresKubernetes: false,
        kubernetesRequirements: [requirement],
        incidentOwnerConfirmed: true,
        aksIngress: privateIngress,
      },
    }),
  );
  assert.equal(plan.computeProfile, "aks", requirement);
}

const customerManagedGpu = planWorkload(
  merge(baseInput, {
    workload: {
      requiresCustomerManagedGpu: true,
      managedModelFit: "no",
      incidentOwnerConfirmed: true,
      aksIngress: privateIngress,
    },
  }),
);
assert.equal(customerManagedGpu.computeProfile, "aks");
// D2: without workload.aksNodeCount the plan states the assumed node count and how to change it.
assert.deepEqual(customerManagedGpu.computeSizing, {
  nodeCount: 3,
  source: "profile-default",
  assumption: "3 nodes assumed; set workload.aksNodeCount to change",
});
const sizedAks = planWorkload(
  merge(baseInput, {
    workload: {
      requiresCustomerManagedGpu: true,
      managedModelFit: "no",
      incidentOwnerConfirmed: true,
      aksIngress: privateIngress,
      aksNodeCount: 5,
    },
  }),
);
assert.deepEqual(sizedAks.computeSizing, { nodeCount: 5, source: "startup-input" });
assert(customerManagedGpu.profileExtensions.includes("gpu"));

const unknownManagedModelFit = planWorkload(
  merge(baseInput, {
    workload: {
      requiresCustomerManagedGpu: true,
      managedModelFit: "unknown",
      incidentOwnerConfirmed: true,
      aksIngress: privateIngress,
    },
  }),
);
assert.equal(unknownManagedModelFit.status, "blocked");
assert(
  unknownManagedModelFit.unresolvedDecisions.some(
    (decision) => decision.id === "workload.managed-model-fit.required",
  ),
);

const missingIngress = planWorkload(
  merge(baseInput, {
    workload: {
      requiresKubernetes: true,
      kubernetesRequirements: ["operator"],
      incidentOwnerConfirmed: true,
      aksIngress: null,
    },
  }),
);
assert.equal(missingIngress.status, "blocked");
assert(
  missingIngress.unresolvedDecisions.some(
    ({ id }) => id === "network.aks-ingress.decision-explicit",
  ),
);

const publicIngressPlan = planWorkload(
  merge(baseInput, {
    workload: {
      requiresKubernetes: true,
      kubernetesRequirements: ["operator"],
      incidentOwnerConfirmed: true,
      aksIngress: publicIngress,
    },
  }),
);
assert.equal(publicIngressPlan.status, "ready");
assert.equal(publicIngressPlan.aksIngress.mode, "public-azure-load-balancer");

const publicServiceUnderPrivateMode = planWorkload(
  merge(baseInput, {
    workload: {
      requiresKubernetes: true,
      kubernetesRequirements: ["operator"],
      incidentOwnerConfirmed: true,
      aksIngress: {
        ...privateIngress,
        serviceType: "LoadBalancer",
        frontendExposure: "public",
      },
    },
  }),
);
assert.equal(publicServiceUnderPrivateMode.status, "architecture-review");
assert.match(
  publicServiceUnderPrivateMode.architectureReview.reasons[0],
  /forbids public LoadBalancer or NodePort/,
);

const source = readFileSync(script, "utf8");
assert.doesNotMatch(source, /node:(?:child_process|http|https)/);
assert.doesNotMatch(
  source,
  /\b(?:writeFile|appendFile|mkdir|rm|unlink|rename|copyFile)(?:Sync)?\b/,
);
assert.doesNotMatch(source, /(?:@azure|az\s+(?:account|provider|deployment|aks))/i);

// B5: a missing architecture section is unresolved, never "no review required".
const withoutArchitecture = structuredClone(baseInput);
delete withoutArchitecture.architecture;
const unresolvedArchitecture = planWorkload(withoutArchitecture);
validateDocument(planSchema, unresolvedArchitecture);
assert.equal(unresolvedArchitecture.status, "blocked");
assert.equal(unresolvedArchitecture.architectureReview.required, "unresolved");
assert.equal(unresolvedArchitecture.unresolvedDecisions[0].id, "architecture.boundaries.required");
assert.equal(unresolvedArchitecture.unresolvedDecisions[0].severity, "blocking");
assert.match(unresolvedArchitecture.unresolvedDecisions[0].question, /hybrid or cross-cloud connectivity/);
assert.equal(unresolvedArchitecture.computeProfile, planWorkload(baseInput).computeProfile);
const answeredArchitecture = planWorkload(baseInput);
assert.equal(answeredArchitecture.architectureReview.required, false);
assert(!answeredArchitecture.unresolvedDecisions.some(({ id }) => id === "architecture.boundaries.required"));
const hybrid = planWorkload(merge(baseInput, { architecture: { hybridConnectivity: true } }));
assert.equal(hybrid.status, "architecture-review");
assert.equal(hybrid.architectureReview.required, true);

// C4: a recorded architecture review lets planning continue, but only for the triggers it covers and only for
// reviewable ones.
const hybridReview = {
  reviewedBy: "CTO",
  reviewedAt: "2026-12-13T18:00:00Z",
  scope: "Temporary replication link to the source cloud, removed after the 7-day rollback window.",
  decisions: [
    {
      trigger: "hybrid-connectivity",
      decision: "accepted-with-conditions",
      rationale: "TLS-only logical replication over the source database's public endpoint; no network peering.",
      conditions: ["Remove the link after the rollback window.", "Allow only the replication port from the target."],
    },
  ],
};
const reviewed = planWorkload(merge(baseInput, { architecture: { hybridConnectivity: true, review: hybridReview } }));
validateDocument(planSchema, reviewed);
assert.equal(reviewed.status, answeredArchitecture.status, "Planning continues as without the trigger.");
assert.equal(reviewed.computeProfile, answeredArchitecture.computeProfile);
assert.deepEqual(reviewed.architectureReview, {
  required: true,
  reasons: ["Hybrid connectivity requires architecture review."],
  review: {
    status: "completed",
    reviewedBy: "CTO",
    reviewedAt: "2026-12-13T18:00:00Z",
    scope: hybridReview.scope,
    decisions: hybridReview.decisions,
  },
});
assert(
  reviewed.assumptions.includes(
    "Architecture review completed by CTO on 2026-12-13 for: hybrid-connectivity. The reviewed items are designed and operated outside the SSLZ startup profiles.",
  ),
);
// A review that covers another trigger does not clear this one.
const wrongTrigger = planWorkload(
  merge(baseInput, {
    architecture: {
      hybridConnectivity: true,
      centralizedEgressInspection: true,
      review: { ...hybridReview, decisions: [{ ...hybridReview.decisions[0], trigger: "centralized-egress-inspection" }] },
    },
  }),
);
assert.equal(wrongTrigger.status, "architecture-review");
assert.deepEqual(wrongTrigger.architectureReview.reasons, ["Hybrid connectivity requires architecture review."]);
// Triggers that need graduation are never cleared by a review.
const activeActive = planWorkload(
  merge(baseInput, {
    architecture: {
      activeActiveMultiRegionWrites: true,
      review: { ...hybridReview, decisions: [{ ...hybridReview.decisions[0], trigger: "active-active-writes" }] },
    },
  }),
);
assert.equal(activeActive.status, "architecture-review");
assert.match(activeActive.architectureReview.reasons[0], /A recorded review cannot clear it: it needs graduation/);
// An unsupported requirement is cleared only by a decision naming that exact requirement.
const requirementInput = (requirement) =>
  merge(baseInput, {
    architecture: {
      unsupportedRequirements: ["Cross-cloud service mesh"],
      review: {
        ...hybridReview,
        decisions: [{ trigger: "unsupported-requirement", requirement, decision: "accepted", rationale: "Mesh is owned by the platform engineer." }],
      },
    },
  });
assert.equal(planWorkload(requirementInput("Cross-cloud service mesh")).status, answeredArchitecture.status);
assert.equal(planWorkload(requirementInput("Something else")).status, "architecture-review");
// Who reviewed is a role or name, never an email address.
assert.throws(
  () => planWorkload(merge(baseInput, { architecture: { hybridConnectivity: true, review: { ...hybridReview, reviewedBy: "cto@example.com" } } })),
  /reviewedBy/,
);

// B11: the Defender selection and workspace placement are recorded in the input and echoed in the plan.
assert.equal(answeredArchitecture.defenderDecision.status, "recorded");
assert.equal(answeredArchitecture.defenderDecision.source, "founder-decision");
assert.equal(answeredArchitecture.defenderDecision.workspaceRequired, true);
assert.deepEqual(answeredArchitecture.defenderDecision.workspacePlacement, baseInput.security.defender.workspacePlacement);
const withoutDefender = structuredClone(baseInput);
delete withoutDefender.security;
const unrecordedDefender = planWorkload(withoutDefender);
validateDocument(planSchema, unrecordedDefender);
assert.equal(unrecordedDefender.defenderDecision.status, "not-recorded");
assert.equal(unrecordedDefender.status, "ready", "An unrecorded Defender choice is advisory during planning.");
assert(
  unrecordedDefender.unresolvedDecisions.some(
    ({ id, severity }) => id === "security.defender.selection-required" && severity === "advisory",
  ),
);
for (const [placement, expectedId] of [
  [{ mode: "undecided" }, "security.defender-workspace.placement-required"],
  [{ mode: "not-needed" }, "security.defender-workspace.placement-required"],
  [{ mode: "new", environment: "prod" }, "security.defender-workspace.region-required"],
]) {
  const pending = structuredClone(baseInput);
  pending.security.defender.workspacePlacement = placement;
  validateDocument(inputSchema, pending);
  const plan = planWorkload(pending);
  validateDocument(planSchema, plan);
  assert.equal(plan.status, "blocked");
  assert.equal(plan.defenderDecision.status, "placement-required");
  assert(plan.unresolvedDecisions.some(({ id, severity }) => id === expectedId && severity === "blocking"), expectedId);
}
const noServers = structuredClone(baseInput);
noServers.security.defender.paidPlans.defenderForServers = false;
noServers.security.defender.workspacePlacement = { mode: "not-needed" };
assert.equal(planWorkload(noServers).defenderDecision.status, "recorded");
assert.equal(planWorkload(noServers).defenderDecision.workspaceRequired, false);
assert.throws(
  () => planWorkload({ ...baseInput, security: { defender: { ...baseInput.security.defender, workspacePlacement: { mode: "azure-default" } } } }),
  /workspacePlacement\.mode/,
);

// B3-11: the Defender for Servers plan tier is recorded; P2 (the template default) when none is given.
{
  assert.equal(baseInput.security.defender.paidPlans.defenderForServers, true);
  const defaultPlan = planWorkload(baseInput).defenderDecision;
  assert.deepEqual([defaultPlan.serversPlan, defaultPlan.serversPlanSource], ["P2", "template-default"]);
  const planOne = structuredClone(baseInput);
  planOne.security.defender.serversPlan = "P1";
  const recorded = planWorkload(planOne).defenderDecision;
  assert.deepEqual([recorded.serversPlan, recorded.serversPlanSource], ["P1", "founder-decision"]);
  const serversOff = structuredClone(planOne);
  serversOff.security.defender.paidPlans.defenderForServers = false;
  serversOff.security.defender.workspacePlacement = { mode: "not-needed" };
  assert.throws(() => planWorkload(serversOff), /serversPlan is set, but Defender for Servers is off/);
  const invalid = structuredClone(baseInput);
  invalid.security.defender.serversPlan = "P3";
  assert.throws(() => planWorkload(invalid), /serversPlan/);
  delete serversOff.security.defender.serversPlan;
  assert.equal(planWorkload(serversOff).defenderDecision.serversPlan, undefined, "No plan tier when Defender for Servers is off.");
}

console.log("Startup workload planner fixture tests passed.");
