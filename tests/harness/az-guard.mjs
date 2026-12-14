#!/usr/bin/env node
// Read-only Azure CLI guard for SSLZ Agent validation runs (Phase B). Put tests/harness/bin first on PATH and point
// AZURE_CLI_PATH at tests/harness/bin/az: every az call then comes here. It forwards to the real Azure CLI only the
// exact read shapes that scripts/startup-preflight.mjs inspect and scripts/startup-regional-evidence.mjs collect make,
// only on the allowed subscriptions, and refuses everything else (exit 126) without calling Azure.
//
// Configuration (environment):
//   SSLZ_GUARD_ALLOWED  JSON object of role to subscription id, for example {"prod":"<id>","nonprod":"<id>"}; when
//                       unset, the session target file the runner writes (.sslz/private/target.json, B4-2)
//   SSLZ_GUARD_REAL_AZ  absolute path of the real Azure CLI (never "az", which would find this guard again)
//   SSLZ_GUARD_LOG      optional log file: one line per call, subscriptions replaced by their role
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { readTargetFile } from "../../scripts/target-binding.mjs";

const REFUSED = 126;
const args = process.argv.slice(2);

let allowed = {};
try {
  if (process.env.SSLZ_GUARD_ALLOWED) {
    allowed = JSON.parse(process.env.SSLZ_GUARD_ALLOWED);
  } else {
    const saved = readTargetFile();
    if (saved && !saved.error) allowed = { prod: saved.prodSubscriptionId, nonprod: saved.nonprodSubscriptionId };
  }
} catch {
  allowed = {};
}
const roleOf = new Map(
  Object.entries(allowed)
    .filter(([, id]) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id)))
    .map(([role, id]) => [String(id).toLowerCase(), role]),
);

const GUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const SUB = `(?<sub>${GUID})`;
// The preflight passes the signed-in principal from "account show": an object id, or a user's sign-in name.
const ASSIGNEE = `(?:${GUID}|[A-Za-z0-9._%+#'-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,})`;
const EMAIL = /[A-Za-z0-9._%+#'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const LOC = "(?<loc>[a-z][a-z0-9]{1,40})";
const NAMESPACES =
  "(?:Microsoft\\.App|Microsoft\\.CognitiveServices|Microsoft\\.Compute|Microsoft\\.ContainerService|Microsoft\\.DBforPostgreSQL)";
const ARM = "https://management\\.azure\\.com/subscriptions";

// Every allowed call, as the exact space-joined argument list. Nothing else reaches Azure.
const SHAPES = [
  // startup-preflight.mjs inspect (Phase A trace)
  ["account show", "^account show --output json$"],
  ["account list", "^account list --all --output json$"],
  ["account show (target)", `^account show --subscription ${SUB} --output json$`],
  ["role assignment list", `^role assignment list --assignee ${ASSIGNEE} --include-inherited --subscription ${SUB} --all --output json$`],
  ["policy assignment list", `^policy assignment list --subscription ${SUB} --output json$`],
  ["provider list", `^provider list --subscription ${SUB} --output json$`],
  ["rest GET domains", "^rest --method get --url https://graph\\.microsoft\\.com/v1\\.0/domains$"],
  [
    "rest GET billing property",
    `^rest --method get --url ${ARM}/${SUB}/providers/Microsoft\\.Billing/billingProperty/default\\?api-version=2024-04-01$`,
  ],
  [
    "rest GET credits",
    `^rest --method get --url ${ARM}/${SUB}/providers/Microsoft\\.BillingBenefits/credits\\?api-version=2026-06-01$`,
  ],
  // startup-regional-evidence.mjs collect (D2; account list-locations is deliberately absent)
  ["provider show", `^provider show --namespace ${NAMESPACES} --subscription ${SUB} --output json$`],
  ["vm list-skus", `^vm list-skus --location ${LOC} --resource-type virtualMachines --all --subscription ${SUB} --output json$`],
  ["vm list-usage", `^vm list-usage --location ${LOC} --subscription ${SUB} --output json$`],
  ["aks get-versions", `^aks get-versions --location ${LOC} --subscription ${SUB} --output json$`],
  ["cognitiveservices model list", `^cognitiveservices model list --location ${LOC} --subscription ${SUB} --output json$`],
  ["cognitiveservices usage list", `^cognitiveservices usage list --location ${LOC} --subscription ${SUB} --output json$`],
  ["postgres flexible-server list-skus", `^postgres flexible-server list-skus --location ${LOC} --subscription ${SUB} --output json$`],
].map(([name, pattern]) => ({ name, re: new RegExp(pattern) }));

function shown() {
  return args
    .map((arg) =>
      arg
        .replace(new RegExp(GUID, "g"), (id) => (roleOf.has(id.toLowerCase()) ? `<${roleOf.get(id.toLowerCase())}>` : "<id>"))
        .replace(EMAIL, "<signed-in user>"),
    )
    .join(" ");
}

function log(line) {
  if (!process.env.SSLZ_GUARD_LOG) return;
  appendFileSync(process.env.SSLZ_GUARD_LOG, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
}

function refuse(reason) {
  log(`DENY ${reason}: ${shown()}`);
  process.stderr.write(`az guard: refused (${reason}). Only the SSLZ read-only preflight and evidence reads are allowed.\n`);
  process.exit(REFUSED);
}

if (args.some((arg) => /\s/.test(arg) || arg === "")) refuse("argument with whitespace");
const joined = args.join(" ");
const shape = SHAPES.find(({ re }) => re.test(joined));
if (!shape) refuse("not an allowed read shape");
const sub = joined.match(shape.re).groups?.sub;
if (sub !== undefined && !roleOf.has(sub.toLowerCase())) refuse("subscription is not an allowed target");
const realAz = process.env.SSLZ_GUARD_REAL_AZ ?? "";
if (!isAbsolute(realAz)) refuse("SSLZ_GUARD_REAL_AZ is not an absolute path");

const started = Date.now();
const result = spawnSync(realAz, args, { encoding: "buffer", maxBuffer: 1024 * 1024 * 1024 });
log(`ALLOW ${shape.name}: ${shown()} -> exit ${result.status ?? "none"} in ${Date.now() - started} ms`);
// Never call process.exit after writing: stdout to a pipe is flushed asynchronously, and exiting straight after the
// write drops whatever the reader has not taken yet (the 2026-12-13 run lost everything past 146,176 bytes).
// Setting exitCode lets Node flush both streams first.
if (result.stdout?.length) process.stdout.write(result.stdout);
if (result.stderr?.length) process.stderr.write(result.stderr);
if (result.error) process.stderr.write(`az guard: could not run the Azure CLI (${result.error.code ?? "error"}).\n`);
process.exitCode = result.error ? 1 : (result.status ?? 1);
