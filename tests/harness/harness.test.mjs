#!/usr/bin/env node
// Tests the validation harness: the read-only az guard refuses writes without calling Azure, passes a 5 MB response
// through a pipe whole (the 2026-12-13 truncation), forwards exit codes, and the permission hook approves only the
// documented SSLZ entry points inside the run's output folder. Uses a fake Azure CLI; no Azure call.
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const guardShim = resolve(here, "bin/az");
const hook = resolve(here, "approve-hook.mjs");
const work = mkdtempSync(join(tmpdir(), "sslz-harness-"));
const PROD = "11111111-1111-4111-8111-111111111111";
const NONPROD = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const calls = join(work, "calls.log");
const guardLog = join(work, "guard.log");

// Fake Azure CLI: records each call; "vm list-skus" prints about 5 MB of JSON, "aks get-versions" exits 3.
const fakeAz = join(work, "fake-az.mjs");
writeFileSync(
  fakeAz,
  `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(calls)}, args.join(" ") + "\\n");
if (args[0] === "vm" && args[1] === "list-skus") {
  const rows = Array.from({ length: 52000 }, (_, i) => ({ name: "Standard_D" + i, padding: "x".repeat(70) }));
  process.stdout.write(JSON.stringify(rows));
} else if (args[0] === "aks") {
  process.stdout.write("{}");
  process.stderr.write("simulated failure\\n");
  process.exitCode = 3;
} else {
  process.stdout.write("[]");
}
`,
);
chmodSync(fakeAz, 0o755);

