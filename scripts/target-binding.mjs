#!/usr/bin/env node

// B4-2: keeps tenant and subscription IDs out of the agent's context. The real IDs live in one private file,
// .sslz/private/target.json (mode 0600, git-ignored, denied to the agent), written by the launcher and completed
// with the tenant by the preflight. Everything an agent reads (command output and the files under .sslz/generated/)
// shows role tokens instead:
//   sslz:tenant                the tenant
//   sslz:prod-subscription     the production subscription
//   sslz:nonprod-subscription  the non-production subscription
//   sslz:startup-subscription  the one subscription, in one-subscription mode
// Scripts resolve the tokens back to the real IDs in memory when they need them (redact on write, rehydrate on read),
// so digests and checks still bind to the real target.
//
// The SSLZ_* variables still work for tests and direct use, and take precedence; the launcher moves them into the
// file and removes them from the agent's environment.
//
//   node scripts/target-binding.mjs save    write the file from the SSLZ_* variables (the launcher runs this)
//   node scripts/target-binding.mjs clear   delete the file (planning-only mode)
// Neither prints an ID.

import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const TARGET_FILE = ".sslz/private/target.json";
const TARGET_VARIABLES = {
  prod: "SSLZ_PROD_SUBSCRIPTION_ID",
  nonprod: "SSLZ_NONPROD_SUBSCRIPTION_ID",
  startup: "SSLZ_STARTUP_SUBSCRIPTION_ID",
};
const TOKENS = {
  tenant: "sslz:tenant",
  prod: "sslz:prod-subscription",
  nonprod: "sslz:nonprod-subscription",
  startup: "sslz:startup-subscription",
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

class TargetBindingError extends Error {}

function targetFilePath(environment = process.env) {
  return resolve(root, (environment.SSLZ_TARGET_FILE ?? "").trim() || TARGET_FILE);
}

// The session target from the SSLZ_* variables, else from the private file. Same shape as before B4-2:
// { startupSubscriptionId } | { prodSubscriptionId, nonprodSubscriptionId } | { missing: true } | { error }.
function targetFromEnvironment(environment = process.env) {
  const value = (name) => (environment[name] ?? "").trim();
  const prod = value(TARGET_VARIABLES.prod);
  const nonprod = value(TARGET_VARIABLES.nonprod);
  const startup = value(TARGET_VARIABLES.startup);
  if (startup && (prod || nonprod)) {
    return {
      error: `Both ${TARGET_VARIABLES.startup} and the production/non-production variables are set. Unset one mode and run again.`,
    };
  }
  if (startup) return { startupSubscriptionId: startup, source: "environment" };
  if (prod && nonprod) return { prodSubscriptionId: prod, nonprodSubscriptionId: nonprod, source: "environment" };
  if (prod || nonprod) {
    return {
      error: `Only one of ${TARGET_VARIABLES.prod} and ${TARGET_VARIABLES.nonprod} is set. Set both, or restart through scripts/start-sslz-agent.sh.`,
    };
  }
  if ((environment.SSLZ_DISCOVERY_ONLY ?? "").trim()) return { missing: true };
  const saved = readTargetFile(environment);
  if (saved?.error) return { error: saved.error };
  if (saved?.mode === "one-subscription") return { startupSubscriptionId: saved.prodSubscriptionId, source: "session-file" };
  if (saved) {
    return {
      prodSubscriptionId: saved.prodSubscriptionId,
      nonprodSubscriptionId: saved.nonprodSubscriptionId,
      source: "session-file",
    };
  }
  return { missing: true };
}

function readTargetFile(environment = process.env) {
  const path = targetFilePath(environment);
  if (!existsSync(path)) return null;
  if (lstatSync(path).isSymbolicLink()) return { error: "The session target file must not be a symbolic link." };
  let document;
  try {
    document = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { error: "The session target file is not valid JSON. Restart through scripts/start-sslz-agent.sh." };
  }
  const ids = [document.prodSubscriptionId, document.nonprodSubscriptionId, document.tenantId ?? null];
  if (
    document.schemaVersion !== "1.0.0" ||
    !["prod-nonprod-pair", "one-subscription"].includes(document.mode) ||
    !ids.slice(0, 2).every((id) => UUID.test(id ?? "")) ||
    (ids[2] !== null && !UUID.test(ids[2])) ||
    (document.mode === "one-subscription") !== (ids[0].toLowerCase() === ids[1].toLowerCase())
  ) {
    return { error: "The session target file is not usable. Restart through scripts/start-sslz-agent.sh." };
  }
  return {
    mode: document.mode,
    prodSubscriptionId: ids[0].toLowerCase(),
    nonprodSubscriptionId: ids[1].toLowerCase(),
    tenantId: ids[2]?.toLowerCase() ?? null,
  };
}

function writeTargetFile(target, environment = process.env) {
  const path = targetFilePath(environment);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) {
    throw new TargetBindingError("The session target file must not be a symbolic link.");
  }
  const content = `${JSON.stringify(
    {
      schemaVersion: "1.0.0",
      mode: target.prodSubscriptionId === target.nonprodSubscriptionId ? "one-subscription" : "prod-nonprod-pair",
      prodSubscriptionId: target.prodSubscriptionId,
      nonprodSubscriptionId: target.nonprodSubscriptionId,
      tenantId: target.tenantId ?? null,
    },
    null,
    2,
  )}\n`;
  const temporary = `${path}.${process.pid}.tmp`;
  const descriptor = openSync(temporary, "wx", 0o600);
  try {
    writeSync(descriptor, content);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  renameSync(temporary, path);
}

// The real IDs of this session, lowercased: { tenantId, prodSubscriptionId, nonprodSubscriptionId }, each or null.
function sessionBinding(environment = process.env) {
  const target = targetFromEnvironment(environment);
  const saved = target.error ? null : readTargetFile(environment);
  const prod = (target.startupSubscriptionId ?? target.prodSubscriptionId ?? "").toLowerCase() || null;
  const nonprod = (target.startupSubscriptionId ?? target.nonprodSubscriptionId ?? "").toLowerCase() || null;
  const savedTenant =
    saved && !saved.error && saved.prodSubscriptionId === prod && saved.nonprodSubscriptionId === nonprod ? saved.tenantId : null;
  return {
    tenantId: savedTenant,
    prodSubscriptionId: UUID.test(prod ?? "") ? prod : null,
    nonprodSubscriptionId: UUID.test(nonprod ?? "") ? nonprod : null,
  };
}

// The preflight learns the tenant from Azure and records it with the session's subscriptions.
function recordTenant(tenantId, environment = process.env) {
  const binding = sessionBinding(environment);
  if (!UUID.test(tenantId ?? "") || !binding.prodSubscriptionId || !binding.nonprodSubscriptionId) return false;
  if (binding.tenantId === tenantId.toLowerCase()) return true;
  // Only an existing session file for the same subscriptions (the launcher's) is updated; a run from bare SSLZ_*
  // variables creates nothing.
  const saved = readTargetFile(environment);
  if (
    !saved ||
    saved.error ||
    saved.prodSubscriptionId !== binding.prodSubscriptionId ||
    saved.nonprodSubscriptionId !== binding.nonprodSubscriptionId
  ) {
    return false;
  }
  writeTargetFile({ ...binding, tenantId: tenantId.toLowerCase() }, environment);
  return true;
}

function pairs(binding) {
  const list = [];
  if (binding.tenantId) list.push([binding.tenantId, TOKENS.tenant]);
  if (binding.prodSubscriptionId && binding.prodSubscriptionId === binding.nonprodSubscriptionId) {
    list.push([binding.prodSubscriptionId, TOKENS.startup]);
  } else {
    if (binding.prodSubscriptionId) list.push([binding.prodSubscriptionId, TOKENS.prod]);
    if (binding.nonprodSubscriptionId) list.push([binding.nonprodSubscriptionId, TOKENS.nonprod]);
  }
  return list;
}

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function mapStrings(value, transform) {
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, transform));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [transform(key), mapStrings(child, transform)]));
  }
  return typeof value === "string" ? transform(value) : value;
}

