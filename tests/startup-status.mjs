#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const script = resolve(root, "scripts/startup-status.mjs");
const prod = "22222222-2222-2222-2222-222222222222";
const nonprod = "33333333-3333-3333-3333-333333333333";

// A fake az that records any call: the status command must never invoke it.
const bin = mkdtempSync(join(tmpdir(), "sslz-status-"));
const azCalls = join(bin, "az-calls");
writeFileSync(join(bin, "az"), `#!/bin/sh\necho "$@" >> "${azCalls}"\nexit 0\n`);
chmodSync(join(bin, "az"), 0o755);
const cleanEnvironment = Object.fromEntries(
  Object.entries(process.env)
    .filter(([name]) => !name.startsWith("SSLZ_"))
    // B4-2: nor a developer's saved session target (.sslz/private/target.json).
    .concat([["SSLZ_TARGET_FILE", ".sslz/generated/tests-no-session-target.json"]]),
);

function status(environment, output = "json") {
  const result = spawnSync(process.execPath, [script, "--output", output], {
    cwd: root,
    encoding: "utf8",
    env: { ...cleanEnvironment, PATH: `${bin}:${process.env.PATH}`, ...environment },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i, "Status never prints IDs.");
  return output === "json" ? JSON.parse(result.stdout) : result.stdout;
}

const pair = status({ SSLZ_PROD_SUBSCRIPTION_ID: prod, SSLZ_NONPROD_SUBSCRIPTION_ID: nonprod });
assert.equal(pair.mode, "prod-nonprod-pair");
assert.equal(pair.azureCalls, "none");
assert.deepEqual(pair.variables, {
  SSLZ_PROD_SUBSCRIPTION_ID: "set",
  SSLZ_NONPROD_SUBSCRIPTION_ID: "set",
  SSLZ_STARTUP_SUBSCRIPTION_ID: "unset",
});
assert.equal(pair.azureCliInstalled, true);
assert.equal(pair.generatedOutputGitIgnored, true);

assert.equal(status({ SSLZ_STARTUP_SUBSCRIPTION_ID: prod }).mode, "one-subscription");
assert.equal(status({}).mode, "not-set");
assert.equal(status({ SSLZ_DISCOVERY_ONLY: "1" }).mode, "planning-only");
const half = status({ SSLZ_PROD_SUBSCRIPTION_ID: prod });
assert.equal(half.mode, "not-usable");
assert.match(half.problems[0], /Only one of/);
const same = status({ SSLZ_PROD_SUBSCRIPTION_ID: prod, SSLZ_NONPROD_SUBSCRIPTION_ID: prod.toUpperCase() });
assert.equal(same.mode, "not-usable");
assert.match(same.problems[0], /same subscription/);
const invalid = status({ SSLZ_PROD_SUBSCRIPTION_ID: "x", SSLZ_NONPROD_SUBSCRIPTION_ID: nonprod });
assert.equal(invalid.mode, "not-usable");
assert.equal(invalid.variables.SSLZ_PROD_SUBSCRIPTION_ID, "invalid");

const text = status({ SSLZ_PROD_SUBSCRIPTION_ID: prod, SSLZ_NONPROD_SUBSCRIPTION_ID: nonprod }, "text");
assert.match(text, /^SSLZ Agent status \(local only, no Azure calls\): Azure targets are set/);
assert.match(text, /git-ignored/);

assert.equal(
  spawnSync("sh", ["-c", `test -e "${azCalls}"`]).status,
  1,
  "The status command must not call the Azure CLI.",
);
console.log("Startup status tests passed.");