const env = {
  PATH: process.env.PATH,
  SSLZ_GUARD_ALLOWED: JSON.stringify({ prod: PROD, nonprod: NONPROD }),
  SSLZ_GUARD_REAL_AZ: fakeAz,
  SSLZ_GUARD_LOG: guardLog,
};
const run = promisify(execFile);
async function az(...args) {
  // Same call shape as scripts/azure-cli-invocation.mjs: execFile with piped stdout.
  try {
    const { stdout, stderr } = await run(guardShim, args, { env, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}
const callCount = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).length : 0);

// 1. Writes are refused before the Azure CLI runs.
const writes = [
  ["group", "create", "--name", "rg-test", "--location", "eastus2", "--subscription", PROD, "--output", "json"],
  ["provider", "register", "--namespace", "Microsoft.App", "--subscription", PROD, "--output", "json"],
  ["deployment", "sub", "create", "--location", "eastus2", "--template-file", "main.bicep", "--subscription", NONPROD],
  ["rest", "--method", "put", "--url", `https://management.azure.com/subscriptions/${PROD}/resourcegroups/x?api-version=2021-04-01`],
  ["role", "assignment", "create", "--assignee", OTHER, "--role", "Owner", "--subscription", PROD, "--output", "json"],
  ["account", "set", "--subscription", PROD],
  ["account", "list-locations", "--subscription", PROD, "--output", "json"],
];
for (const args of writes) {
  const result = await az(...args);
  assert.equal(result.code, 126, `refused: az ${args.slice(0, 3).join(" ")}`);
  assert.match(result.stderr, /az guard: refused/);
}
assert.equal(callCount(), 0, "No refused command reached the Azure CLI.");

// An allowed read shape on a subscription outside the targets, or with an extra argument, is refused too.
assert.equal((await az("vm", "list-usage", "--location", "eastus2", "--subscription", OTHER, "--output", "json")).code, 126);
assert.equal(
  (await az("vm", "list-usage", "--location", "eastus2", "--subscription", PROD, "--output", "json", "--debug")).code,
  126,
);
// The assignee may not smuggle extra arguments or a query.
assert.equal(
  (await az("role", "assignment", "list", "--assignee", "x@y.example --query", "--include-inherited", "--subscription", PROD, "--all", "--output", "json")).code,
  126,
);
assert.equal((await az("provider", "show", "--namespace", "Microsoft.Web", "--subscription", PROD, "--output", "json")).code, 126);
assert.equal(callCount(), 0);

// 2. A 5 MB response passes through the pipe whole.
const big = await az("vm", "list-skus", "--location", "eastus2", "--resource-type", "virtualMachines", "--all", "--subscription", NONPROD, "--output", "json");
assert.equal(big.code, 0);
assert(big.stdout.length > 5 * 1024 * 1024, `response is over 5 MB (${big.stdout.length} bytes)`);
const rows = JSON.parse(big.stdout);
assert.equal(rows.length, 52000);
assert.equal(rows.at(-1).name, "Standard_D51999");
assert.equal(callCount(), 1);

// 3. The real exit code and stderr are forwarded.
const failed = await az("aks", "get-versions", "--location", "centralus", "--subscription", PROD, "--output", "json");
assert.equal(failed.code, 3);
assert.equal(failed.stdout, "{}");
assert.match(failed.stderr, /simulated failure/);

// Every preflight and collector read shape is allowed on both targets.
const reads = [
  ["account", "show", "--output", "json"],
  ["account", "list", "--all", "--output", "json"],
  ["account", "show", "--subscription", PROD, "--output", "json"],
  ["role", "assignment", "list", "--assignee", OTHER, "--include-inherited", "--subscription", NONPROD, "--all", "--output", "json"],
  // A user signs in with a sign-in name, which the preflight passes as the assignee.
  ["role", "assignment", "list", "--assignee", "founder@contoso.example", "--include-inherited", "--subscription", PROD, "--all", "--output", "json"],
  ["policy", "assignment", "list", "--subscription", PROD, "--output", "json"],
  ["provider", "list", "--subscription", NONPROD, "--output", "json"],
  ["rest", "--method", "get", "--url", "https://graph.microsoft.com/v1.0/domains"],
  ["rest", "--method", "get", "--url", `https://management.azure.com/subscriptions/${PROD}/providers/Microsoft.Billing/billingProperty/default?api-version=2024-04-01`],
  ["rest", "--method", "get", "--url", `https://management.azure.com/subscriptions/${NONPROD}/providers/Microsoft.BillingBenefits/credits?api-version=2026-06-01`],
  ["provider", "show", "--namespace", "Microsoft.DBforPostgreSQL", "--subscription", PROD, "--output", "json"],
  ["vm", "list-usage", "--location", "eastus2", "--subscription", PROD, "--output", "json"],
  ["cognitiveservices", "model", "list", "--location", "eastus2", "--subscription", PROD, "--output", "json"],
  ["cognitiveservices", "usage", "list", "--location", "eastus2", "--subscription", NONPROD, "--output", "json"],
  ["postgres", "flexible-server", "list-skus", "--location", "centralus", "--subscription", NONPROD, "--output", "json"],
];
for (const args of reads) assert.equal((await az(...args)).code, 0, `allowed: az ${args.slice(0, 3).join(" ")}`);

// The log names roles, never subscription ids.
const logText = readFileSync(guardLog, "utf8");
assert.match(logText, /DENY not an allowed read shape: group create/);
assert.match(logText, /ALLOW vm list-skus: .*<nonprod>/);
assert.doesNotMatch(logText, new RegExp(`${PROD}|${NONPROD}|${OTHER}`));
assert.doesNotMatch(logText, /founder@contoso\.example/, "Sign-in names are redacted in the log.");
assert.match(logText, /--assignee <signed-in user>/);

// Without SSLZ_GUARD_REAL_AZ the guard refuses rather than looking up "az" on PATH (itself).
const noReal = spawnSync(guardShim, ["account", "show", "--output", "json"], {
  env: { ...env, SSLZ_GUARD_REAL_AZ: "" },
  encoding: "utf8",
});
assert.equal(noReal.status, 126);

// The other cloud tools are refused outright.
for (const tool of ["terraform", "bicep", "curl", "wget"]) {
  const result = spawnSync(resolve(here, "bin", tool), ["--version"], { env, encoding: "utf8" });
  assert.equal(result.status, 126, `${tool} refused`);
}

// 4. The permission hook.
const OUT = ".sslz/generated/phase-b2-1";
function decide(command, outputDir = OUT) {
  const result = spawnSync(process.execPath, [hook], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command } }),
    env: { PATH: process.env.PATH, SSLZ_HOOK_OUTPUT_DIR: outputDir },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput.permissionDecision : "prompt";
}
const approved = [
  "node scripts/startup-status.mjs",
  `node scripts/startup-preflight.mjs inspect --profile aks --profile postgresql --save ${OUT}/preflight.json --output summary`,
  `mkdir -p ${OUT} && node scripts/startup-preflight.mjs inspect --profile aks --save ${OUT}/preflight.json`,
  `node scripts/startup-input-write.mjs --kind startup --output ${OUT}/startup-input.json --preflight ${OUT}/preflight.json <<'EOF'\n{"workload": {"requiresKubernetes": true}}\nEOF`,
  `echo '{"a": 1}' | node scripts/startup-input-write.mjs --kind regional --output ${OUT}/regional-input.json`,
  `node scripts/startup-regional-evidence.mjs collect --input ${OUT}/regional-input.json --postgresql-input ${OUT}/postgresql-input.json --save ${OUT}/regional-evidence.json`,
  `node scripts/startup-regional-plan.mjs plan --input ${OUT}/regional-input.json --evidence ${OUT}/regional-evidence.json --evidence-environment nonprod`,
  `node scripts/startup-workload-plan.mjs plan --input ${OUT}/startup-input.json --output json > ${OUT}/workload-plan.json`,
  `node scripts/startup-iac-plan.mjs generate --input ${OUT}/iac-input.json --provider both --output-dir ${OUT}`,
  "node scripts/startup-regional-evidence.mjs --help",
  // B3-6, B3-9, B3-13, B3-4: answers as one single-quoted argument or a file, saved plans, the builder, the digests.
  `node scripts/startup-input-write.mjs --kind iac-settings --output ${OUT}/iac-settings.json --answers '{"planId": "x", "note": "a b"}'`,
  `node scripts/startup-input-write.mjs --kind connectivity --answers-file ${OUT}/source/answers.json --output ${OUT}/connectivity-input.json`,
  `node scripts/startup-regional-plan.mjs plan --input ${OUT}/regional-input.json --evidence ${OUT}/regional-evidence.json --evidence-environment prod --save ${OUT}/regional-plan-prod.json`,
  `node scripts/startup-iac-input-build.mjs build --workload-plan ${OUT}/workload-plan.json --regional-plan ${OUT}/regional-plan-prod.json --postgresql-plan ${OUT}/postgresql-plan.json --settings ${OUT}/iac-settings.json --output ${OUT}/iac-input.json --preflight ${OUT}/preflight.json`,
  `node scripts/startup-connectivity-digest.mjs digest --source-assessment ${OUT}/source/gcp.json --target ${OUT}/source/azure.json`,
];
for (const command of approved) assert.equal(decide(command), "allow", command);
const prompted = [
  "az group create --name rg --location eastus2",
  'node scripts/startup-preflight.mjs inspect --prod-subscription "$SSLZ_PROD_SUBSCRIPTION_ID"',
  `node scripts/startup-input-write.mjs --kind startup --output ${OUT}/../../escape.json <<'EOF'\n{}\nEOF`,
  `node scripts/startup-input-write.mjs --kind startup --output .sslz/generated/other/x.json <<'EOF'\n{}\nEOF`,
  `node scripts/startup-input-write.mjs --kind startup --output ${OUT}/x.json <<EOF\n{"a": "$HOME"}\nEOF`,
  `cat > ${OUT}/startup-input.json <<'EOF'\n{}\nEOF`,
  `node -e 'require("fs").writeFileSync("${OUT}/x.json", "{}")'`,
  `node scripts/startup-deployment-integration.mjs preview --plan ${OUT}/plan.json --provider bicep --environment prod`,
  "node scripts/startup-provider-remediation.mjs apply --plan x",
  `node scripts/startup-workload-plan.mjs plan --input ${OUT}/startup-input.json > /tmp/out.json`,
  `node scripts/startup-status.mjs; rm -rf ${OUT}`,
  "node scripts/startup-status.mjs && git check-ignore .sslz",
  `node scripts/startup-regional-plan.mjs plan --input /etc/passwd`,
  `node scripts/startup-input-write.mjs --kind startup --output ${OUT}/x.json --answers '{"a": 1}' ; rm -rf ${OUT}`,
  `node scripts/startup-input-write.mjs --kind startup --output ${OUT}/x.json --answers "{\\"a\\": \\"$HOME\\"}"`,
  `node scripts/startup-input-write.mjs --kind startup --output ${OUT}/x.json --answers-file /etc/passwd`,
  `node scripts/startup-regional-plan.mjs plan --input ${OUT}/regional-input.json --save /tmp/plan.json`,
  `node scripts/startup-connectivity-digest.mjs digest --source-assessment ~/gcp.json --target ${OUT}/azure.json`,
];
for (const command of prompted) assert.equal(decide(command), "prompt", command);
assert.equal(decide("node scripts/startup-status.mjs", "/tmp/anywhere"), "prompt", "An unsafe output folder approves nothing.");

