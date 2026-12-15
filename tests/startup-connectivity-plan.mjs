#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  CONNECTIVITY_CHECK_IDS,
  CONNECTIVITY_CHECK_ORDER,
  STAGE_ORDER,
  connectivityPlanDigest,
  planConnectivity,
} from "../scripts/startup-connectivity-plan.mjs";
import { validateDocument } from "../scripts/validate-agent-contracts.mjs";
import { scenario3ConnectivityInput } from "./lib/scenario-3-connectivity.mjs";

const root = resolve(".");
const script = resolve(root, "scripts/startup-connectivity-plan.mjs");
const base = JSON.parse(
  readFileSync(resolve(root, "agent/examples/connectivity-plan-input.json"), "utf8"),
);
const scenarios = JSON.parse(
  readFileSync(
    resolve(root, "tests/fixtures/connectivity-planner/scenarios.json"),
    "utf8",
  ),
);
const outputSchema = JSON.parse(
  readFileSync(resolve(root, "agent/schemas/connectivity-plan.schema.json"), "utf8"),
);

function setPath(value, path, replacement) {
  const parts = path.split(".");
  const property = parts.pop();
  const parent = parts.reduce((current, part) => current[part], value);
  parent[property] = structuredClone(replacement);
}

function checkById(plan, id) {
  return plan.checks.find((check) => check.id === id);
}

// Recompute the source and target integrity digests to match a mutated
// input, unless the scenario deliberately exercises tamper detection by
// keeping the original claim stale against mutated evidence.
function withFreshDigests(input, scenario = {}) {
  if (!scenario.skipSourceDigestRecompute) {
    input.integrityClaims.sourceAssessmentDigestClaim = connectivityPlanDigest(
      input.sourceAssessment,
    );
  }
  if (!scenario.skipTargetDigestRecompute) {
    input.integrityClaims.targetEvidenceDigestClaim = connectivityPlanDigest(
      input.target,
    );
  }
  return input;
}

function planWith(...args) {
  const options =
    args.length > 0 && !Array.isArray(args[args.length - 1])
      ? args.pop()
      : {};
  const input = structuredClone(base);
  for (const [path, value] of args) {
    setPath(input, path, value);
  }
  withFreshDigests(input, options);
  return planConnectivity(input);
}

for (const scenario of scenarios) {
  const input = structuredClone(base);
  for (const [path, value] of scenario.mutations) {
    setPath(input, path, value);
  }
  withFreshDigests(input, scenario);
  const first = planConnectivity(input);
  const second = planConnectivity(structuredClone(input));
  assert.deepEqual(second, first, `${scenario.name}: output must be deterministic`);
  validateDocument(outputSchema, first);
  assert.equal(first.status, scenario.expectedStatus, scenario.name);
  assert.equal(
    first.transition.selected,
    scenario.expectedStrategy,
    scenario.name,
  );
  assert.deepEqual(first.requiredChecks, CONNECTIVITY_CHECK_ORDER);
  assert.deepEqual(
    first.checks.map(({ id }) => id),
    CONNECTIVITY_CHECK_ORDER,
  );
  for (const id of scenario.expectedChecks) {
    assert.notEqual(
      checkById(first, id).classification,
      "pass",
      `${scenario.name}: ${id} must block`,
    );
  }
  assert.equal(first.safety.executionEnabled, false);
  assert.equal(first.safety.executionEligible, false);
  assert.equal(first.safety.connectivityActions, "none");
  assert.equal(first.safety.dnsActions, "none");
  assert.equal(first.safety.identityActions, "none");
  assert.equal(first.safety.egressActions, "none");
  assert.equal(first.safety.firewallActions, "none");
  assert.equal(first.safety.routeActions, "none");
  assert.equal(first.safety.credentialActions, "none");
  assert.equal(first.safety.iacActions, "none");
  assert.equal(first.safety.generatedArtifacts, "stdout-only");
  assert.deepEqual(
    first.stages.map(({ state }) => state),
    STAGE_ORDER,
  );
  assert(first.stages.every(({ executionAllowed }) => !executionAllowed));
  assert.equal(first.identityBindings.readiness.executionEligible, false);
  assert.equal(first.identityBindings.iac.executionEligible, false);
  assert.equal(first.identityBindings.manifest.executionEligible, false);
  assert.equal(first.identityBindings.approval.executionEligible, false);
  assert.equal(
    first.planDigest,
    connectivityPlanDigest(
      Object.fromEntries(
        Object.entries(first).filter(([key]) => key !== "planDigest"),
      ),
    ),
  );
}

