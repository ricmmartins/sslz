#!/usr/bin/env node
// B4-2: tenant and subscription IDs never enter the agent's context. Runs the Phase B4 path from the launcher's saved
// target to generated IaC (status, preflight, input writer, planners, evidence collector, connectivity planner, IaC
// input builder, generator) the way the agent does, with mock Azure CLIs, and fails if any command output or any file
// under the output folder holds a GUID. Then proves the role tokens still bind the plan to the real target: resolved
// from the session target, the saved plan matches its digest; resolved from another target, it does not.
// Also covers B4-3 (the regional input names the saved files) and B4-4 (connectivity --save). No Azure call.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { planDigest } from "../scripts/startup-iac-plan.mjs";
import { GUID, readTargetFile, rehydrate } from "../scripts/target-binding.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (path) => JSON.parse(readFileSync(resolve(root, path), "utf8"));
const out = `.sslz/generated/tests-no-ids-${process.pid}`;
const outPath = resolve(root, out);
const work = mkdtempSync(join(tmpdir(), "sslz-no-ids-"));
const targetFile = join(work, "target.json");
const TENANT = "11111111-1111-1111-1111-111111111111";
const PROD = "22222222-2222-2222-2222-222222222222";
const NONPROD = "33333333-3333-3333-3333-333333333333";
const planningAt = "2026-12-13T11:00:00Z";

// The regional evidence capture, moved to this test's target so both mock CLIs answer for the same subscriptions.
const live = readJson("tests/fixtures/regional-evidence/live-2026-12-13.json");
const regionalFixture = join(work, "regional-fixture.json");
writeFileSync(
  regionalFixture,
  JSON.stringify(live)
    .replaceAll(live.subscriptions.prod, PROD)
    .replaceAll(live.subscriptions.nonprod, NONPROD),
);

// No SSLZ_* variable after the launcher step: like an agent session, the scripts find the target in the private file.
const base = {
  PATH: process.env.PATH,
  SSLZ_TARGET_FILE: targetFile,
  AZURE_CLI_PATH: process.execPath,
  PREFLIGHT_GENERATED_AT: "2026-12-13T10:30:00.000Z",
};
const mockPreflight = { AZURE_CLI_PREFIX_ARGS: JSON.stringify([resolve(root, "tests/mock-az.mjs")]), AZ_FIXTURE: "az-success.json" };
const mockRegional = {
  AZURE_CLI_PREFIX_ARGS: JSON.stringify([resolve(root, "tests/mock-az-regional.mjs")]),
  AZ_FIXTURE: regionalFixture,
};
const outputs = [];

function node(script, args, extra = {}, allowed = [0]) {
  const result = spawnSync(process.execPath, [resolve(root, "scripts", script), ...args], {
    cwd: root,
    env: { ...base, ...extra },
    encoding: "utf8",
  });
  outputs.push([`${script} ${args[0] ?? ""}`, `${result.stdout}${result.stderr}`]);
  assert.ok(allowed.includes(result.status), `${script} ${args.join(" ")}: exit ${result.status}: ${result.stderr}`);
  return result;
}
const json = (result) => JSON.parse(result.stdout);

