#!/usr/bin/env node
// B3-13, B3-9, B3-6, B3-1, B3-17, B3-19, B3-14: the file-based path from saved plans to generated IaC at Phase B3
// scenario 1 size (AKS + PostgreSQL + Foundry, Central US, production short of DDSv5 quota). Every step is one
// command with short arguments: inputs written with --answers-file or --answers, planners saving with --save and
// printing a short summary, the builder assembling the generator input from the saved files, and the generator
// running on it. Uses the sanitized live evidence capture; no Azure call.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { collect } from "../scripts/startup-regional-evidence.mjs";
import { planWorkload } from "../scripts/startup-workload-plan.mjs";
import { validateDocument } from "../scripts/validate-agent-contracts.mjs";
import { environmentVnetCidrsFor, planDigest } from "../scripts/startup-iac-plan.mjs";
import { rehydrate, writeTargetFile } from "../scripts/target-binding.mjs";
import { planConnectivity } from "../scripts/startup-connectivity-plan.mjs";
import { azureCliInvocation } from "../scripts/azure-cli-invocation.mjs";
import { evaluateString, toTemplateJson } from "./lib/arm-expressions.mjs";
import { scenario3ConnectivityInput } from "./lib/scenario-3-connectivity.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (path) => JSON.parse(readFileSync(resolve(root, path), "utf8"));
const live = readJson("tests/fixtures/regional-evidence/live-2026-12-13.json");
const out = `.sslz/generated/tests-iac-build-${process.pid}`;
const outPath = resolve(root, out);
const planningAt = "2026-12-13T11:00:00Z";
const TENANT = "00000000-0000-4000-8000-0000000000aa";
// B4-2: the session target as the launcher saves it, with the tenant the preflight records.
const targetFile = resolve(outPath, "private/target.json");
const env = {
  PATH: process.env.PATH,
  SSLZ_PROD_SUBSCRIPTION_ID: live.subscriptions.prod,
  SSLZ_NONPROD_SUBSCRIPTION_ID: live.subscriptions.nonprod,
  SSLZ_TARGET_FILE: targetFile,
};
const commands = [];