// Every catalog check must have a blocking synthetic scenario.
const coveredCheckIds = new Set();
for (const scenario of scenarios) {
  for (const id of scenario.expectedChecks) {
    coveredCheckIds.add(id);
  }
}
assert.deepEqual(
  [...coveredCheckIds].sort(),
  [...CONNECTIVITY_CHECK_ORDER].sort(),
  "Every dual-cloud connectivity, DNS, identity, and egress catalog check requires a blocking scenario",
);

const ready = planConnectivity(withFreshDigests(structuredClone(base)));
assert.equal(ready.status, "ready");
assert.equal(ready.transition.selected, "phased-connectivity-cutover");
assert.equal(ready.transition.requested, "auto");
assert(ready.checks.every((check) => check.classification === "pass"));
assert.deepEqual(ready.transitionPlan.unsupportedFindings, []);
assert.deepEqual(ready.transitionPlan.requiredRemediations, []);
assert.deepEqual(ready.transitionPlan.unresolvedDecisions, []);
assert(
  ready.transitionPlan.sourceOfTruthRules.some((rule) =>
    rule.includes("source network is authoritative"),
  ),
);
assert(
  ready.transitionPlan.rollback.some((step) =>
    step.includes("separately approved failback procedure"),
  ),
);

// Identity bindings are identical across readiness, iac, manifest, and
// approval bindings, matching the container image and CI/CD planner
// convention for a single reviewed connectivity identity.
assert.equal(
  ready.identityBindings.readiness.connectivityIdentityDigest,
  ready.identityBindings.connectivityIdentityDigest,
);
assert.deepEqual(ready.identityBindings.readiness, ready.identityBindings.iac);
assert.deepEqual(ready.identityBindings.iac, ready.identityBindings.manifest);
assert.deepEqual(ready.identityBindings.manifest, ready.identityBindings.approval);

// GCP and generic on-prem positive paths remain ready.
const gcp = planWith(
  ["sourceAssessment.cloud.provider", "gcp"],
  ["sourceAssessment.cloud.connectivityType", "cloud-interconnect"],
  ["sourceAssessment.cloud.region", "us-central1"],
);
assert.equal(gcp.status, "ready");
assert.equal(
  checkById(gcp, CONNECTIVITY_CHECK_IDS.architectureSupported).classification,
  "pass",
);
const generic = planWith(
  ["sourceAssessment.cloud.provider", "onprem-generic"],
  ["sourceAssessment.cloud.connectivityType", "ipsec-vpn"],
  ["sourceAssessment.cloud.region", "onprem-primary"],
  ["target.connectivityTargetEvidence.gatewayKind", "vpn-gateway"],
);
assert.equal(generic.status, "ready");
assert.equal(
  checkById(generic, CONNECTIVITY_CHECK_IDS.architectureSupported).classification,
  "pass",
);

