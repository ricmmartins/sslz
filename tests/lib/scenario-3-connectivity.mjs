// Scenario 3 (AKS in Azure, Cloud SQL staying in Google Cloud over an HA VPN) as a connectivity plan input, built from
// the synthetic scenario files and the example input's remaining sections. A permanent link with no CI/CD across it.
// Shared by the connectivity planner test (D8) and the IaC input builder test (D9).

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { connectivityPlanDigest } from "../../scripts/startup-connectivity-plan.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (path) => JSON.parse(readFileSync(resolve(root, path), "utf8"));
const scenario = (name) => read(`tests/harness/scenarios/scenario-3-${name}.synthetic.json`);

// transition: changes to the transition (an undefined value removes that field). changeSource: edits the source
// assessment before the integrity claims are computed; changeInput: edits the whole input (the target included), also
// before them.
export function scenario3ConnectivityInput(transition = {}, changeSource = () => {}, changeInput = () => {}) {
  const input = read("agent/examples/connectivity-plan-input.json");
  input.planId = "scenario-3-gcp-havpn";
  input.planningAt = "2026-12-14T22:00:00Z";
  input.sourceAssessment = scenario("gcp-connectivity-source-assessment");
  changeSource(input.sourceAssessment);
  input.target = scenario("azure-connectivity-target-evidence");
  Object.assign(input.requirements, {
    minimumRoutePrefixLength: 16,
    requiredMtu: 1400,
    acceptableAsns: [64514, 65515],
    // The reviewer's condition: AKS reaches only the Cloud SQL IP (/32). Google Cloud's own egress goes to Private
    // Google APIs, 199.36.153.8/30.
    minimumSourceEgressPrefixLength: 30,
    minimumAzureEgressPrefixLength: 32,
    maxRpoMinutes: 15,
    maxRtoMinutes: 240,
  });
  input.lineage = {
    ...input.lineage,
    lineageId: "lineage.scenario-3.connectivity",
    observedAt: "2026-12-14T21:45:00Z",
    expiresAt: "2026-12-21T12:00:00Z",
  };
  input.transition = {
    lifecycle: "permanent",
    cicdDeploysAcrossLink: false,
    strategy: "auto",
    coexistenceWindowMinutes: 0,
    validationReference: "runbook.lumora.vpn-validate",
    cutoverReference: "none.lumora.no-cutover",
    trafficShiftReference: "none.lumora.no-traffic-shift",
    blastRadiusReference: "pending.lumora.blastradius-runbook",
    rollbackPlan: {
      ownerReference: "owner.lumora.cto",
      rollbackWindowMinutes: 240,
      conditions: ["rollback.p95-rtt.over-15ms", "rollback.bgp.tunnel-down"],
      failbackSourceOfTruth: "source-network",
      stepReferences: ["runbook.lumora.vpn-rollback"],
    },
    ...transition,
  };
  for (const [key, value] of Object.entries(input.transition)) if (value === undefined) delete input.transition[key];
  changeInput(input);
  input.integrityClaims.sourceAssessmentDigestClaim = connectivityPlanDigest(input.sourceAssessment);
  input.integrityClaims.targetEvidenceDigestClaim = connectivityPlanDigest(input.target);
  return input;
}
