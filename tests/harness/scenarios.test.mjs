#!/usr/bin/env node
// Checks the synthetic Phase B3 scenario inputs: each is marked synthetic, fits its SSLZ schema when placed in the
// matching planner input, and the planner accepts it. These files are fictitious and never evidence of a real tenant.

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { planConnectivity } from "../../scripts/startup-connectivity-plan.mjs";
import { planContainerImageCicd } from "../../scripts/startup-container-image-cicd-plan.mjs";
import { planPostgresqlMigration } from "../../scripts/startup-postgresql-migration-plan.mjs";
import { validateDocument } from "../../scripts/validate-agent-contracts.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const scenarios = join(root, "tests/harness/scenarios");
const load = (path) => JSON.parse(readFileSync(resolve(root, path), "utf8"));
const scenario = (name) => load(`tests/harness/scenarios/${name}`);

// 1. Every file is visibly synthetic: by name, and in every reference it carries.
const files = readdirSync(scenarios).filter((name) => name.endsWith(".json"));
assert.equal(files.length, 5);
for (const name of files) {
  assert.match(name, /\.synthetic\.json$/, `${name} must be named *.synthetic.json`);
  const text = readFileSync(join(scenarios, name), "utf8");
  assert.doesNotMatch(text, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, `${name} holds a GUID`);
  assert.doesNotMatch(text, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, `${name} holds an email address`);
  const references = [];
  (function walk(node, key) {
    if (Array.isArray(node)) node.forEach((item) => walk(item, key));
    else if (node && typeof node === "object") Object.entries(node).forEach(([k, v]) => walk(v, k));
    else if (typeof node === "string" && /(reference|references|Reference|References|assessmentId)$/.test(key)) references.push(node);
  })(JSON.parse(text), "");
  for (const reference of references) {
    assert.match(reference, /^synthetic\./, `${name}: reference ${reference} is not marked synthetic`);
  }
}

// 2. Scenario 2: the RDS source assessment matches the fact sheet and the PostgreSQL migration planner accepts it.
const rds = scenario("scenario-2-rds-source-assessment.synthetic.json");
assert.deepEqual(rds.engine, { family: "postgresql", major: 15, minor: 8 });
assert.equal(rds.size.usedGiB, 38);
assert.equal(rds.inventory.tables.length, 142);
assert.equal(rds.inventory.indexes.reduce((sum, { count }) => sum + count, 0), 310);
assert.equal(rds.security.roles.length, 6);
assert.deepEqual(rds.extensions.map(({ name, version }) => `${name} ${version}`), ["vector 0.7.0", "pg_trgm 1.6"]);
assert.equal(rds.workload.peakConnections, 180);
assert.equal(rds.workload.peakTps, 900);
const migrationInput = { ...load("agent/examples/postgresql-migration-plan-input.json"), sourceAssessment: rds, planningAt: "2026-12-14T10:00:00Z" };
validateDocument(load("agent/schemas/postgresql-migration-plan-input.schema.json"), migrationInput);
validateDocument(load("agent/schemas/postgresql-migration-plan.schema.json"), planPostgresqlMigration(migrationInput));

// 3. Scenario 2: the ECR and CI/CD source assessment fits the container image planner.
const ecr = scenario("scenario-2-ecr-cicd-source-assessment.synthetic.json");
assert.equal(ecr.registry.provider, "aws-ecr");
const cicdInput = { ...load("agent/examples/container-image-cicd-plan-input.json"), sourceAssessment: ecr, planningAt: "2026-12-14T10:00:00Z" };
validateDocument(load("agent/schemas/container-image-cicd-plan-input.schema.json"), cicdInput);
validateDocument(load("agent/schemas/container-image-cicd-plan.schema.json"), planContainerImageCicd(cicdInput));