// Overlap without an approved translation is blocking; an approved, exact
// translation with an owner and reference resolves the same overlap.
const overlapNoTranslation = planWith(
  ["sourceAssessment.network.cidrs", ["10.40.0.0/16"]],
  ["sourceAssessment.network.routing.routeOwners.0.prefix", "10.40.0.0/16"],
);
assert.equal(
  checkById(overlapNoTranslation, CONNECTIVITY_CHECK_IDS.addressSpaceNoOverlap)
    .classification,
  "fail",
);
const overlapWithTranslation = planWith(
  ["sourceAssessment.network.cidrs", ["10.40.0.0/16"]],
  ["sourceAssessment.network.routing.routeOwners.0.prefix", "10.40.0.0/16"],
  [
    "sourceAssessment.network.addressTranslation",
    {
      approved: true,
      ownerReference: "owner.translation.aws.orders",
      reference: "translation.aws.orders.v1",
      translatedPrefixes: [
        {
          sourcePrefix: "10.40.0.0/16",
          translatedPrefix: "100.64.0.0/16",
        },
      ],
    },
  ],
);
assert.equal(
  checkById(overlapWithTranslation, CONNECTIVITY_CHECK_IDS.addressSpaceNoOverlap)
    .classification,
  "pass",
);
assert.equal(overlapWithTranslation.status, "ready");
const incompleteTranslation = planWith(
  ["sourceAssessment.network.cidrs", ["10.40.0.0/16", "10.41.0.0/16"]],
  ["target.connectivityTargetEvidence.azureCidrs", ["10.40.0.0/15"]],
  [
    "sourceAssessment.network.routing.routeOwners",
    [
      {
        prefix: "10.40.0.0/16",
        ownerReference: "owner.route.aws.orders.40",
      },
      {
        prefix: "10.41.0.0/16",
        ownerReference: "owner.route.aws.orders.41",
      },
    ],
  ],
  [
    "sourceAssessment.network.addressTranslation",
    {
      approved: true,
      ownerReference: "owner.translation.aws.orders",
      reference: "translation.aws.orders.incomplete",
      translatedPrefixes: [
        {
          sourcePrefix: "10.40.0.0/16",
          translatedPrefix: "100.64.0.0/16",
        },
      ],
    },
  ],
);
assert.equal(
  checkById(incompleteTranslation, CONNECTIVITY_CHECK_IDS.addressSpaceNoOverlap)
    .classification,
  "fail",
);
const collidingTranslation = planWith(
  ["sourceAssessment.network.cidrs", ["10.20.0.0/16", "10.40.0.0/16"]],
  [
    "sourceAssessment.network.routing.routeOwners",
    [
      {
        prefix: "10.20.0.0/16",
        ownerReference: "owner.route.aws.orders.20",
      },
      {
        prefix: "10.40.0.0/16",
        ownerReference: "owner.route.aws.orders.40",
      },
    ],
  ],
  [
    "sourceAssessment.network.addressTranslation",
    {
      approved: true,
      ownerReference: "owner.translation.aws.orders",
      reference: "translation.aws.orders.collision",
      translatedPrefixes: [
        {
          sourcePrefix: "10.40.0.0/16",
          translatedPrefix: "10.20.0.0/16",
        },
      ],
    },
  ],
);
assert.equal(
  checkById(collidingTranslation, CONNECTIVITY_CHECK_IDS.addressSpaceNoOverlap)
    .classification,
  "fail",
);
const targetCollidingOptionalTranslation = planWith([
  "sourceAssessment.network.addressTranslation",
  {
    approved: true,
    ownerReference: "owner.translation.aws.orders",
    reference: "translation.aws.orders.target-collision",
    translatedPrefixes: [
      {
        sourcePrefix: "10.20.0.0/16",
        translatedPrefix: "10.40.0.0/16",
      },
    ],
  },
]);
assert.equal(
  checkById(
    targetCollidingOptionalTranslation,
    CONNECTIVITY_CHECK_IDS.addressSpaceNoOverlap,
  ).classification,
  "fail",
);
const sourceCollidingOptionalTranslation = planWith(
  ["sourceAssessment.network.cidrs", ["10.20.0.0/16", "10.21.0.0/16"]],
  [
    "sourceAssessment.network.routing.routeOwners",
    [
      {
        prefix: "10.20.0.0/16",
        ownerReference: "owner.route.aws.orders.20",
      },
      {
        prefix: "10.21.0.0/16",
        ownerReference: "owner.route.aws.orders.21",
      },
    ],
  ],
  [
    "sourceAssessment.network.addressTranslation",
    {
      approved: true,
      ownerReference: "owner.translation.aws.orders",
      reference: "translation.aws.orders.source-collision",
      translatedPrefixes: [
        {
          sourcePrefix: "10.21.0.0/16",
          translatedPrefix: "10.20.0.0/16",
        },
      ],
    },
  ],
);
assert.equal(
  checkById(
    sourceCollidingOptionalTranslation,
    CONNECTIVITY_CHECK_IDS.addressSpaceNoOverlap,
  ).classification,
  "fail",
);

const targetRouteMismatch = planWith([
  "target.connectivityTargetEvidence.routing.routeOwners",
  [
    {
      prefix: "0.0.0.0/0",
      ownerReference: "owner.route.azure.default",
    },
  ],
]);
assert.equal(
  checkById(targetRouteMismatch, CONNECTIVITY_CHECK_IDS.routeOwnershipExact)
    .classification,
  "fail",
);
assert.equal(
  checkById(targetRouteMismatch, CONNECTIVITY_CHECK_IDS.noDefaultRoute)
    .classification,
  "fail",
);

// Out-of-order lineage attempts (a non-monotonic ordinal against a newer
// accepted attempt) are rejected distinctly from a duplicated nonce replay.
const outOfOrder = planWith(
  ["lineage.attemptOrdinal", 2],
  [
    "lineage.acceptedAttempts",
    [
      {
        attemptOrdinal: 3,
        assessmentId: "assessment.aws.orders.newer",
        nonce: "nonce.connectivity.orders.0099",
      },
    ],
  ],
);
assert.equal(outOfOrder.status, "blocked");
assert.equal(
  checkById(outOfOrder, CONNECTIVITY_CHECK_IDS.replayProtected).classification,
  "fail",
);
const duplicateNonce = planWith(
  ["lineage.attemptOrdinal", 2],
  [
    "lineage.acceptedAttempts",
    [
      {
        attemptOrdinal: 1,
        assessmentId: "assessment.aws.orders.prior",
        nonce: "nonce.connectivity.orders.0001",
      },
    ],
  ],
);
assert.equal(duplicateNonce.status, "blocked");
assert.equal(
  checkById(duplicateNonce, CONNECTIVITY_CHECK_IDS.replayProtected).classification,
  "fail",
);

