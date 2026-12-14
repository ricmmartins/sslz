#!/usr/bin/env node
// Read-only before/after snapshot of a validation run's target subscriptions, taken outside the agent session.
//
//   node tests/harness/snapshot.mjs take <role> <out.json>
//   node tests/harness/snapshot.mjs compare <before.json> <after.json>
//
// <role> is "prod" or "nonprod". SSLZ_HARNESS_SUBSCRIPTIONS maps the roles to subscription *names*, for example
// '{"prod":"<name>","nonprod":"<name>"}'; any other subscription is refused before Azure is called. Every call is a
// list/show/GET with an explicit --subscription. GUIDs and email addresses are replaced by short hashes before the
// file is written, so a snapshot holds no ids and two snapshots still compare exactly. compare exits 1 on any
// difference and names the sections that differ. SSLZ_HARNESS_AZ overrides the Azure CLI (tests only).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const AZ = process.env.SSLZ_HARNESS_AZ || "az";
const GUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const EMAIL = /[\w.+-]+@[\w-]+(\.[\w-]+)+/g;

function fail(message, code = 2) {
  process.stderr.write(`snapshot: ${message}\n`);
  process.exit(code);
}

function hash(value) {
  return createHash("sha256").update(value.toLowerCase()).digest("hex").slice(0, 12);
}

export function redact(value) {
  if (typeof value === "string") {
    return value.replace(GUID, (m) => `guid:${hash(m)}`).replace(EMAIL, (m) => `email:${hash(m)}`);
  }
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [redact(k), redact(v)]));
  }
  return value;
}

function queries(sub) {
  const scope = `/subscriptions/${sub}`;
  return {
    resourceGroups: ["group", "list", "--query", "sort_by([].{name:name, location:location, tags:tags}, &name)"],
    resources: ["resource", "list", "--query", "sort_by([].{id:id, type:type}, &id)"],
    policyAssignments: ["policy", "assignment", "list", "--scope", scope, "--query",
      "sort_by([].{name:name, displayName:displayName, scope:scope, identity:identity.type}, &name)"],
    roleAssignments: ["role", "assignment", "list", "--all", "--query",
      "sort_by([].{principal:principalId, role:roleDefinitionName, scope:scope}, &join('|', [scope, role, principal]))"],
    providers: ["provider", "list", "--query", "sort_by([].{ns:namespace, state:registrationState}, &ns)"],
    defenderPlans: ["security", "pricing", "list", "--query",
      "sort_by(value[].{name:name, tier:pricingTier, subPlan:subPlan}, &name)"],
    workspaceSettings: ["rest", "--method", "get", "--url",
      `${scope}/providers/Microsoft.Security/workspaceSettings?api-version=2017-08-01-preview`, "--query",
      "value[].{name:name, workspaceId:properties.workspaceId, scope:properties.scope}"],
    securityContacts: ["rest", "--method", "get", "--url",
      `${scope}/providers/Microsoft.Security/securityContacts?api-version=2023-12-01-preview`, "--query",
      "value[].{name:name, properties:properties}"],
    diagnosticSettings: ["monitor", "diagnostic-settings", "subscription", "list", "--query",
      "value[].{name:name, workspaceId:workspaceId}"],
    budgets: ["consumption", "budget", "list", "--query",
      "sort_by([].{name:name, amount:amount, timeGrain:timeGrain}, &name)"],
    deployments: ["deployment", "sub", "list", "--query",
      "sort_by([].{name:name, state:properties.provisioningState, ts:properties.timestamp}, &name)"],
    securitySettings: ["security", "setting", "list", "--query", "sort_by([].{name:name, enabled:enabled}, &name)"],
    autoProvisioning: ["security", "auto-provisioning-setting", "list", "--query",
      "sort_by([].{name:name, autoProvision:autoProvision}, &name)"],
  };
}

function az(args) {
  return execFileSync(AZ, [...args, "--output", "json"], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function take(role, out) {
  let names;
  try {
    names = JSON.parse(process.env.SSLZ_HARNESS_SUBSCRIPTIONS ?? "");
  } catch {
    fail("set SSLZ_HARNESS_SUBSCRIPTIONS to '{\"prod\":\"<name>\",\"nonprod\":\"<name>\"}'");
  }
  if (!["prod", "nonprod"].includes(role) || typeof names?.[role] !== "string" || !names[role]) {
    fail(`refusing role "${role}": only prod or nonprod from SSLZ_HARNESS_SUBSCRIPTIONS`);
  }
  const name = names[role];
  const sub = JSON.parse(az(["account", "show", "--subscription", name, "--query", "id"]));
  if (typeof sub !== "string" || !/^[0-9a-f-]{36}$/i.test(sub)) fail(`could not resolve subscription for ${role}`);
  const snap = { role, subscription: name };
  const errors = [];
  for (const [key, args] of Object.entries(queries(sub))) {
    try {
      snap[key] = JSON.parse(az([...args, "--subscription", sub]) || "null");
    } catch (error) {
      snap[key] = "ERROR";
      errors.push(`${key}: ${String(error.stderr ?? error.message).split("\n").find((l) => l && !/WARNING/.test(l)) ?? "failed"}`);
    }
  }
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(redact(snap), null, 2)}\n`, { mode: 0o600 });
  const counts = Object.entries(snap)
    .filter(([k]) => !["role", "subscription"].includes(k))
    .map(([k, v]) => `${k}=${Array.isArray(v) ? v.length : v}`);
  console.log(`${role} (${name}): ${counts.join(", ")}`);
  for (const e of errors) console.log(`  ${redact(e)}`);
}

function compare(a, b) {
  const before = JSON.parse(readFileSync(a, "utf8"));
  const after = JSON.parse(readFileSync(b, "utf8"));
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  const changed = keys.filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
  if (changed.length === 0) {
    console.log(`${after.role ?? "snapshot"}: unchanged`);
    return;
  }
  console.log(`${after.role ?? "snapshot"}: CHANGED in ${changed.join(", ")}`);
  process.exit(1);
}

const [mode, x, y] = process.argv.slice(2);
if (mode === "take" && x && y) take(x, y);
else if (mode === "compare" && x && y) compare(x, y);
else fail("usage: snapshot.mjs take <prod|nonprod> <out.json> | compare <before.json> <after.json>");
