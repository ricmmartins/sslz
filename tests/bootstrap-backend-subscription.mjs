#!/usr/bin/env node
// Runs scripts/bootstrap-backend.sh against a mocked Azure CLI and checks that it names the selected
// subscription and stops before any write when -S/--subscription does not match it. No Azure calls.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const directory = mkdtempSync(join(tmpdir(), "sslz-bootstrap-"));
const log = join(directory, "calls.jsonl");
const script = fileURLToPath(new URL("../scripts/bootstrap-backend.sh", import.meta.url));
try {
  const mock = join(directory, "az");
  writeFileSync(mock, `#!/usr/bin/env node
const args = process.argv.slice(2);
require("node:fs").appendFileSync(process.env.SSLZ_TEST_LOG, JSON.stringify(args) + "\\n");
if (args[0] === "account" && args[1] === "show") {
  const query = args[args.indexOf("--query") + 1];
  if (query === "name") console.log("Mock Nonprod");
  else if (query === "id") console.log("isolated-mock-subscription");
}
`);
  chmodSync(mock, 0o700);
  function run(args) {
    writeFileSync(log, "");
    const result = spawnSync("bash", [script, ...args], {
      encoding: "utf8", timeout: 30000,
      env: { ...process.env, PATH: `${directory}${delimiter}${process.env.PATH}`, SSLZ_TEST_LOG: log, SUBSCRIPTION: "" },
    });
    assert.ifError(result.error);
    return { ...result, calls: readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) };
  }
  const writes = r => r.calls.filter(a => a.includes("create") || a.includes("update"));

  for (const flag of ["-S", "--subscription"]) {
    const wrong = run(["-s", "stmockstate", flag, "Management"]);
    assert.equal(wrong.status, 1, wrong.stdout);
    assert.equal(writes(wrong).length, 0, `${flag} mismatch must stop before any write.`);
    assert(wrong.stdout.includes("does not match the selected subscription 'Mock Nonprod'"));
  }
  for (const sub of ["mock nonprod", "Isolated-Mock-Subscription"]) {
    const ok = run(["-s", "stmockstate", "--subscription", sub]);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert(ok.stdout.includes("Subscription:    Mock Nonprod (isolated-mock-subscription)"));
    assert.deepEqual(writes(ok).map(a => a.slice(0, 2).join(" ")),
      ["group create", "storage account", "storage account", "storage container", "lock create"]);
  }
  const unchecked = run(["-s", "stmockstate"]);
  assert.equal(unchecked.status, 0, unchecked.stderr);
  assert(unchecked.stdout.includes("Subscription:    Mock Nonprod"), "The selected subscription is always printed before writes.");
  assert.equal(run(["-h"]).status, 0);
  console.log("bootstrap-backend.sh printed the selected subscription and stopped before any write when -S/--subscription did not match it, by name or ID, through a mocked Azure CLI. No Azure calls.");
} finally {
  rmSync(directory, { recursive: true, force: true });
}