const mixedFederationEnvironment = planWith([
  "target.identityTargetEvidence.federation.environment",
  "nonprod",
]);
assert.equal(
  checkById(
    mixedFederationEnvironment,
    CONNECTIVITY_CHECK_IDS.identityEnvironmentSeparation,
  ).classification,
  "fail",
);

const broadSupernets = planWith([
  "sourceAssessment.egress.allowlist",
  [
    {
      destination: "0.0.0.0/1",
      port: 443,
      protocol: "tcp",
      reference: "egress.aws.halfspace-a",
    },
    {
      destination: "128.0.0.0/1",
      port: 443,
      protocol: "tcp",
      reference: "egress.aws.halfspace-b",
    },
  ],
]);
assert.equal(
  checkById(broadSupernets, CONNECTIVITY_CHECK_IDS.egressBoundedAllowlist)
    .classification,
  "fail",
);

// Tamper and target mismatch are distinct, blocking findings, and each
// produces a different plan digest and connectivity identity digest.
const tampered = planWith(
  ["sourceAssessment.governance.owner.role", "compromisedowner"],
  { skipSourceDigestRecompute: true },
);
assert.equal(
  checkById(tampered, CONNECTIVITY_CHECK_IDS.integrityVerified).classification,
  "fail",
);
assert.notEqual(tampered.planDigest, ready.planDigest);
assert.notEqual(
  tampered.identityBindings.connectivityIdentityDigest,
  ready.identityBindings.connectivityIdentityDigest,
);

const targetMismatch = planWith(
  ["target.connectivityTargetEvidence.ownerReference", "owner.network.azure.compromised"],
  { skipTargetDigestRecompute: true },
);
assert.equal(
  checkById(targetMismatch, CONNECTIVITY_CHECK_IDS.targetIntegrityVerified)
    .classification,
  "fail",
);
assert.notEqual(targetMismatch.planDigest, ready.planDigest);
assert.notEqual(
  targetMismatch.identityBindings.connectivityIdentityDigest,
  ready.identityBindings.connectivityIdentityDigest,
);
for (const [path, value] of [
  ["target.dnsTargetEvidence.forwarding.loopDetected", true],
  ["target.identityTargetEvidence.federation.subject", "repo:other/app:environment:prod"],
  ["target.egressTargetEvidence.allowlist.0.port", 8443],
]) {
  const mismatched = planWith([path, value], { skipTargetDigestRecompute: true });
  assert.equal(
    checkById(mismatched, CONNECTIVITY_CHECK_IDS.targetIntegrityVerified)
      .classification,
    "fail",
    `${path}: every target evidence surface must be integrity-bound`,
  );
}

// Region mismatch invalidates the target binding and the identity.
const regionMutation = planWith([
  "target.connectivityTargetEvidence.region",
  "westeurope",
]);
assert.equal(
  checkById(regionMutation, CONNECTIVITY_CHECK_IDS.targetBound).classification,
  "fail",
);
assert.notEqual(regionMutation.planDigest, ready.planDigest);
assert.notEqual(
  regionMutation.identityBindings.connectivityIdentityDigest,
  ready.identityBindings.connectivityIdentityDigest,
);

// Requirements, transition, and integration changes each reproduce a new
// connectivity identity so downstream bindings stay traceable.
const requirementsMutation = planWith(["requirements.maxRpoMinutes", 5]);
assert.notEqual(requirementsMutation.planDigest, ready.planDigest);
assert.notEqual(
  requirementsMutation.identityBindings.requirementsDigest,
  ready.identityBindings.requirementsDigest,
);
const transitionMutation = planWith([
  "transition.cutoverReference",
  "runbook.connectivity.cutover.orders.v2",
]);
assert.notEqual(
  transitionMutation.identityBindings.transitionDigest,
  ready.identityBindings.transitionDigest,
);
const integrationMutation = planWith(["integration", null]);
assert.notEqual(
  integrationMutation.identityBindings.integrationDigest,
  ready.identityBindings.integrationDigest,
);

// Every integration binding digest changes independently, keeping the
// existing workload, region, IaC, readiness, manifest, approval,
// PostgreSQL migration, and container image/CI migration lineage distinct
// but consistently traceable.
for (const field of [
  "workloadProfilePlanDigest",
  "regionalPlanDigest",
  "iacPlanDigest",
  "readinessEvidenceDigest",
  "deploymentManifestDigest",
  "deploymentApprovalDigest",
  "postgresqlMigrationIdentityDigest",
  "containerImageCicdPlanDigest",
]) {
  const mutated = planWith([
    `integration.${field}`,
    `sha256:${"9".repeat(64)}`,
  ]);
  assert.notEqual(
    mutated.identityBindings.integrationDigest,
    ready.identityBindings.integrationDigest,
    `${field}: mutating the integration digest must change the integration binding`,
  );
}