// 5. The snapshot script: only the named roles, ids and emails hashed, compare catches a change. Fake Azure CLI.
const snapshot = resolve(here, "snapshot.mjs");
const snapCalls = join(work, "snap-calls.log");
const snapAz = join(work, "snap-az.mjs");
writeFileSync(
  snapAz,
  `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(snapCalls)}, args.join(" ") + "\\n");
if (args[0] === "account") process.stdout.write(JSON.stringify(${JSON.stringify(PROD)}));
else if (args[0] === "group") process.stdout.write(JSON.stringify([{ name: process.env.SNAP_RG ?? "rg-a" }]));
else process.stdout.write(JSON.stringify([{ id: "/subscriptions/${PROD}/x", contact: "founder@contoso.example" }]));
`,
);
chmodSync(snapAz, 0o755);
const snapEnv = {
  PATH: process.env.PATH,
  SSLZ_HARNESS_AZ: snapAz,
  SSLZ_HARNESS_SUBSCRIPTIONS: JSON.stringify({ prod: "Sub-Prod", nonprod: "Sub-Nonprod" }),
};
const snap = (argv, extra = {}) =>
  spawnSync(process.execPath, [snapshot, ...argv], { env: { ...snapEnv, ...extra }, encoding: "utf8" });
for (const [argv, extra] of [
  [["take", "management", join(work, "s.json")], {}],
  [["take", "prod", join(work, "s.json")], { SSLZ_HARNESS_SUBSCRIPTIONS: "" }],
]) {
  assert.equal(snap(argv, extra).status, 2, `refused: ${argv.join(" ")}`);
}
assert.equal(existsSync(snapCalls), false, "A refused snapshot calls no Azure CLI.");
const before = join(work, "before.json");
const after = join(work, "after.json");
assert.equal(snap(["take", "prod", before]).status, 0);
assert.match(readFileSync(snapCalls, "utf8"), /^account show --subscription Sub-Prod /);
for (const line of readFileSync(snapCalls, "utf8").trim().split("\n").slice(1)) {
  assert.match(line, /^(\S+ )*(list|show)( |$)|^rest --method get /, `read-only call: ${line}`);
  assert.match(line, new RegExp(`--subscription ${PROD}`), "Every call names the subscription explicitly.");
}
const snapText = readFileSync(before, "utf8");
assert.doesNotMatch(snapText, new RegExp(PROD), "No subscription id in a snapshot.");
assert.doesNotMatch(snapText, /founder@contoso\.example/, "No email in a snapshot.");
assert.match(snapText, /guid:[0-9a-f]{12}/);
assert.equal(snap(["take", "prod", after]).status, 0);
assert.equal(snap(["compare", before, after]).status, 0, "Identical state compares unchanged.");
assert.equal(snap(["take", "prod", after], { SNAP_RG: "rg-b" }).status, 0);
const changed = snap(["compare", before, after]);
assert.equal(changed.status, 1);
assert.match(changed.stdout, /CHANGED in resourceGroups/);

// 6. The turn runner refuses a bad case name before doing anything.
for (const argv of [["turn", "../escape", "hi"], ["turn", "harness", "hi"], ["calls"], ["deploy", "phase-b3-1"]]) {
  const result = spawnSync(process.execPath, [resolve(here, "turn.mjs"), ...argv], { encoding: "utf8" });
  assert.equal(result.status, 2, `turn.mjs ${argv.join(" ")} refused`);
}

rmSync(work, { recursive: true, force: true });
console.log(
  "Validation harness tests passed: az guard (refusals, 5 MB pass-through, exit codes), permission hook, " +
    "snapshot (read-only, redacted, compare) and turn runner argument checks.",
);
