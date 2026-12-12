#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const directory = mkdtempSync(join(tmpdir(), "sslz-teardown-"));
const log = join(directory, "calls.jsonl");
const script = fileURLToPath(new URL("../scripts/teardown.sh", import.meta.url));
try {
  const mock = join(directory, "az");
  writeFileSync(mock, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.SSLZ_TEST_LOG, JSON.stringify(args) + "\\n");
if (args[0] === "account" && args[1] === "show") {
  console.log(args[args.indexOf("--query") + 1] === "name" ? "Mock Nonprod" : "isolated-mock-subscription");
} else if (args[0] === "group" && args[1] === "list") {
  const query = args[args.indexOf("--query") + 1];
  if (query !== "[?name=='rg-acme-nonprod-monitoring' || name=='rg-acme-nonprod-networking'].name") process.exit(7);
  if (!process.env.SSLZ_TEST_NO_GROUPS) console.log("rg-acme-nonprod-monitoring\\nrg-acme-nonprod-networking");
} else if (args[0] === "group" && args[1] === "show") {
  const backends = (process.env.SSLZ_TEST_BACKEND_RGS || "").split(",").filter(Boolean);
  if (!backends.includes(args[args.indexOf("--name") + 1])) process.exit(3);
} else if (args[0] === "lock" && args[1] === "list") {
  console.log("/subscriptions/isolated-mock-subscription/resourceGroups/" + args[args.indexOf("--resource-group") + 1] + "/providers/Microsoft.Authorization/locks/state-lock");
} else if (args[0] === "lock" && args[1] === "delete") {
  const id = args[args.indexOf("--ids") + 1];
  if (!id.startsWith("/subscriptions/isolated-mock-subscription/resourceGroups/") || !id.endsWith("/providers/Microsoft.Authorization/locks/state-lock")) process.exit(12);
} else if (args[0] === "group" && args[1] === "delete") {
  const name = args[args.indexOf("--name") + 1];
  const backends = (process.env.SSLZ_TEST_BACKEND_RGS || "").split(",").filter(Boolean);
  if (!["rg-acme-nonprod-monitoring", "rg-acme-nonprod-networking", ...backends].includes(name)) process.exit(8);
} else if (args[0] === "security" && args[1] === "pricing" && args[2] === "show") {
  console.log("Free");
} else if (args[0] === "rest" && args.includes("get")) {
  const url = args[args.indexOf("--url") + 1];
  if (url !== "/subscriptions/isolated-mock-subscription/providers/Microsoft.Security/workspaceSettings/default?api-version=2017-08-01-preview") process.exit(10);
  if (!process.env.SSLZ_TEST_WORKSPACE) process.exit(3);
  console.log(process.env.SSLZ_TEST_WORKSPACE);
} else if (args[0] === "rest" && args.includes("delete")) {
  const url = args[args.indexOf("--url") + 1];
  if (url !== "/subscriptions/isolated-mock-subscription/providers/Microsoft.Security/workspaceSettings/default?api-version=2017-08-01-preview") process.exit(11);
} else { process.exit(9); }
`);
  chmodSync(mock, 0o700);
  const terraformMock = join(directory, "terraform");
  writeFileSync(terraformMock, `#!/usr/bin/env node
require("node:fs").appendFileSync(process.env.SSLZ_TEST_LOG, JSON.stringify(["terraform", ...process.argv.slice(2)]) + "\\n");
`);
  chmodSync(terraformMock, 0o700);
  function run(args, workspace = "", options = {}) {
    writeFileSync(log, "");
    const result = spawnSync("bash", [script, ...args], {
      encoding: "utf8", timeout: 30000, cwd: options.cwd,
      env: { ...process.env, PATH: `${directory}${delimiter}${process.env.PATH}`, SSLZ_TEST_LOG: log, SSLZ_TEST_WORKSPACE: workspace,
        ...(options.noGroups ? { SSLZ_TEST_NO_GROUPS: "1" } : {}),
        SSLZ_TEST_BACKEND_RGS: options.backendGroups ?? "" },
    });
    assert.ifError(result.error);
    return { ...result, calls: readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) };
  }
  for (const extra of [[], ["--company", "acme' || name!='"], ["--company", "../acme"]]) {
    const result = run(["--tool", "bicep", "--env", "nonprod", "--yes", ...extra]);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.calls.length, 0, "Invalid deletion scope must fail before Azure calls.");
  }
  const result = run(["--tool", "bicep", "--env", "nonprod", "--company", "acme", "--yes"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.calls.filter(a => a[1] === "delete").map(a => a[a.indexOf("--name") + 1]),
    ["rg-acme-nonprod-monitoring", "rg-acme-nonprod-networking"]);
  assert(!result.stdout.includes("az role assignment list --all"));
  assert(!result.stdout.includes("--tier Free"));
  assert(result.stdout.includes("pre-deployment inventory"));
  assert(!result.calls.some(a => a[0] === "rest"), "Without --reset-defender-plans the Defender workspace setting is not touched.");

  // --reset-defender-plans deletes workspaceSettings/default only when it points to this project's workspace.
  const reset = ["--tool", "bicep", "--env", "nonprod", "--company", "acme", "--yes", "--reset-defender-plans"];
  const restDeletes = r => r.calls.filter(a => a[0] === "rest" && a.includes("delete"));
  const own = "/subscriptions/isolated-mock-subscription/resourceGroups/rg-acme-nonprod-monitoring/providers/Microsoft.OperationalInsights/workspaces/law-acme-nonprod";
  for (const workspace of [own, own.toLowerCase()]) {
    const r = run(reset, workspace);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(restDeletes(r).length, 1, "The project's own workspace setting must be deleted once.");
    assert(r.stdout.includes("Defender workspace setting: deleted"));
  }
  for (const workspace of [
    "/subscriptions/isolated-mock-subscription/resourceGroups/rg-shared-monitoring/providers/Microsoft.OperationalInsights/workspaces/law-central",
    own.replace("law-acme-nonprod", "law-acme-prod").replace("rg-acme-nonprod-", "rg-acme-prod-"),
  ]) {
    const r = run(reset, workspace);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(restDeletes(r).length, 0, "A workspace setting that points elsewhere must stay.");
    assert(r.stdout.includes("left in place"));
  }
  // Each baseline group is deleted once, and the NOTE lists only what the run left in place.
  const groupDeletes = r => r.calls.filter(a => a[0] === "group" && a[1] === "delete").map(a => a[a.indexOf("--name") + 1]);
  const base = ["--tool", "bicep", "--env", "nonprod", "--company", "acme", "--yes"];
  const cases = [
    { extra: [], note: true, settings: true, defender: true },
    { extra: ["--include-subscription-settings"], note: true, settings: false, defender: true },
    { extra: ["--reset-defender-plans"], note: true, settings: true, defender: false },
    { extra: ["--include-subscription-settings", "--reset-defender-plans"], note: false, settings: false, defender: false },
  ];
  for (const c of cases) {
    const r = run([...base, ...c.extra]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(groupDeletes(r), ["rg-acme-nonprod-monitoring", "rg-acme-nonprod-networking"],
      `Each group must be deleted exactly once (${c.extra.join(" ") || "no options"}).`);
    assert.equal(r.stdout.includes("NOTE:"), c.note, `NOTE shown (${c.extra.join(" ")})`);
    assert.equal(r.stdout.includes("az consumption budget delete --budget-name budget-acme-nonprod-monthly"), c.settings, `budget hint (${c.extra.join(" ")})`);
    assert.equal(r.stdout.includes("Restore prior Defender plan settings"), c.defender, `Defender hint (${c.extra.join(" ")})`);
  }

  // Subscription checks run before any write.
  const writes = r => r.calls.filter(a => a.includes("delete") || a.includes("create") || a[0] === "terraform");
  for (const sub of ["Mock Nonprod", "mock nonprod", "ISOLATED-MOCK-SUBSCRIPTION"]) {
    const r = run([...base, "--subscription", sub]);
    assert.equal(r.status, 0, `--subscription ${sub} must match by name or ID: ${r.stdout}`);
  }
  const wrong = run([...base, "--subscription", "Management"]);
  assert.equal(wrong.status, 1);
  assert.equal(writes(wrong).length, 0, "A --subscription mismatch must stop before any write.");
  assert(wrong.stdout.includes("does not match the selected subscription 'Mock Nonprod'"));
  const empty = run([...base, "--subscription"]);
  assert.equal(empty.status, 1);
  assert.equal(empty.calls.length, 0);

  const noGroups = run([...base, "--include-subscription-settings", "--reset-defender-plans"], "", { noGroups: true });
  assert.equal(noGroups.status, 1, "Bicep must stop when the selected subscription has none of the groups.");
  assert.equal(writes(noGroups).length, 0);
  assert(noGroups.stdout.includes("has no rg-acme-nonprod-monitoring or rg-acme-nonprod-networking group"));
  const noGroupsNoYes = run(["--tool", "bicep", "--env", "nonprod", "--company", "acme", "--subscription", "Mock Nonprod"], "", { noGroups: true });
  assert.equal(noGroupsNoYes.status, 1, "--subscription alone, without --yes, does not override the group check.");
  const explicit = run([...base, "--subscription", "Mock Nonprod", "--reset-defender-plans"], "", { noGroups: true });
  assert.equal(explicit.status, 0, explicit.stdout);
  assert(explicit.stdout.includes("continuing because --subscription and --yes were given"));
  assert.equal(groupDeletes(explicit).length, 0);

  // Terraform: subscription_id in terraform.tfvars must be the selected subscription.
  const tfRoot = mkdtempSync(join(tmpdir(), "sslz-teardown-tf-"));
  try {
    mkdirSync(join(tfRoot, "infra", "terraform"), { recursive: true });
    const tfvars = join(tfRoot, "infra", "terraform", "terraform.tfvars");
    const tf = ["--tool", "terraform", "--env", "nonprod", "--yes"];
    writeFileSync(tfvars, 'subscription_id = "another-subscription"\ncompany_name = "acme"\n');
    const mismatch = run(tf, "", { cwd: tfRoot });
    assert.equal(mismatch.status, 1);
    assert.equal(writes(mismatch).length, 0, "A tfvars mismatch must stop before terraform runs.");
    assert(mismatch.stdout.includes("terraform.tfvars targets subscription another-subscription"));
    writeFileSync(tfvars, 'company_name = "acme"\n');
    const unset = run(tf, "", { cwd: tfRoot });
    assert.equal(unset.status, 1);
    assert.equal(writes(unset).length, 0);
    writeFileSync(tfvars, '  subscription_id = "Isolated-Mock-Subscription"  # nonprod\ncompany_name = "acme"\n');
    const match = run(tf, "", { cwd: tfRoot });
    assert.equal(match.status, 0, match.stdout + match.stderr);
    assert.deepEqual(match.calls.filter(a => a[0] === "terraform").map(a => a[1]), ["init", "destroy"]);
    assert(!match.calls.some(a => a[0] === "group" || a[0] === "lock"), "Without --remove-backend the backend is not touched.");

    // --remove-backend: default group, and the group named with --backend-resource-group (finding 13).
    const backendDeletes = r => r.calls.filter(a => (a[0] === "group" && a[1] === "delete") || (a[0] === "lock" && a[1] === "delete"))
      .map(a => a[0] === "lock" ? `lock ${a[a.indexOf("--ids") + 1].split("/")[4]}` : `group ${a[a.indexOf("--name") + 1]}`);
    const both = { cwd: tfRoot, backendGroups: "rg-terraform-state,rg-sslztest-tfstate" };
    const byDefault = run([...tf, "--remove-backend"], "", both);
    assert.equal(byDefault.status, 0, byDefault.stdout + byDefault.stderr);
    assert.deepEqual(backendDeletes(byDefault), ["lock rg-terraform-state", "group rg-terraform-state"]);
    assert(byDefault.stdout.includes("Backend:     resource group rg-terraform-state"));
    const custom = run([...tf, "--remove-backend", "--backend-resource-group", "rg-sslztest-tfstate"], "", both);
    assert.equal(custom.status, 0, custom.stdout + custom.stderr);
    assert.deepEqual(backendDeletes(custom), ["lock rg-sslztest-tfstate", "group rg-sslztest-tfstate"], "Only the named backend group is removed.");
    assert(!custom.calls.some(a => a.includes("rg-terraform-state")), "The default backend group is never touched when another is named.");
    const missing = run([...tf, "--remove-backend", "--backend-resource-group", "rg-sslztest-tfstate"], "", { cwd: tfRoot });
    assert.equal(missing.status, 0, missing.stdout + missing.stderr);
    assert.equal(backendDeletes(missing).length, 0);
    assert(missing.stdout.includes("Backend resource group rg-sslztest-tfstate not found"));
    for (const [args, message] of [
      [[...tf, "--backend-resource-group", "rg-sslztest-tfstate"], "only applies with --remove-backend"],
      [[...tf, "--remove-backend", "--backend-resource-group", "rg bad;name"], "must be a valid resource group name"],
      [[...tf, "--remove-backend", "--backend-resource-group", ""], "needs a resource group name"],
    ]) {
      const bad = run(args, "", both);
      assert.equal(bad.status, 1);
      assert.equal(bad.calls.length, 0, `${message}: must stop before any Azure call`);
      assert(bad.stdout.includes(message), bad.stdout);
    }
  } finally {
    rmSync(tfRoot, { recursive: true, force: true });
  }

  const none = run(reset);
  assert.equal(none.status, 0, none.stderr);
  assert.equal(restDeletes(none).length, 0);
  assert(none.stdout.includes("Defender workspace setting: none"));
  console.log("Actual Bash teardown rejected missing/invalid company before Azure calls and selected only two exact baseline groups through a mocked Azure CLI; --reset-defender-plans deleted the Defender workspace setting only when it pointed to law-<company>-<env>; each group was deleted once and the NOTE listed only what the run left in place; a wrong --subscription, a tfvars subscription mismatch, or a subscription without the groups stopped the run before any write; --remove-backend removed only the group named by --backend-resource-group (default rg-terraform-state). No Azure writes.");
} finally {
  rmSync(directory, { recursive: true, force: true });
}