// Secret-bearing keys and values fail closed before evaluation.
const secretKey = structuredClone(base);
secretKey.sourceAssessment.governance.owner.accessKey = "not-allowed";
assert.throws(
  () => planConnectivity(secretKey),
  /connectivity\.identity\.secret-material/,
);
const secretValue = structuredClone(base);
secretValue.sourceAssessment.network.gateways[0].reference =
  `https://ci-user:${["raw", "secret"].join("-")}@source.example/gateway`;
assert.throws(
  () => planConnectivity(secretValue),
  /connectivity\.identity\.secret-material/,
);

// The CLI reads local JSON and writes JSON to standard output only.
const temporaryDirectory = mkdtempSync(
  join(tmpdir(), "sslz-connectivity-plan-"),
);
const inputPath = join(temporaryDirectory, "input.json");
const blockedInputPath = join(temporaryDirectory, "blocked-input.json");
writeFileSync(inputPath, `${JSON.stringify(base)}\n`);
const blockedInput = structuredClone(base);
blockedInput.sourceAssessment.governance.sourceOfTruth = "ambiguous";
writeFileSync(blockedInputPath, `${JSON.stringify(blockedInput)}\n`);
const before = readdirSync(temporaryDirectory).sort();
const cli = spawnSync(
  process.execPath,
  [script, "plan", "--input", inputPath, "--output", "json"],
  { cwd: temporaryDirectory, encoding: "utf8" },
);
assert.equal(cli.status, 0, cli.stderr);
assert.deepEqual(readdirSync(temporaryDirectory).sort(), before);
assert.deepEqual(JSON.parse(cli.stdout), ready);

const blocked = spawnSync(
  process.execPath,
  [script, "plan", "--input", blockedInputPath, "--output", "json"],
  {
    cwd: temporaryDirectory,
    encoding: "utf8",
    env: { ...process.env },
  },
);
assert.equal(blocked.status, 1, blocked.stderr);
assert.equal(JSON.parse(blocked.stdout).status, "blocked");

// Every requirements policy boolean is a hard constant; loosening any of
// them must be rejected before evaluation, never silently accepted.
for (const path of [
  "requirements.requireSymmetricRouting",
  "requirements.requireUniqueRouteOwnership",
  "requirements.blockDefaultRoutes",
  "requirements.requireGatewayRedundancy",
  "requirements.requireExplicitFirewallIntent",
  "requirements.requireOidcFederation",
  "requirements.blockLongLivedSecrets",
  "requirements.requireLeastPrivilege",
  "requirements.requireEnvironmentSeparation",
  "requirements.requireBoundedEgress",
  "requirements.requireDefaultDenyEgress",
  "requirements.requireResolverReachability",
  "requirements.requireDnsLoopPrevention",
  "requirements.requireTelemetry",
  "requirements.requireRecoveryPlan",
  "requirements.requireRollbackPlan",
  "requirements.requireOwnerConfirmation",
]) {
  const unsafePolicy = structuredClone(base);
  setPath(unsafePolicy, path, false);
  assert.throws(
    () => planConnectivity(unsafePolicy),
    /expected constant true/,
    `${path}: loosening a hard-coded policy constant must be rejected`,
  );
}

// The planner surface performs no execution and emits no commands.
const source = readFileSync(script, "utf8");
assert.doesNotMatch(source, /node:(?:child_process|http|https|net|tls|dns)/);
assert.doesNotMatch(
  source,
  /\b(?:writeFile|appendFile|mkdir|rm|unlink|rename|copyFile)(?:Sync)?\b/,
);
assert.doesNotMatch(
  source,
  /\b(?:gcloud|terraform|bicep|kubectl|helm|dig|nslookup|traceroute|ping|curl|ssh|openssl)\b/,
);
assert.doesNotMatch(
  JSON.stringify(ready),
  /ci-user|BEGIN [A-Z ]+PRIVATE KEY/,
);

