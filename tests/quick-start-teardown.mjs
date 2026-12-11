#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  console.log("isolated-mock-subscription");
} else if (args[0] === "group" && args[1] === "list") {
  const query = args[args.indexOf("--query") + 1];
  if (query !== "[?name=='rg-acme-nonprod-monitoring' || name=='rg-acme-nonprod-networking'].name") process.exit(7);
  console.log("rg-acme-nonprod-monitoring\\nrg-acme-nonprod-networking");
} else if (args[0] === "group" && args[1] === "delete") {
  const name = args[args.indexOf("--name") + 1];
  if (!["rg-acme-nonprod-monitoring", "rg-acme-nonprod-networking"].includes(name)) process.exit(8);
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
  function run(args, workspace = "") {
    writeFileSync(log, "");
    const result = spawnSync("bash", [script, ...args], {
      encoding: "utf8", timeout: 30000,
      env: { ...process.env, PATH: `${directory}${delimiter}${process.env.PATH}`, SSLZ_TEST_LOG: log, SSLZ_TEST_WORKSPACE: workspace },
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
  assert.equal(result.status, 0, result.stderr);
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

  const none = run(reset);
  assert.equal(none.status, 0, none.stderr);
  assert.equal(restDeletes(none).length, 0);
  assert(none.stdout.includes("Defender workspace setting: none"));
  console.log("Actual Bash teardown rejected missing/invalid company before Azure calls and selected only two exact baseline groups through a mocked Azure CLI; --reset-defender-plans deleted the Defender workspace setting only when it pointed to law-<company>-<env>; each group was deleted once and the NOTE listed only what the run left in place. No Azure writes.");
} finally {
  rmSync(directory, { recursive: true, force: true });
}