// Real IDs to role tokens, in text (any case).
function redactText(text, binding = sessionBinding()) {
  let result = text;
  for (const [id, token] of pairs(binding)) result = result.replace(new RegExp(escape(id), "gi"), token);
  return result;
}

// Role tokens back to real IDs, in text. Tokens for an unknown target stay as they are.
function rehydrateText(text, binding = sessionBinding()) {
  let result = text;
  const known = pairs(binding);
  if (binding.prodSubscriptionId && binding.prodSubscriptionId === binding.nonprodSubscriptionId) {
    known.push([binding.prodSubscriptionId, TOKENS.prod], [binding.prodSubscriptionId, TOKENS.nonprod]);
  }
  // Longest token first, so sslz:nonprod-subscription is never read as a prefix match.
  for (const [id, token] of known.sort((a, b) => b[1].length - a[1].length)) {
    result = result.replaceAll(token, id);
  }
  return result;
}

const redact = (value, binding = sessionBinding()) => mapStrings(value, (text) => redactText(text, binding));
const rehydrate = (value, binding = sessionBinding()) => mapStrings(value, (text) => rehydrateText(text, binding));

// For shape checks only: any role token left (target unknown in this session) becomes a fixed placeholder ID.
const PLACEHOLDERS = {
  [TOKENS.tenant]: "00000000-0000-4000-8000-00000000000a",
  [TOKENS.prod]: "00000000-0000-4000-8000-00000000000b",
  [TOKENS.nonprod]: "00000000-0000-4000-8000-00000000000c",
  [TOKENS.startup]: "00000000-0000-4000-8000-00000000000b",
  "sslz:other-id": "00000000-0000-4000-8000-0000000000ff",
};
const withPlaceholderIds = (value) =>
  mapStrings(value, (text) =>
    Object.entries(PLACEHOLDERS)
      .sort((a, b) => b[0].length - a[0].length)
      .reduce((result, [token, id]) => result.replaceAll(token, id), text),
  );