// C3 (Phase B2): an assessment observed after planningAt is current; one past the age window or expired is not.
{
  const at = (hours) => new Date(Date.parse(base.planningAt) + hours * 3600 * 1000).toISOString().replace(".000Z", "Z");
  const basePlan = planWith();
  const assessment = (plan) => checkById(plan, "migration.connectivity.assessment-current");
  assert.equal(assessment(basePlan).freshness, "current");
  const later = planWith(["sourceAssessment.observedAt", at(0.25)], ["sourceAssessment.expiresAt", at(24)]);
  assert.equal(assessment(later).freshness, "current", "Evidence observed after planningAt is current.");
  assert.equal(assessment(later).classification, assessment(basePlan).classification);
  assert.equal(later.status, basePlan.status);
  const old = planWith(["sourceAssessment.observedAt", at(-base.maxAssessmentAgeHours - 1)], ["sourceAssessment.expiresAt", at(24)]);
  assert.equal(assessment(old).freshness, "stale");
  const expiredBeforeObserved = planWith(["sourceAssessment.observedAt", at(0.25)], ["sourceAssessment.expiresAt", at(0.1)]);
  assert.equal(assessment(expiredBeforeObserved).freshness, "stale");
}

// B3-4: the digest entry point computes the integrity claims from founder-provided files, and a plan built with
// them verifies both claims. A changed file no longer matches.
{
  const digestDirectory = resolve(".sslz/generated", `tests-connectivity-digest-${process.pid}`);
  mkdirSync(digestDirectory, { recursive: true });
  try {
    const sourcePath = join(digestDirectory, "source-assessment.json");
    const targetPath = join(digestDirectory, "target.json");
    writeFileSync(sourcePath, JSON.stringify(base.sourceAssessment, null, 2));
    writeFileSync(targetPath, JSON.stringify(base.target));
    const digestRun = spawnSync(
      process.execPath,
      ["scripts/startup-connectivity-digest.mjs", "digest", "--source-assessment", sourcePath, "--target", targetPath],
      { encoding: "utf8" },
    );
    assert.equal(digestRun.status, 0, digestRun.stderr);
    const { integrityClaims } = JSON.parse(digestRun.stdout);
    assert.deepEqual(integrityClaims, {
      sourceAssessmentDigestClaim: connectivityPlanDigest(base.sourceAssessment),
      targetEvidenceDigestClaim: connectivityPlanDigest(base.target),
    });
    const claimed = structuredClone(base);
    claimed.integrityClaims = integrityClaims;
    const claimedPlan = planConnectivity(claimed);
    assert.equal(JSON.stringify(claimedPlan), JSON.stringify(planConnectivity(withFreshDigests(structuredClone(base)))));
    const changed = structuredClone(base.target);
    changed.regionPolicy.allowedRegions = [...changed.regionPolicy.allowedRegions, "westus3"];
    writeFileSync(targetPath, JSON.stringify(changed));
    const changedRun = spawnSync(
      process.execPath,
      ["scripts/startup-connectivity-digest.mjs", "digest", "--source-assessment", sourcePath, "--target", targetPath],
      { encoding: "utf8" },
    );
    assert.notEqual(JSON.parse(changedRun.stdout).integrityClaims.targetEvidenceDigestClaim, integrityClaims.targetEvidenceDigestClaim);
    const outside = spawnSync(
      process.execPath,
      ["scripts/startup-connectivity-digest.mjs", "digest", "--source-assessment", "/etc/hostname", "--target", targetPath],
      { encoding: "utf8" },
    );
    assert.equal(outside.status, 2, "Files outside the repository are refused.");
  } finally {
    rmSync(digestDirectory, { recursive: true, force: true });
  }
}

