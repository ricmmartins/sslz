// B3-9 and B3-13: planners save their full plan to a file under .sslz/generated/ (--save) and print a short summary,
// so no client truncates a long plan and the IaC input builder can read the saved plans instead of the agent piping
// large JSON. This module is the only place a planner writes; the planners themselves stay local and read-only.

import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { redact } from "./target-binding.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const generatedRoot = resolve(root, ".sslz/generated");

function insideGenerated(path, label) {
  const absolute = resolve(root, path);
  const fromGenerated = relative(generatedRoot, absolute);
  if (!fromGenerated || fromGenerated.startsWith("..") || fromGenerated.startsWith(sep) || /^[A-Za-z]:/.test(fromGenerated)) {
    throw new Error(`${label} must be inside .sslz/generated/.`);
  }
  if (!absolute.endsWith(".json")) {
    throw new Error(`${label} must be a .json file.`);
  }
  return absolute;
}

// Refuses any symbolic link between the repository and the target, so a planted link cannot redirect the write.
function assertNoLinks(absolute) {
  let current = root;
  for (const part of relative(root, absolute).split(sep)) {
    current = resolve(current, part);
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) {
      throw new Error("The --save path must not pass through a symbolic link.");
    }
  }
}

// Writes one plan atomically. A plan is regenerated from its inputs, so an existing plan file is replaced.
function savePlan(path, document) {
  const absolute = insideGenerated(path, "--save");
  assertNoLinks(absolute);
  mkdirSync(dirname(absolute), { recursive: true, mode: 0o700 });
  assertNoLinks(absolute);
  if (!realpathSync(dirname(absolute)).startsWith(realpathSync(generatedRoot))) {
    throw new Error("--save must be inside .sslz/generated/.");
  }
  // B4-2: saved with role tokens in place of the session target's IDs.
  const content = `${JSON.stringify(redact(document), null, 2)}\n`;
  const temporary = `${absolute}.${process.pid}.tmp`;
  const descriptor = openSync(temporary, "wx", 0o600);
  try {
    writeSync(descriptor, content);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  try {
    renameSync(temporary, absolute);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  return {
    savedTo: relative(root, absolute).split(sep).join("/"),
    sha256: createHash("sha256").update(content).digest("hex"),
  };
}

const failing = (checks) =>
  checks
    .filter(({ classification }) => ["fail", "unresolved"].includes(classification))
    .map(({ id, summary }) => ({ id, summary }));

const SUMMARIES = {
  workload: (plan) => ({
    status: plan.status,
    computeProfile: plan.computeProfile ?? null,
    profileExtensions: plan.profileExtensions ?? [],
    aksIngress: plan.aksIngress ? plan.aksIngress.mode ?? "set" : null,
    unresolvedDecisions: (plan.unresolvedDecisions ?? []).map(({ id, severity, question }) => ({ id, severity, question })),
    architectureReview: plan.architectureReview?.status ?? null,
  }),
  regional: (plan) => ({
    status: plan.status,
    requestedRegionalMode: plan.requestedRegionalMode,
    selectedPrimary: plan.selectedPrimary?.region ?? null,
    secondaryRecommendation: plan.secondaryRecommendation?.region ?? null,
    deploymentBlockers: (plan.deploymentBlockers ?? []).map(({ region, role, id, summary, limitedBy }) => ({
      region,
      role,
      id,
      limitedBy,
      summary,
    })),
    reviewItems: plan.reviewItems.map(({ region, role, id, summary }) => ({ region, role, id, summary })),
    notSelected: [...plan.rankedCandidates, ...plan.secondaryCandidates]
      .filter(({ disposition }) => disposition !== "eligible")
      .map(({ region, role, disposition, checks }) => ({ region, role, disposition, checks: failing(checks) })),
    requiredActions: plan.requiredActions.map(({ id, summary }) => ({ id, summary })),
    unresolvedDecisions: plan.unresolvedDecisions.map(({ id, severity, question }) => ({ id, severity, question })),
  }),
  postgresql: (plan) => ({
    status: plan.status,
    targetRegion: plan.targetRegion,
    selectedRegion: plan.selectedRegion,
    fallback: plan.fallback.required ? { from: plan.fallback.fromRegion, to: plan.fallback.toRegion, why: plan.fallback.rationale } : null,
    deploymentBlockers: plan.deploymentBlockers ?? [],
    reviewItems: plan.reviewItems ?? [],
    notSelected: plan.candidates
      .filter(({ disposition }) => disposition !== "eligible")
      .map(({ region, disposition, reasons }) => ({
        region,
        disposition,
        reasons: reasons.filter(({ classification }) => classification !== "review").map(({ code, summary }) => ({ code, summary })),
      })),
  }),
};

// B4-4: the connectivity plan is about 28 KB; the summary keeps the status, every check that is not a pass and the
// decisions left open.
SUMMARIES.connectivity = (plan) => ({
  status: plan.status,
  transition: { requested: plan.transition.requested, selected: plan.transition.selected },
  target: { region: plan.target.region, gatewayKind: plan.target.gatewayKind },
  checks: {
    total: plan.checks.length,
    passed: plan.checks.filter(({ classification }) => classification === "pass").length,
  },
  notPassed: plan.checks
    .filter(({ classification }) => classification !== "pass")
    .map(({ id, classification, summary }) => ({ id, classification, summary })),
  unresolvedDecisions: plan.transitionPlan.unresolvedDecisions,
});

// The short summary a planner prints after --save. The full plan stays in the saved file.
function planSummary(kind, plan, saved) {
  return {
    kind: `sslz-${kind}-plan-summary`,
    savedTo: saved.savedTo,
    sha256: saved.sha256,
    note: "Short summary. The full plan is in the saved file; read it with the read tool.",
    ...SUMMARIES[kind](plan),
    azureOperations: "none",
  };
}

export { planSummary, savePlan };