// Every GUID left after redaction (an ID outside the session target) is shown as sslz:other-id in command output.
function redactForDisplay(text, binding = sessionBinding()) {
  return redactText(text, binding).replace(GUID, "sslz:other-id");
}

// Installs display redaction on this process's stdout and stderr. Command-line entry points call it first; a later
// call replaces the binding (for example once the preflight knows the tenant).
let displayBinding = null;
function guardAgentOutput(binding = sessionBinding()) {
  displayBinding = binding;
  for (const stream of [process.stdout, process.stderr]) {
    if (stream.sslzGuarded) continue;
    const write = stream.write.bind(stream);
    stream.write = (chunk, encoding, callback) =>
      write(
        typeof chunk === "string" || Buffer.isBuffer(chunk)
          ? redactForDisplay(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk, displayBinding)
          : chunk,
        typeof encoding === "function" ? undefined : encoding,
        typeof encoding === "function" ? encoding : callback,
      );
    stream.sslzGuarded = true;
  }
}

function main(argv) {
  const command = argv[0];
  if (command === "save") {
    const target = targetFromEnvironment({ ...process.env, SSLZ_DISCOVERY_ONLY: "" });
    if (target.error) throw new TargetBindingError(target.error);
    if (target.missing || target.source !== "environment") {
      throw new TargetBindingError("No SSLZ_* target variables are set; nothing to save.");
    }
    const prod = (target.startupSubscriptionId ?? target.prodSubscriptionId).toLowerCase();
    const nonprod = (target.startupSubscriptionId ?? target.nonprodSubscriptionId).toLowerCase();
    if (!UUID.test(prod) || !UUID.test(nonprod)) throw new TargetBindingError("A target variable is not a subscription ID.");
    const previous = readTargetFile(process.env);
    const tenantId =
      previous && !previous.error && previous.prodSubscriptionId === prod && previous.nonprodSubscriptionId === nonprod
        ? previous.tenantId
        : null;
    writeTargetFile({ prodSubscriptionId: prod, nonprodSubscriptionId: nonprod, tenantId }, process.env);
    console.log(`Session target saved to ${TARGET_FILE} (IDs not printed).`);
  } else if (command === "clear") {
    rmSync(targetFilePath(process.env), { force: true });
    console.log(`Session target cleared (${TARGET_FILE}).`);
  } else {
    console.log("Usage: target-binding.mjs save|clear\nsave writes the SSLZ_* target to .sslz/private/target.json; clear deletes it. No IDs printed.");
    if (command && command !== "--help" && command !== "-h") process.exitCode = 2;
  }
}

export {
  GUID,
  TARGET_FILE,
  TARGET_VARIABLES,
  TOKENS,
  TargetBindingError,
  guardAgentOutput,
  readTargetFile,
  recordTenant,
  redact,
  redactForDisplay,
  redactText,
  rehydrate,
  rehydrateText,
  sessionBinding,
  targetFilePath,
  targetFromEnvironment,
  withPlaceholderIds,
  writeTargetFile,
};

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof TargetBindingError)) throw error;
    console.error(`Session target not changed: ${error.message}`);
    process.exitCode = 2;
  }
}