// B5: a database that stays in the source cloud needs reachability evidence, not an Azure private endpoint; one that
// moves to Azure still needs the endpoint.
{
  const privateEndpoint = "migration.connectivity.private-endpoint-ready";
  const staying = {
    service: "cloud-sql",
    kind: "private-endpoint",
    reference: "privateaccess.gcp.cloudsql",
    location: "source-cloud",
    sourceCloudAccess: {
      privateIp: "10.20.8.3",
      dnsName: "db.contoso.internal",
      dnsResolvesTo: "10.20.8.3",
      firewallRule: { reference: "firewall.gcp.cloudsql-from-aks", allowsFrom: ["10.40.0.0/20"], port: 5432, protocol: "tcp" },
    },
  };
  const access = (entry) => ["sourceAssessment.network.privateAccess", [entry]];
  const passed = planWith(access(staying));
  validateDocument(outputSchema, passed);
  assert.equal(checkById(passed, privateEndpoint).classification, "pass", "No Azure endpoint needed for a database staying in the source cloud.");
  const moving = planWith(access({ service: "cloud-sql", kind: "private-endpoint", reference: "privateaccess.gcp.cloudsql" }));
  assert.equal(checkById(moving, privateEndpoint).classification, "fail", "A database moving to Azure still needs its endpoint.");
  assert.match(checkById(moving, privateEndpoint).summary, /missing an exact target match: private-endpoint:cloud-sql/);
  const gaps = [
    [{ privateIp: "10.99.8.3", dnsResolvesTo: "10.99.8.3" }, /private IP 10\.99\.8\.3 is outside the ranges advertised over the link \(10\.20\.0\.0\/16\)/],
    [{ dnsResolvesTo: "10.20.8.4" }, /db\.contoso\.internal must be in a source-authoritative zone and resolve to 10\.20\.8\.3/],
    [{ dnsName: "db.elsewhere.example" }, /must be in a source-authoritative zone/],
    [
      { firewallRule: { ...staying.sourceCloudAccess.firewallRule, allowsFrom: ["10.40.1.0/24"] } },
      /must admit the SSLZ AKS subnet 10\.40\.0\.0\/20; it admits 10\.40\.1\.0\/24/,
    ],
  ];
  for (const [change, message] of gaps) {
    const plan = planWith(access({ ...staying, sourceCloudAccess: { ...staying.sourceCloudAccess, ...change } }));
    assert.equal(checkById(plan, privateEndpoint).classification, "fail");
    assert.match(checkById(plan, privateEndpoint).summary, message);
  }
  const noSplitHorizon = planWith(access(staying), ["sourceAssessment.dns.forwarding.splitHorizon", false]);
  assert.match(checkById(noSplitHorizon, privateEndpoint).summary, /split-horizon DNS must be on in both clouds/);
  const { sourceCloudAccess, ...withoutEvidence } = staying;
  const noEvidence = planWith(access(withoutEvidence));
  assert.match(checkById(noEvidence, privateEndpoint).summary, /no private IP, DNS or firewall evidence/);
}