// 4. Scenario 3: both sides of the HA VPN match the fact sheet and the connectivity planner accepts them.
const gcp = scenario("scenario-3-gcp-connectivity-source-assessment.synthetic.json");
const azure = scenario("scenario-3-azure-connectivity-target-evidence.synthetic.json");
assert.deepEqual(gcp.network.cidrs, ["10.50.0.0/16"]);
assert.equal(gcp.network.gateways[0].bgpAsn, 64514);
assert.equal(gcp.network.gateways[0].mtu, 1400);
assert.deepEqual(azure.connectivityTargetEvidence.azureCidrs, ["10.10.0.0/16"]);
assert.equal(azure.connectivityTargetEvidence.bgpAsn, 65515);
assert.equal(azure.connectivityTargetEvidence.mtu, 1400);
// D9: Google Cloud egress is traffic leaving Google Cloud (here to Private Google Access), never into the AKS subnet.
assert.deepEqual(gcp.egress.allowlist.map(({ port, protocol }) => `${protocol}/${port}`), ["tcp/443"]);
assert.equal(gcp.dns.zones[0].name, "db.lumora.internal");
// B4-10: split-horizon DNS on both sides, or the connectivity planner's DNS forwarding check can never pass.
assert.equal(gcp.dns.forwarding.splitHorizon, true);
assert.equal(gcp.dns.forwarding.conditionalForwardingConfigured, true);
const connectivityInput = {
  ...load("agent/examples/connectivity-plan-input.json"),
  sourceAssessment: gcp,
  target: azure,
  planningAt: "2026-12-14T10:00:00Z",
};
validateDocument(load("agent/schemas/connectivity-plan-input.schema.json"), connectivityInput);
validateDocument(load("agent/schemas/connectivity-plan.schema.json"), planConnectivity(connectivityInput));

// 5. Scenario 3: measured latency. No SSLZ schema has a latency field yet, so the shape is checked here.
const latency = scenario("scenario-3-latency-measurements.synthetic.json");
assert.equal(latency.synthetic, true);
assert.match(latency.description, /^SYNTHETIC\./);
const { results } = latency;
assert.equal(results.samples, 600);
assert(results.minMilliseconds <= results.p50Milliseconds && results.p50Milliseconds <= results.p95Milliseconds);
assert(results.p95Milliseconds <= results.p99Milliseconds && results.p99Milliseconds <= results.maxMilliseconds);
assert(results.p95Milliseconds < latency.budgetMilliseconds, "The scenario's measured p95 RTT is under the 15 ms budget.");
assert.equal(latency.to.port, 5432);
assert(Date.parse(latency.expiresAt) - Date.parse(latency.observedAt) <= 168 * 3600 * 1000);

// B3-12: the files match the scenario, not the repository example. Central US is the Azure region; the Azure side
// carries no example leftovers (route owner, egress range, NVA); the GCP rule admits only the AKS node subnet the
// recorded review names; and the evidence is not stamped in the future of when it was written.
const azureTarget = scenario("scenario-3-azure-connectivity-target-evidence.synthetic.json");
const gcpSource = scenario("scenario-3-gcp-connectivity-source-assessment.synthetic.json");
assert.deepEqual(azureTarget.regionPolicy.allowedRegions, ["centralus"]);
assert.equal(azureTarget.connectivityTargetEvidence.region, "centralus");
assert.equal(latency.from.region, "centralus");
assert.deepEqual(azureTarget.connectivityTargetEvidence.routing.routeOwners.map(({ prefix }) => prefix), azureTarget.connectivityTargetEvidence.azureCidrs);
assert.notEqual(azureTarget.connectivityTargetEvidence.firewallPolicy.enforcementPoint, "nva");
assert.deepEqual(azureTarget.egressTargetEvidence.allowlist.map(({ destination, port }) => `${destination}:${port}`), [`${latency.to.address}/32:5432`]);
// The AKS-to-Cloud SQL flow is admitted by the Google Cloud firewall rule for Cloud SQL, from the AKS subnet.
const cloudSql = gcpSource.network.privateAccess.find(({ service }) => service === "cloud-sql");
assert.deepEqual(cloudSql.sourceCloudAccess.firewallRule.allowsFrom, [latency.from.subnet]);
assert.equal(cloudSql.sourceCloudAccess.firewallRule.port, 5432);
assert.equal(cloudSql.sourceCloudAccess.privateIp, latency.to.address);
const authoredBy = Date.parse("2026-12-14T15:00:00Z");
for (const name of files) {
  (function walk(node) {
    if (Array.isArray(node)) node.forEach(walk);
    else if (node && typeof node === "object") {
      if (typeof node.observedAt === "string") assert(Date.parse(node.observedAt) <= authoredBy, `${name}: observedAt in the future`);
      Object.values(node).forEach(walk);
    }
  })(scenario(name));
}

console.log("Synthetic scenario inputs are valid.");