rmSync(outPath, { recursive: true, force: true });
mkdirSync(resolve(outPath, "source"), { recursive: true });
try {
  // The launcher saves the founder's choice and removes the variables from the agent's environment.
  node("target-binding.mjs", ["save"], { SSLZ_PROD_SUBSCRIPTION_ID: PROD, SSLZ_NONPROD_SUBSCRIPTION_ID: NONPROD });
  assert.equal(statSync(targetFile).mode & 0o777, 0o600);

  const status = json(node("startup-status.mjs", ["--output", "json"]));
  assert.equal(status.mode, "prod-nonprod-pair");
  assert.equal(status.targetSource, ".sslz/private/target.json");
  node("startup-status.mjs", []);

  // The preflight reads the saved target, records the tenant in the private file and saves a result with roles.
  node("startup-preflight.mjs", ["inspect", "--output", "summary", "--save", `${out}/preflight.json`], mockPreflight, [0, 1]);
  assert.equal(readTargetFile({ SSLZ_TARGET_FILE: targetFile }).tenantId, TENANT, "The preflight recorded the tenant.");
  node("startup-preflight.mjs", ["inspect", "--output", "json"], mockPreflight, [0, 1]);
  node("startup-preflight.mjs", ["summarize", "--input", `${out}/preflight.json`]);
  const savedPreflight = readJson(`${out}/preflight.json`);
  assert.equal(savedPreflight.target.prodSubscriptionId, "sslz:prod-subscription");
  assert.equal(savedPreflight.target.tenantId, "sslz:tenant");

  // Scenario 1 answers, with roles instead of IDs; the founder's review text in a file (B4-6).
  const regional = readJson("agent/examples/regional-planning-input.json");
  const startup = regional.startupInput;
  startup.subscriptions = { prodSubscriptionId: "sslz:prod-subscription", nonprodSubscriptionId: "sslz:nonprod-subscription" };
  Object.assign(startup.workload, {
    requiresKubernetes: true,
    kubernetesRequirements: ["operator"],
    aksIngress: readJson("agent/examples/aks-ingress-public.json"),
    requiresRelationalDatabase: true,
    usesFoundryModels: true,
    managedModelFit: "yes",
  });
  startup.reliability.rtoMinutes = 60;
  startup.reliability.rpoMinutes = 15;
  writeFileSync(resolve(outPath, "source/startup.json"), JSON.stringify(startup));
  node("startup-input-write.mjs", ["--kind", "startup", "--output", `${out}/startup-input.json`, "--answers-file", `${out}/source/startup.json`]);
  node("startup-workload-plan.mjs", ["plan", "--input", `${out}/startup-input.json`, "--save", `${out}/workload-plan.json`], {}, [0, 1]);

  // B4-3: the regional input names the saved startup input and workload plan; the command stays short.
  const { startupInput, workloadPlan, ...regionalAnswers } = regional;
  regionalAnswers.planningAt = planningAt;
  regionalAnswers.evidence = { regions: [] }; // As in the B4 runs: the planner takes the collected evidence with --evidence.
  regionalAnswers.regionalRequirements.computeSku = "Standard_D4ds_v5";
  regionalAnswers.regionalRequirements.foundry = [
    { model: "gpt-4.1", deploymentType: "GlobalStandard" },
    { model: "text-embedding-3-small", deploymentType: "GlobalStandard" },
  ];
  regionalAnswers.startupInputFile = `${out}/startup-input.json`;
  regionalAnswers.workloadPlanFile = `${out}/workload-plan.json`;
  const regionalArgument = JSON.stringify(regionalAnswers);
  node("startup-input-write.mjs", ["--kind", "regional", "--output", `${out}/regional-input.json`, "--answers", regionalArgument]);
  const writtenRegional = readJson(`${out}/regional-input.json`);
  assert.equal(writtenRegional.startupInput.subscriptions.prodSubscriptionId, "sslz:prod-subscription");
  assert.deepEqual(writtenRegional.workloadPlan, readJson(`${out}/workload-plan.json`), "The saved workload plan is recorded as is.");
  assert.ok(regionalArgument.length < 2_000, `B4-3: a short regional command (${regionalArgument.length} characters).`);
  const both = node(
    "startup-input-write.mjs",
    ["--kind", "regional", "--output", `${out}/both.json`, "--answers", JSON.stringify({ ...regionalAnswers, startupInput })],
    {},
    [2],
  );
  assert.match(both.stderr, /either startupInputFile or startupInput/);

  const postgresql = readJson("agent/examples/postgresql-regional-plan-input.json");
  postgresql.planningAt = planningAt;
  node("startup-input-write.mjs", ["--kind", "postgresql", "--output", `${out}/postgresql-input.json`, "--answers", JSON.stringify(postgresql)]);

  // Evidence and plans, each saved.
  node(
    "startup-regional-evidence.mjs",
    ["collect", "--input", `${out}/regional-input.json`, "--postgresql-input", `${out}/postgresql-input.json`, "--save", `${out}/regional-evidence.json`],
    mockRegional,
  );
  for (const environment of ["prod", "nonprod"]) {
    node(
      "startup-regional-plan.mjs",
      ["plan", "--input", `${out}/regional-input.json`, "--evidence", `${out}/regional-evidence.json`, "--evidence-environment", environment, "--save", `${out}/regional-plan-${environment}.json`],
      {},
      [0, 1],
    );
  }
  node(
    "startup-postgresql-plan.mjs",
    ["plan", "--input", `${out}/postgresql-input.json`, "--evidence", `${out}/regional-evidence.json`, "--evidence-environment", "prod", "--save", `${out}/postgresql-plan.json`],
    {},
    [0, 1],
  );

  // B4-4: the connectivity planner saves the full plan and prints a short summary.
  const connectivityInput = readJson("agent/examples/connectivity-plan-input.json");
  node("startup-input-write.mjs", ["--kind", "connectivity", "--output", `${out}/connectivity-input.json`, "--answers", JSON.stringify(connectivityInput)]);
  const connectivity = json(
    node("startup-connectivity-plan.mjs", ["plan", "--input", `${out}/connectivity-input.json`, "--save", `${out}/connectivity-plan.json`], {}, [0, 1]),
  );
  assert.equal(connectivity.kind, "sslz-connectivity-plan-summary");
  assert.equal(connectivity.checks.total, readJson(`${out}/connectivity-plan.json`).checks.length);

  // Settings, builder and generator.
  const settings = {
    schemaVersion: "1.0.0",
    planId: "lumora-no-ids",
    deployment: {
      companyName: "lumora",
      budgetStartDate: "2027-01-01T00:00:00Z",
      monthlyBudgetAmounts: { prod: 3000, nonprod: 1000 },
      deployNetworking: true,
      logRetentionInDays: 90,
      logDailyQuotaGb: 5,
      paidPlans: {
        defenderForServers: false,
        defenderForContainers: false,
        defenderForDatabases: false,
        defenderForKeyVault: false,
        defenderForResourceManager: true,
        defenderForStorage: false,
      },
      services: [
        { type: "Microsoft.ContainerService/managedClusters", purpose: "AKS for the web front end." },
        { type: "Microsoft.DBforPostgreSQL/flexibleServers", purpose: "PostgreSQL." },
        { type: "Microsoft.CognitiveServices/accounts", purpose: "Foundry models." },
      ],
    },
  };
  node("startup-input-write.mjs", ["--kind", "iac-settings", "--output", `${out}/iac-settings.json`, "--answers", JSON.stringify(settings)]);
  const buildArgs = [
    "build", "--workload-plan", `${out}/workload-plan.json`, "--regional-plan", `${out}/regional-plan-prod.json`,
    "--settings", `${out}/iac-settings.json`, "--output", `${out}/iac-input.json`, "--preflight", `${out}/preflight.json`,
  ];
  const postgresqlSelected = readJson(`${out}/workload-plan.json`).profileExtensions.includes("postgresql");
  const built = json(node("startup-iac-input-build.mjs", postgresqlSelected ? [...buildArgs, "--postgresql-plan", `${out}/postgresql-plan.json`] : buildArgs));
  assert.equal(built.schemaVersion, "3.0.0");
  assert.equal(readJson(`${out}/iac-input.json`).target.tenantId, "sslz:tenant");
  const generated = json(node("startup-iac-plan.mjs", ["generate", "--input", `${out}/iac-input.json`, "--provider", "bicep", "--output-dir", out]));
  assert.equal(generated.decisionModel.target.tenantId, "sslz:tenant");

  // The check this test exists for: no command output and no file the agent can read holds a GUID.
  for (const [command, text] of outputs) {
    assert.doesNotMatch(text, GUID, `${command} printed a GUID.`);
  }
  const files = [];
  (function walk(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else files.push(path);
    }
  })(outPath);
  assert.ok(files.length >= 15, `Every step wrote its file (${files.length}).`);
  for (const path of files) {
    assert.doesNotMatch(readFileSync(path, "utf8"), GUID, `${path.slice(root.length + 1)} holds a GUID.`);
  }

  // The tokens still bind the plan to the real target: resolved from the session target, the saved plan matches its
  // digest; resolved from another subscription, it does not.
  const summaryPath = readdirSync(resolve(outPath, "lumora-no-ids"), { recursive: true }).find((name) => name.endsWith("plan-summary.json"));
  const summary = readJson(`${out}/lumora-no-ids/${summaryPath}`);
  const session = { tenantId: TENANT, prodSubscriptionId: PROD, nonprodSubscriptionId: NONPROD };
  assert.equal(planDigest(rehydrate(summary.decisionModel, session)), summary.planDigest);
  assert.notEqual(
    planDigest(rehydrate(summary.decisionModel, { ...session, prodSubscriptionId: "44444444-4444-4444-4444-444444444444" })),
    summary.planDigest,
    "A plan resolved against another subscription fails its digest.",
  );
  console.log(`Agent output holds no IDs: ${outputs.length} commands and ${files.length} files checked; the plan still binds to the target.`);
} finally {
  rmSync(outPath, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
}