// D8 (B5-1, B5-2): the link lifecycle. Scenario 3 (AKS in Azure, Cloud SQL staying in Google Cloud over an HA VPN) is
// a permanent link: it passes with no coexistence window and no runner egress, because CI/CD does not deploy across
// the link. The same evidence as a migration keeps today's checks.
{
  const transitionBounded = "migration.connectivity.transition-bounded";
  const boundedAllowlist = "migration.egress.bounded-allowlist";
  const scenario3 = (transition, changeSource, changeInput) =>
    planConnectivity(scenario3ConnectivityInput(transition, changeSource, changeInput));

  const permanent = scenario3({});
  validateDocument(outputSchema, permanent);
  assert.deepEqual(
    permanent.checks.filter(({ classification }) => classification !== "pass").map(({ id, summary }) => `${id}: ${summary}`),
    [],
    "Scenario 3 as a permanent link passes every check.",
  );
  assert.equal(permanent.status, "ready");
  assert.equal(permanent.transition.lifecycle, "permanent");
  assert.equal(permanent.transition.cicdDeploysAcrossLink, false);
  assert.match(checkById(permanent, transitionBounded).summary, /Permanent link: there is no coexistence window to end/);
  assert.match(permanent.transition.rationale[0], /permanent link/);

  // Permanent, but CI/CD deploys across the link: the runners need egress, and the check names it.
  const cicd = scenario3({ cicdDeploysAcrossLink: true });
  assert.equal(cicd.status, "blocked");
  assert.equal(checkById(cicd, boundedAllowlist).classification, "fail");
  assert.match(
    checkById(cicd, boundedAllowlist).summary,
    /Egress across the link is missing for: runner \(source side\), runner \(Azure side\)\. CI\/CD deploys across this permanent link/,
  );
  assert.doesNotMatch(checkById(cicd, boundedAllowlist).summary, /broad destination/, "B5-2: no misleading broad-destination text.");

  // A permanent link with a coexistence window is a contradiction.
  const windowed = scenario3({ coexistenceWindowMinutes: 2880 });
  assert.match(checkById(windowed, transitionBounded).summary, /A permanent link has no coexistence window; set coexistenceWindowMinutes to 0/);

  // A permanent link must say whether CI/CD deploys across it.
  assert.throws(() => scenario3({ cicdDeploysAcrossLink: undefined }), /cicdDeploysAcrossLink is required for a permanent link/);

  // The same evidence as a migration keeps today's checks: a bounded window and runner egress on both sides.
  const migration = scenario3({ lifecycle: "migration", cicdDeploysAcrossLink: undefined });
  assert.equal(migration.status, "blocked");
  assert.equal(migration.transition.cicdDeploysAcrossLink, true);
  assert.deepEqual(
    migration.checks.filter(({ classification }) => classification !== "pass").map(({ id }) => id).sort(),
    [transitionBounded, boundedAllowlist].sort(),
  );
  assert.match(checkById(migration, transitionBounded).summary, /^The coexistence window is not bounded\.$/);
  assert.match(checkById(migration, boundedAllowlist).summary, /runner \(source side\), runner \(Azure side\)\. A migration link needs runner egress/);
  const migrationWithWindow = scenario3({ lifecycle: "migration", cicdDeploysAcrossLink: undefined, coexistenceWindowMinutes: 2880 });
  assert.equal(checkById(migrationWithWindow, transitionBounded).classification, "pass");

  // The lifecycle is covered by the plan's integrity binding: changing it changes the transition digest and the plan digest.
  assert.notEqual(migration.identityBindings.approval.transitionDigest, permanent.identityBindings.approval.transitionDigest);
  assert.notEqual(migration.planDigest, permanent.planDigest);
  assert.notEqual(cicd.identityBindings.approval.transitionDigest, permanent.identityBindings.approval.transitionDigest);

  // D9: the plan carries the remote side for the landing zone's network rules, bound by the plan digest.
  assert.deepEqual(permanent.remoteNetwork, {
    prefixes: ["10.50.0.0/16"],
    allowedOutbound: [{ destination: "10.50.8.3/32", port: 5432, protocol: "tcp", reference: "synthetic.egress.azure.aks-to-cloudsql" }],
  });

  // D9: the egress prefix limit is per side. Scenario 3 passes with /32 on the Azure side (the reviewer's condition) and
  // /30 on the source side (Private Google APIs, 199.36.153.8/30).
  assert.equal(checkById(permanent, boundedAllowlist).classification, "pass");
  const broadAzure = scenario3({}, undefined, (input) => {
    input.target.egressTargetEvidence.allowlist.push({ destination: "10.50.8.0/24", port: 5432, protocol: "tcp", reference: "synthetic.egress.azure.cloudsql-subnet" });
  });
  assert.equal(broadAzure.status, "blocked");
  assert.equal(checkById(broadAzure, boundedAllowlist).classification, "fail");
  assert.match(
    checkById(broadAzure, boundedAllowlist).summary,
    /destination broader than that side's limit \(minimumSourceEgressPrefixLength, minimumAzureEgressPrefixLength\): synthetic\.egress\.azure\.cloudsql-subnet \(Azure side, 10\.50\.8\.0\/24 is broader than \/32\)\./,
  );
  assert.doesNotMatch(checkById(broadAzure, boundedAllowlist).summary, /private-google-apis/);
  // One limit for both clouds (the B5 rerun's /32 everywhere) fails the source side's /30, and names that side.
  const oneLimit = scenario3({}, undefined, (input) => { input.requirements.minimumSourceEgressPrefixLength = 32; });
  assert.equal(checkById(oneLimit, boundedAllowlist).classification, "fail");
  assert.match(checkById(oneLimit, boundedAllowlist).summary, /synthetic\.egress\.gcp\.private-google-apis \(source side, 199\.36\.153\.8\/30 is broader than \/32\)/);

  // D9: egress direction. Source-side egress into the Azure AKS subnet (the reversed B5 entry) is refused, with the reason.
  for (const destination of ["10.10.0.0/20", "10.10.1.0/24"]) {
    const reversed = scenario3({}, (source) => {
      source.egress.allowlist.push({ destination, port: 5432, protocol: "tcp", reference: "synthetic.egress.gcp.cloudsql-from-aks" });
    });
    assert.equal(reversed.status, "blocked");
    assert.equal(checkById(reversed, boundedAllowlist).classification, "fail");
    assert.match(
      checkById(reversed, boundedAllowlist).summary,
      new RegExp(
        `Source-side egress points into the Azure AKS subnet: synthetic\\.egress\\.gcp\\.cloudsql-from-aks \\(to ${destination.replaceAll(".", "\\.")}, inside the Azure AKS subnet 10\\.10\\.0\\.0/20\\)\\. Source-side egress lists traffic leaving the source cloud`,
      ),
    );
  }
  // Source-side egress to another Azure range (outside the AKS subnet) is not a direction error.
  const toAppSubnet = scenario3({}, (source) => {
    source.egress.allowlist.push({ destination: "10.10.16.4/32", port: 443, protocol: "tcp", reference: "synthetic.egress.gcp.to-app" });
  });
  assert.equal(checkById(toAppSubnet, boundedAllowlist).classification, "pass");

  // The example input is a migration and still passes as before.
  assert.equal(planWith().transition.lifecycle, "migration");
  assert.equal(planWith().status, "ready");
  // An input without a lifecycle is refused.
  const { lifecycle, ...withoutLifecycle } = base.transition;
  assert.throws(() => planWith(["transition", withoutLifecycle]), /lifecycle/);
}

console.log(
  `Connectivity, DNS, identity, and egress planner tests passed for ${scenarios.length} synthetic scenarios.`,
);