function node(script, args) {
  commands.push([`scripts/${script}`, ...args].join(" "));
  return spawnSync(process.execPath, [resolve(root, "scripts", script), ...args], { cwd: root, env, encoding: "utf8" });
}
function ok(result, label) {
  assert.equal(result.status, 0, `${label}: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

rmSync(outPath, { recursive: true, force: true });
mkdirSync(resolve(outPath, "source"), { recursive: true });
writeTargetFile(
  { prodSubscriptionId: live.subscriptions.prod, nonprodSubscriptionId: live.subscriptions.nonprod, tenantId: TENANT },
  { SSLZ_TARGET_FILE: targetFile },
);
try {
  // Scenario 1: AKS with a public load balancer, PostgreSQL, Foundry; single region; Defender for Resource Manager on.
  const regional = readJson("agent/examples/regional-planning-input.json");
  const workload = regional.startupInput.workload;
  Object.assign(workload, {
    requiresKubernetes: true,
    kubernetesRequirements: ["operator"],
    aksIngress: readJson("agent/examples/aks-ingress-public.json"),
    requiresRelationalDatabase: true,
    usesFoundryModels: true,
    managedModelFit: "yes",
  });
  // B3-11: the founder chose Defender for Servers Plan 1 and an HTTP probe on /healthz.
  workload.aksIngress.healthProbe.requestPath = "/healthz";
  regional.startupInput.security = structuredClone(readJson("agent/examples/startup-input.json").security);
  regional.startupInput.security.defender.paidPlans.defenderForServers = true;
  regional.startupInput.security.defender.serversPlan = "P1";
  regional.startupInput.reliability.rtoMinutes = 60;
  regional.startupInput.reliability.rpoMinutes = 15;
  regional.planningAt = planningAt;
  regional.regionalRequirements.computeSku = "Standard_D4ds_v5";
  regional.regionalRequirements.foundry = [
    { model: "gpt-4.1", deploymentType: "GlobalStandard" },
    { model: "text-embedding-3-small", deploymentType: "GlobalStandard" },
  ];
  regional.workloadPlan = planWorkload(regional.startupInput);
  const postgresql = readJson("agent/examples/postgresql-regional-plan-input.json");
  postgresql.planningAt = planningAt;

  // Evidence from the sanitized capture (production short of quota), saved like the collector's --save.
  process.env.AZURE_CLI_PATH = process.execPath;
  process.env.AZURE_CLI_PREFIX_ARGS = JSON.stringify([resolve(root, "tests/mock-az-regional.mjs")]);
  process.env.AZ_FIXTURE = "live-2026-12-13.json";
  const { document } = collect({
    regionalInput: regional,
    postgresqlInput: postgresql,
    environment: env,
    now: new Date("2026-12-13T10:00:00Z"),
  });
  writeFileSync(resolve(outPath, "regional-evidence.json"), JSON.stringify(document));
  writeFileSync(
    resolve(outPath, "preflight.json"),
    JSON.stringify({ target: { tenantId: TENANT, prodSubscriptionId: live.subscriptions.prod, nonprodSubscriptionId: live.subscriptions.nonprod } }),
  );

  // B3-6: founder-provided answer files are written with --answers-file (no pipe, no redirection).
  writeFileSync(resolve(outPath, "source/startup.json"), JSON.stringify(regional.startupInput));
  writeFileSync(resolve(outPath, "source/regional.json"), JSON.stringify(regional));
  writeFileSync(resolve(outPath, "source/postgresql.json"), JSON.stringify(postgresql));
  for (const [kind, file] of [["startup", "startup"], ["regional", "regional"], ["postgresql", "postgresql"]]) {
    ok(
      node("startup-input-write.mjs", ["--kind", kind, "--output", `${out}/${file}-input.json`, "--answers-file", `${out}/source/${file}.json`]),
      `write ${kind}`,
    );
  }

  // B3-9: the planners save the full plan and print a short summary.
  const workloadSummary = ok(
    node("startup-workload-plan.mjs", ["plan", "--input", `${out}/startup-input.json`, "--save", `${out}/workload-plan.json`]),
    "workload plan",
  );
  assert.equal(workloadSummary.kind, "sslz-workload-plan-summary");
  assert.equal(workloadSummary.computeProfile, "aks");
  const regionalRun = node("startup-regional-plan.mjs", [
    "plan", "--input", `${out}/regional-input.json`, "--evidence", `${out}/regional-evidence.json`,
    "--evidence-environment", "prod", "--save", `${out}/regional-plan-prod.json`,
  ]);
  assert.equal(regionalRun.status, 1, "review-required exits 1, like before");
  const regionalSummary = JSON.parse(regionalRun.stdout);
  const regionalPlan = readJson(`${out}/regional-plan-prod.json`);
  validateDocument(readJson("agent/schemas/regional-capacity-plan.schema.json"), regionalPlan);
  assert.ok(
    regionalRun.stdout.length * 4 < readFileSync(resolve(outPath, "regional-plan-prod.json")).length,
    "The printed summary is a fraction of the saved plan.",
  );
  assert.equal(regionalSummary.savedTo, `${out}/regional-plan-prod.json`);
  // B3-1: production is short of quota in Central US; the plan still selects it and lists the blocker.
  assert.equal(regionalSummary.status, "review-required");
  assert.equal(regionalSummary.selectedPrimary, "centralus");
  assert.deepEqual(
    regionalSummary.deploymentBlockers.map(({ region, limitedBy }) => [region, limitedBy]),
    [["centralus", "standardDDSv5Family vCPUs"]],
  );
  assert.ok(regionalSummary.notSelected.some(({ region }) => region === "eastus2"), "eastus2 stays rejected for zones.");
  const postgresqlRun = node("startup-postgresql-plan.mjs", [
    "plan", "--input", `${out}/postgresql-input.json`, "--evidence", `${out}/regional-evidence.json`,
    "--evidence-environment", "prod", "--save", `${out}/postgresql-plan.json`,
  ]);
  assert.ok([0, 1].includes(postgresqlRun.status), postgresqlRun.stderr);
  assert.equal(JSON.parse(postgresqlRun.stdout).selectedRegion, "centralus");

  // The founder's settings, as a short --answers argument (B3-19: no Terraform state names for Bicep only).
  const settings = {
    schemaVersion: "1.0.0",
    planId: "lumora-centralus-single-region",
    deployment: {
      companyName: "lumora",
      budgetStartDate: "2027-01-01T00:00:00Z",
      monthlyBudgetAmounts: { prod: 3000, nonprod: 1000 },
      deployNetworking: true,
      logRetentionInDays: 90,
      logDailyQuotaGb: 5,
      paidPlans: {
        defenderForServers: true,
        defenderForContainers: false,
        defenderForDatabases: false,
        defenderForKeyVault: false,
        defenderForResourceManager: true,
        defenderForStorage: false,
      },
      services: [
        { type: "Microsoft.ContainerService/managedClusters", purpose: "AKS for the web front end and workers." },
        { type: "Microsoft.DBforPostgreSQL/flexibleServers", purpose: "PostgreSQL with pgvector." },
        { type: "Microsoft.CognitiveServices/accounts", purpose: "Foundry models." },
      ],
    },
  };
  // B3-2: Defender for Resource Manager off is refused with the reason.
  const offSettings = structuredClone(settings);
  offSettings.deployment.paidPlans.defenderForResourceManager = false;
  const refused = node("startup-input-write.mjs", ["--kind", "iac-settings", "--output", `${out}/off.json`, "--answers", JSON.stringify(offSettings)]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /part of the SSLZ security baseline/);
  ok(
    node("startup-input-write.mjs", ["--kind", "iac-settings", "--output", `${out}/iac-settings.json`, "--answers", JSON.stringify(settings)]),
    "write settings",
  );

  // B3-13: the builder assembles the generator input from the saved files.
  const buildArgs = [
    "build", "--workload-plan", `${out}/workload-plan.json`, "--regional-plan", `${out}/regional-plan-prod.json`,
    "--settings", `${out}/iac-settings.json`, "--output", `${out}/iac-input.json`, "--preflight", `${out}/preflight.json`,
  ];
  const noPostgresql = node("startup-iac-input-build.mjs", buildArgs);
  assert.equal(noPostgresql.status, 2);
  assert.match(noPostgresql.stderr, /selects PostgreSQL: pass the saved PostgreSQL plan/);
  // B3-11: settings that contradict the recorded Defender plan are refused.
  const conflicting = structuredClone(settings);
  conflicting.planId = "lumora-conflict";
  conflicting.deployment.defenderForServersPlan = "P2";
  ok(
    node("startup-input-write.mjs", ["--kind", "iac-settings", "--output", `${out}/iac-settings-p2.json`, "--answers", JSON.stringify(conflicting)]),
    "write conflicting settings",
  );
  const conflict = node("startup-iac-input-build.mjs", [
    "build", "--workload-plan", `${out}/workload-plan.json`, "--regional-plan", `${out}/regional-plan-prod.json`,
    "--postgresql-plan", `${out}/postgresql-plan.json`, "--settings", `${out}/iac-settings-p2.json`,
    "--output", `${out}/iac-input-conflict.json`, "--preflight", `${out}/preflight.json`,
  ]);
  assert.equal(conflict.status, 2);
  assert.match(conflict.stderr, /settings say Defender for Servers P2, but the startup input records P1/);
  const built = ok(node("startup-iac-input-build.mjs", [...buildArgs, "--postgresql-plan", `${out}/postgresql-plan.json`]), "build");
  assert.equal(built.carries.defenderForServersPlan, "P1");
  assert.equal(built.schemaVersion, "3.0.0");
  assert.equal(built.carries.terraformBackend, "not set (Bicep only)");
  assert.deepEqual(built.filledFromSession, ["sslz:nonprod-subscription", "sslz:prod-subscription", "sslz:tenant"]);
  assert.equal(built.deploymentBlockers.length, 1);
  const inputSize = statSync(resolve(outPath, "iac-input.json")).size;
  assert.ok(inputSize > 16_000, `Scenario-1-sized generator input (${inputSize} bytes).`);
  const iacInput = readJson(`${out}/iac-input.json`);
  assert.ok(iacInput.postgresqlPlan, "B3-17: the PostgreSQL plan is carried.");

  // The generator runs on it: quota blockers listed, Bicep only, the workload handed over as a spec.
  const generated = ok(
    node("startup-iac-plan.mjs", ["generate", "--input", `${out}/iac-input.json`, "--provider", "bicep", "--output-dir", out]),
    "generate",
  );
  assert.equal(generated.inputContractVersion, "3.0.0");
  assert.equal(generated.scope.generated, "landing-zone-foundation");
  assert.deepEqual(
    generated.quotaBlockers.map(({ source, region, limitedBy }) => [source, region, limitedBy]),
    [["regional-plan", "centralus", "standardDDSv5Family vCPUs"]],
  );
  assert.equal(generated.artifacts.length, 2);
  assert.ok(generated.artifacts.every(({ provider, path }) => provider === "bicep" && existsSync(resolve(root, path))));
  assert.ok(existsSync(resolve(root, generated.scope.workloadHandover)));
  // D6: the founder's choices reach the generated parameters (B3-11, B3-15), AKS gets an undelegated app subnet
  // (B3-16), and production and non-production get distinct address spaces (B3-18).
  const parameters = (name) => readFileSync(resolve(root, generated.artifacts.find(({ path }) => path.endsWith(`/${name}`)).path), "utf8");
  for (const name of ["prod-primary.local.bicepparam", "nonprod-primary.local.bicepparam"]) {
    assert.match(parameters(name), /^param defenderForServersPlan = 'P1'$/m, name);
    assert.match(parameters(name), /^param appSubnetDelegation = 'none'$/m, name);
  }
  const prefix = (name) => /^param vnetAddressPrefix = '([^']+)'$/m.exec(parameters(name))[1];
  assert.notEqual(prefix("prod-primary.local.bicepparam"), prefix("nonprod-primary.local.bicepparam"));
  const handover = readJson(generated.scope.workloadHandover);
  assert.equal(handover.workload.aksHealthProbeRequestPath, "/healthz");
  assert.equal(handover.workload.defenderForServersPlan, "P1");
  const terraform = node("startup-iac-plan.mjs", ["generate", "--input", `${out}/iac-input.json`, "--provider", "terraform", "--output-dir", `${out}-tf`]);
  assert.equal(terraform.status, 2);
  assert.match(terraform.stderr, /Terraform needs its remote state names/);

  // B4-1: the founder's address spaces and the reviewed network design (scenario 3: Azure 10.10.0.0/16, AKS nodes on
  // 10.10.1.0/24, Google Cloud 10.50.0.0/16). The builder runs the generator's checks, so a refusal stops it.
  const design = {
    reference: "Cross-cloud HA VPN design, architecture review 2026-12-10",
    environment: "prod",
    azureRanges: ["10.10.0.0/16"],
    aksNodeRanges: ["10.10.1.0/24"],
    remoteRanges: ["10.50.0.0/16"],
  };
  const networkBuild = (name, network, extra = [], backend = null) => {
    const variant = structuredClone(settings);
    variant.planId = `lumora-net-${name}`;
    variant.deployment.network = network;
    if (backend) variant.deployment.terraformBackend = backend;
    ok(
      node("startup-input-write.mjs", ["--kind", "iac-settings", "--output", `${out}/settings-${name}.json`, "--answers", JSON.stringify(variant)]),
      `write ${name} settings`,
    );
    return node("startup-iac-input-build.mjs", [
      "build", "--workload-plan", `${out}/workload-plan.json`, "--regional-plan", `${out}/regional-plan-prod.json`,
      "--postgresql-plan", `${out}/postgresql-plan.json`, "--settings", `${out}/settings-${name}.json`,
      "--output", `${out}/iac-input-${name}.json`, "--preflight", `${out}/preflight.json`, ...extra,
    ]);
  };
  // The B4 run: the reviewed design recorded, the ranges left at the SSLZ defaults. Refused.
  const defaults = networkBuild("defaults", { reviewedDesign: design });
  assert.equal(defaults.status, 2);
  assert.match(defaults.stderr, /The prod address space 10\.0\.0\.0\/16 \(the SSLZ default address space[^)]*\) is outside the reviewed design's Azure ranges \(10\.10\.0\.0\/16/);
  // Scenario 3's ranges: the VNet fits, but SSLZ's AKS subnet (the first /20) is wider than the reviewed node range.
  const aks = networkBuild("aks", { vnetAddressPrefixes: { prod: "10.10.0.0/16", nonprod: "10.11.0.0/16" }, reviewedDesign: design });
  assert.equal(aks.status, 2);
  assert.match(aks.stderr, /AKS nodes would get addresses in 10\.10\.0\.0\/20, the landing zone's AKS subnet, which is outside the reviewed AKS node ranges \(10\.10\.1\.0\/24/);
  // B5: the refusal says exactly what to change.
  assert.match(
    aks.stderr,
    /widen the reviewed AKS node range to the SSLZ AKS subnet, 10\.10\.0\.0\/20: change the remote firewall rule to admit 10\.10\.0\.0\/20, then set reviewedDesign\.aksNodeRanges to \["10\.10\.0\.0\/20"\]/,
  );
  const overlap = networkBuild("overlap", { vnetAddressPrefixes: { prod: "10.10.0.0/16", nonprod: "10.10.0.0/16" } });
  assert.equal(overlap.status, 2);
  assert.match(overlap.stderr, /production and non-production address spaces overlap: 10\.10\.0\.0\/16 and 10\.10\.0\.0\/16/);
  const remote = networkBuild("remote", {
    vnetAddressPrefixes: { prod: "10.10.0.0/16", nonprod: "10.11.0.0/16" },
    reviewedDesign: { ...design, aksNodeRanges: ["10.10.0.0/20"], remoteRanges: ["10.10.128.0/17"] },
  });
  assert.equal(remote.status, 2);
  assert.match(remote.stderr, /overlaps the reviewed design's remote range 10\.10\.128\.0\/17/);
  // The design updated to admit SSLZ's AKS subnet: generated with the founder's ranges.
  const fits = networkBuild("fits", {
    vnetAddressPrefixes: { prod: "10.10.0.0/16", nonprod: "10.11.0.0/16" },
    reviewedDesign: { ...design, aksNodeRanges: ["10.10.0.0/20"] },
  });
  const fitsBuilt = ok(fits, "build fits");
  assert.equal(fitsBuilt.carries.addressSpaces, "prod 10.10.0.0/16, nonprod 10.11.0.0/16 (founder settings)");
  assert.equal(fitsBuilt.carries.reviewedNetworkDesign, design.reference);
  const fitsGenerated = ok(
    node("startup-iac-plan.mjs", ["generate", "--input", `${out}/iac-input-fits.json`, "--provider", "bicep", "--output-dir", `${out}/net-fits`]),
    "generate fits",
  );
  const fitsParameters = (name) =>
    readFileSync(resolve(root, fitsGenerated.artifacts.find(({ path }) => path.endsWith(`/${name}`)).path), "utf8");
  assert.match(fitsParameters("prod-primary.local.bicepparam"), /^param vnetAddressPrefix = '10\.10\.0\.0\/16'$/m);
  assert.match(fitsParameters("nonprod-primary.local.bicepparam"), /^param vnetAddressPrefix = '10\.11\.0\.0\/16'$/m);
  assert.deepEqual(readJson(fitsGenerated.scope.workloadHandover).landingZone.vnetCidrs, { prod: "10.10.0.0/16", nonprod: "10.11.0.0/16" });
  // Covered by the plan's integrity check: the ranges and the design are in the digest, so an edit to either fails it.
  const fitsModel = rehydrate(fitsGenerated.decisionModel, { tenantId: TENANT, prodSubscriptionId: live.subscriptions.prod, nonprodSubscriptionId: live.subscriptions.nonprod });
  assert.equal(planDigest(fitsModel), fitsGenerated.planDigest);
  assert.equal(fitsModel.regional.network.reviewedDesign.reference, design.reference);
  for (const edit of [
    (model) => { model.regional.environmentVnetCidrs.prod = "10.0.0.0/16"; },
    (model) => { model.regional.network.reviewedDesign.aksNodeRanges = ["10.10.1.0/24"]; },
  ]) {
    const edited = structuredClone(fitsModel);
    edit(edited);
    assert.notEqual(planDigest(edited), fitsGenerated.planDigest);
  }
  // D9: the remote network from scenario 3's saved connectivity plan. The VirtualNetwork service tag includes the VPN's
  // ranges, so the generated NSGs deny Google Cloud's 10.50.0.0/16 and allow only AKS to the Cloud SQL private IP.
  const scenario3Plan = planConnectivity(scenario3ConnectivityInput());
  assert.equal(scenario3Plan.status, "ready");
  writeFileSync(resolve(root, out, "connectivity-plan.json"), `${JSON.stringify(scenario3Plan, null, 2)}\n`);
  const fitsNetwork = { vnetAddressPrefixes: { prod: "10.10.0.0/16", nonprod: "10.11.0.0/16" }, reviewedDesign: { ...design, aksNodeRanges: ["10.10.0.0/20"] } };
  const withRemote = ok(networkBuild("remote-network", fitsNetwork, ["--connectivity-plan", `${out}/connectivity-plan.json`]), "build with the connectivity plan");
  assert.equal(withRemote.carries.remoteNetwork, "deny 10.50.0.0/16; allow tcp 10.50.8.3/32:5432 from AKS (connectivity plan ready)");
  assert.deepEqual(withRemote.reviewItems, []);
  const remoteInput = readJson(`${out}/iac-input-remote-network.json`);
  assert.deepEqual(remoteInput.deployment.network.remoteNetwork, {
    connectivityPlanId: "scenario-3-gcp-havpn",
    connectivityPlanDigest: scenario3Plan.planDigest,
    connectivityPlanStatus: "ready",
    prefixes: ["10.50.0.0/16"],
    allowedOutbound: [{ destination: "10.50.8.3/32", port: 5432, protocol: "tcp" }],
  });
  const remoteGenerated = ok(
    node("startup-iac-plan.mjs", ["generate", "--input", `${out}/iac-input-remote-network.json`, "--provider", "bicep", "--output-dir", `${out}/net-remote`]),
    "generate with the remote network",
  );
  const remoteParameters = (name) =>
    resolve(root, remoteGenerated.artifacts.find(({ path }) => path.endsWith(`/${name}`)).path);
  assert.match(readFileSync(remoteParameters("prod-primary.local.bicepparam"), "utf8"), /^param remoteNetworkPrefixes = \[ '10\.50\.0\.0\/16' \]$/m);
  assert.match(
    readFileSync(remoteParameters("prod-primary.local.bicepparam"), "utf8"),
    /^param remoteNetworkAllowedOutbound = \[ \{ destinationPrefix: '10\.50\.8\.3\/32', port: 5432, protocol: 'Tcp' \} \]$/m,
  );
  // Non-production (outside the reviewed design) denies the remote network and allows nothing.
  assert.match(readFileSync(remoteParameters("nonprod-primary.local.bicepparam"), "utf8"), /^param remoteNetworkPrefixes = \[ '10\.50\.0\.0\/16' \]$/m);
  assert.match(readFileSync(remoteParameters("nonprod-primary.local.bicepparam"), "utf8"), /^param remoteNetworkAllowedOutbound = \[  \]$/m);
  // The generated files compile against the template, and the NSG rules they produce deny 10.50.0.0/16.
  for (const [name, expected] of [
    ["prod-primary.local.bicepparam", ["DenyRemoteNetworkInbound", "AllowRemoteNetworkOutbound1", "DenyRemoteNetworkOutbound"]],
    ["nonprod-primary.local.bicepparam", ["DenyRemoteNetworkInbound", "DenyRemoteNetworkOutbound"]],
  ]) {
    const invocation = azureCliInvocation(["bicep", "build-params", "--file", remoteParameters(name), "--stdout"]);
    const built = spawnSync(invocation.executable, invocation.arguments, { cwd: root, encoding: "utf8", shell: false, maxBuffer: 64 * 1024 * 1024 });
    assert.equal(built.status, 0, built.stderr);
    const { parametersJson, templateJson } = JSON.parse(built.stdout);
    const parameters = Object.fromEntries(Object.entries(JSON.parse(parametersJson).parameters).map(([key, { value }]) => [key, value]));
    const networking = JSON.parse(templateJson).resources.networking.properties.template;
    const rules = toTemplateJson(
      evaluateString("[variables('remoteNetworkAksRules')]", {
        parameters: {
          remoteNetworkPrefixes: parameters.remoteNetworkPrefixes,
          remoteNetworkAllowedOutbound: parameters.remoteNetworkAllowedOutbound,
          aksIngressReservedNsgPriorities: parameters.aksIngressReservedNsgPriorities,
        },
        variables: networking.variables,
        evaluateVariable: (variable) => /^remoteNetwork/.test(variable),
        lambdas: {},
        copyIndexes: {},
      }),
    );
    assert.deepEqual(rules.map(({ name: rule }) => rule), expected, name);
    assert.deepEqual(rules[0].properties.sourceAddressPrefixes, ["10.50.0.0/16"]);
    assert.equal(rules[0].properties.priority, 115);
    assert.deepEqual(rules.at(-1).properties.destinationAddressPrefixes, ["10.50.0.0/16"]);
  }
  // Covered by the plan's integrity check.
  const remoteModel = rehydrate(remoteGenerated.decisionModel, { tenantId: TENANT, prodSubscriptionId: live.subscriptions.prod, nonprodSubscriptionId: live.subscriptions.nonprod });
  assert.equal(planDigest(remoteModel), remoteGenerated.planDigest);
  const editedRemote = structuredClone(remoteModel);
  editedRemote.regional.network.remoteNetwork.prefixes = ["10.60.0.0/16"];
  assert.notEqual(planDigest(editedRemote), remoteGenerated.planDigest);
  // Terraform: the same values, with the flow attributes in the variable's snake_case.
  ok(
    networkBuild("remote-terraform", fitsNetwork, ["--connectivity-plan", `${out}/connectivity-plan.json`], {
      type: "azurerm", subscriptionId: "sslz:prod-subscription", resourceGroupName: "rg-lumora-tfstate", storageAccountName: "lumoratfstate01", containerName: "tfstate", keyPrefix: "lumora",
    }),
    "build with the connectivity plan and a Terraform backend",
  );
  const terraformGenerated = ok(
    node("startup-iac-plan.mjs", ["generate", "--input", `${out}/iac-input-remote-terraform.json`, "--provider", "terraform", "--output-dir", `${out}/net-remote-tf`]),
    "generate Terraform with the remote network",
  );
  const tfvars = (environment) =>
    readFileSync(resolve(root, terraformGenerated.artifacts.find(({ path }) => path.endsWith(`/${environment}-primary.auto.tfvars`)).path), "utf8");
  assert.match(tfvars("prod"), /^remote_network_prefixes = \["10\.50\.0\.0\/16"\]$/m);
  assert.match(tfvars("prod"), /^remote_network_allowed_outbound = \[\{"destination_prefix":"10\.50\.8\.3\/32","port":5432,"protocol":"Tcp"\}\]$/m);
  assert.match(tfvars("nonprod"), /^remote_network_allowed_outbound = \[\]$/m);

  // Without --connectivity-plan nothing changes: no remote parameters.
  assert.doesNotMatch(fitsParameters("prod-primary.local.bicepparam"), /remoteNetwork/);
  // Refused: an edited plan, a remote range outside the reviewed design, a remote range overlapping an environment.
  const editedPlan = structuredClone(scenario3Plan);
  editedPlan.remoteNetwork.allowedOutbound[0].port = 22;
  writeFileSync(resolve(root, out, "connectivity-plan-edited.json"), JSON.stringify(editedPlan));
  const edited = networkBuild("remote-edited", fitsNetwork, ["--connectivity-plan", `${out}/connectivity-plan-edited.json`]);
  assert.equal(edited.status, 2);
  assert.match(edited.stderr, /--connectivity-plan was changed after the planner saved it/);
  const outside = networkBuild("remote-outside", { ...fitsNetwork, reviewedDesign: { ...fitsNetwork.reviewedDesign, remoteRanges: ["10.60.0.0/16"] } }, [
    "--connectivity-plan", `${out}/connectivity-plan.json`,
  ]);
  assert.equal(outside.status, 2);
  assert.match(outside.stderr, /remote range 10\.50\.0\.0\/16 is outside the reviewed design's remote ranges \(10\.60\.0\.0\/16/);
  const overlapping = networkBuild("remote-overlap", { vnetAddressPrefixes: { prod: "10.10.0.0/16", nonprod: "10.50.0.0/16" } }, [
    "--connectivity-plan", `${out}/connectivity-plan.json`,
  ]);
  assert.equal(overlapping.status, 2);
  assert.match(overlapping.stderr, /remote range 10\.50\.0\.0\/16 overlaps the nonprod address space 10\.50\.0\.0\/16/);

  // The recovery region, private ranges and the /16 layout, on the generator's range check directly.
  const rangeInput = (prefixes, secondary = "10.2.0.0/16") => ({
    regionalPlan: {
      requestedRegionalMode: "warm-standby",
      selectedPrimary: { region: "centralus", proposedVnetCidr: "10.0.0.0/16" },
      secondaryRecommendation: { region: "eastus2", proposedVnetCidr: secondary },
    },
    deployment: { network: { vnetAddressPrefixes: prefixes } },
    workloadPlan: { computeProfile: "aks" },
  });
  assert.throws(() => environmentVnetCidrsFor(rangeInput({ prod: "10.2.0.0/16", nonprod: "10.3.0.0/16" })), /overlaps the recovery region's \(eastus2\) 10\.2\.0\.0\/16/);
  assert.throws(() => environmentVnetCidrsFor(rangeInput({ prod: "11.0.0.0/16", nonprod: "10.3.0.0/16" })), /must be a private range/);
  assert.deepEqual(environmentVnetCidrsFor(rangeInput({ prod: "10.10.0.0/16", nonprod: "10.11.0.0/16" })), { prod: "10.10.0.0/16", nonprod: "10.11.0.0/16" });

  // No command needed a pipe, a redirection or a long argument (the settings argument is the longest).
  for (const command of commands) {
    assert.doesNotMatch(command, /[|<>;&`$]/, command);
    assert.ok(command.length < 2_000, `Short command (${command.length} characters): ${command.slice(0, 80)}`);
  }
  console.log(`IaC input builder tests passed (scenario 1 size: ${inputSize}-byte generator input from ${commands.length} short commands).`);
} finally {
  rmSync(outPath, { recursive: true, force: true });
  rmSync(`${outPath}-tf`, { recursive: true, force: true });
}
