#!/usr/bin/env node

// Writes one planner input from structured answers (JSON on stdin) to an ignored file under .sslz/generated/, so no
// agent client needs a generic file-write tool, heredoc or ad hoc script. It validates the answers against the
// planner's input schema first and writes nothing on any error.
//
// Answers never need to contain IDs. These exact string values are filled in from the session instead:
//   "sslz:prod-subscription", "sslz:nonprod-subscription"  from SSLZ_PROD/NONPROD_SUBSCRIPTION_ID, or
//                                                           SSLZ_STARTUP_SUBSCRIPTION_ID for both, or the --preflight target
//   "sslz:tenant"                                          from the --preflight target
// Output names the file, its digest and the tokens filled; it never prints a value.

import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateDocument } from "./validate-agent-contracts.mjs";
import { targetFromEnvironment } from "./startup-preflight.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const generatedRoot = resolve(root, ".sslz/generated");

const KINDS = {
  startup: "startup-input.schema.json",
  regional: "regional-planning-input.schema.json",
  postgresql: "postgresql-regional-plan-input.schema.json",
  "postgresql-migration": "postgresql-migration-plan-input.schema.json",
  "container-image-cicd": "container-image-cicd-plan-input.schema.json",
  connectivity: "connectivity-plan-input.schema.json",
  "control-plane-ownership": "control-plane-ownership-plan-input.schema.json",
  "program-lineage": "program-lineage-input.schema.json",
  "container-apps-cool": "container-apps-cool-profile-input.schema.json",
  iac: {
    "1.0.0": "iac-plan-input.schema.json",
    "2.0.0": "iac-plan-input-v2.schema.json",
    "3.0.0": "iac-plan-input-v3.schema.json",
  },
};
const TOKENS = {
  "sslz:prod-subscription": "prodSubscriptionId",
  "sslz:nonprod-subscription": "nonprodSubscriptionId",
  "sslz:tenant": "tenantId",
};
const uuidPattern = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;
const forbiddenValues = [
  [/-----BEGIN [A-Z ]+PRIVATE KEY-----/, "a private key"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i, "a bearer token"],
  [/\b(?:AccountKey|SharedAccessKey|ClientSecret|Password)\s*=/i, "a secret"],
  [/(?:[?&]sig=|SharedAccessSignature\s+)/i, "a SAS signature"],
  [/\b(?:ghp|github_pat)_[A-Za-z0-9_]{20,}\b/, "a GitHub token"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/, "a JSON web token"],
  [/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i, "an email address"],
];

class WriteError extends Error {}

function usage() {
  return [
    "Usage: startup-input-write.mjs --kind <kind> --output .sslz/generated/<name>/<file>.json",
    "         [--preflight .sslz/generated/<name>/preflight.json] [--replace]   (answers: JSON on stdin)",
    `Kinds: ${Object.keys(KINDS).join(", ")}.`,
    'Use "sslz:prod-subscription", "sslz:nonprod-subscription" and "sslz:tenant" instead of IDs.',
    "Writes one ignored local file after schema validation. No Azure call; prints no IDs.",
  ].join("\n");
}

function parseArguments(argv) {
  const options = { replace: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const value = argv[index + 1];
    if (argument === "--help" || argument === "-h") return { help: true };
    if (["--kind", "--output", "--preflight"].includes(argument) && value) {
      options[argument.slice(2)] = value;
      index += 1;
    } else if (argument === "--replace") {
      options.replace = true;
    } else {
      throw new WriteError(`Unknown or incomplete argument: ${argument}`);
    }
  }
  if (!options.kind || !Object.hasOwn(KINDS, options.kind)) {
    throw new WriteError(`--kind must be one of: ${Object.keys(KINDS).join(", ")}.`);
  }
  if (!options.output) throw new WriteError("--output is required.");
  return options;
}

function insideGeneratedRoot(path, label) {
  const absolute = resolve(root, path);
  const fromGenerated = relative(generatedRoot, absolute);
  if (!fromGenerated || fromGenerated.startsWith("..") || fromGenerated.startsWith(sep) || /^[A-Za-z]:/.test(fromGenerated)) {
    throw new WriteError(`${label} must be inside .sslz/generated/.`);
  }
  return absolute;
}

// Refuses any symbolic link between the repository and the target, so a planted link cannot redirect the write.
function assertNoLinks(absolute) {
  let current = root;
  for (const part of relative(root, absolute).split(sep)) {
    current = resolve(current, part);
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) {
      throw new WriteError("The output path must not pass through a symbolic link.");
    }
  }
}

function sessionTarget(preflight) {
  const fromEnvironment = targetFromEnvironment();
  if (fromEnvironment.error) throw new WriteError(fromEnvironment.error);
  const environmentTarget = fromEnvironment.missing
    ? null
    : {
        prodSubscriptionId: (fromEnvironment.startupSubscriptionId ?? fromEnvironment.prodSubscriptionId).toLowerCase(),
        nonprodSubscriptionId: (fromEnvironment.startupSubscriptionId ?? fromEnvironment.nonprodSubscriptionId).toLowerCase(),
      };
  const preflightTarget = preflight
    ? {
        tenantId: preflight.target?.tenantId?.toLowerCase() ?? null,
        prodSubscriptionId: preflight.target?.prodSubscriptionId?.toLowerCase() ?? null,
        nonprodSubscriptionId: preflight.target?.nonprodSubscriptionId?.toLowerCase() ?? null,
      }
    : null;
  if (
    environmentTarget &&
    preflightTarget &&
    (environmentTarget.prodSubscriptionId !== preflightTarget.prodSubscriptionId ||
      environmentTarget.nonprodSubscriptionId !== preflightTarget.nonprodSubscriptionId)
  ) {
    throw new WriteError(
      "The saved preflight was run for different subscriptions than this session's SSLZ_* target. Run the preflight again.",
    );
  }
  return { ...preflightTarget, ...environmentTarget, tenantId: preflightTarget?.tenantId ?? null };
}

function fillTokens(value, target, filled, path = "$") {
  if (Array.isArray(value)) return value.map((item, index) => fillTokens(item, target, filled, `${path}[${index}]`));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, fillTokens(child, target, filled, `${path}.${key}`)]),
    );
  }
  if (typeof value === "string" && Object.hasOwn(TOKENS, value)) {
    const resolved = target[TOKENS[value]];
    if (!resolved) {
      throw new WriteError(
        value === "sslz:tenant"
          ? `${path} uses "sslz:tenant", which needs --preflight with a saved preflight result.`
          : `${path} uses "${value}", but no target is set: restart through scripts/start-sslz-agent.sh or pass --preflight.`,
      );
    }
    filled.add(value);
    return resolved;
  }
  if (typeof value === "string" && /^sslz:/.test(value)) {
    throw new WriteError(`${path} uses an unknown token. Use one of: ${Object.keys(TOKENS).join(", ")}.`);
  }
  if (typeof value === "string") {
    for (const [pattern, label] of forbiddenValues) {
      if (pattern.test(value)) throw new WriteError(`${path} looks like ${label}; it is not allowed in a planner input.`);
    }
  }
  return value;
}

function schemaFor(kind, answers) {
  const entry = KINDS[kind];
  const name = typeof entry === "string" ? entry : entry[answers?.schemaVersion];
  if (!name) {
    throw new WriteError(`An iac input needs schemaVersion ${Object.keys(KINDS.iac).join(", ")}.`);
  }
  return { name, schema: JSON.parse(readFileSync(resolve(root, "agent/schemas", name), "utf8")) };
}

function writeInput(options, stdinText) {
  const absolute = insideGeneratedRoot(options.output, "--output");
  if (!absolute.endsWith(".json")) throw new WriteError("--output must be a .json file.");
  assertNoLinks(absolute);
  if (existsSync(absolute) && !options.replace) {
    throw new WriteError("The output file already exists. Add --replace to overwrite it after the founder approves.");
  }
  let answers;
  try {
    answers = JSON.parse(stdinText);
  } catch {
    throw new WriteError("The answers on stdin are not valid JSON.");
  }
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
    throw new WriteError("The answers on stdin must be one JSON object.");
  }
  let preflight = null;
  if (options.preflight) {
    const preflightPath = insideGeneratedRoot(options.preflight, "--preflight");
    if (!existsSync(preflightPath)) throw new WriteError("The --preflight file does not exist.");
    preflight = JSON.parse(readFileSync(preflightPath, "utf8"));
  }
  const filled = new Set();
  const document = fillTokens(answers, sessionTarget(preflight), filled);
  const { name, schema } = schemaFor(options.kind, document);
  try {
    validateDocument(schema, document);
  } catch (error) {
    throw new WriteError(`The answers do not match ${name}: ${error.message.replace(uuidPattern, "<id>")}`);
  }

  mkdirSync(dirname(absolute), { recursive: true, mode: 0o700 });
  assertNoLinks(absolute);
  if (!realpathSync(dirname(absolute)).startsWith(realpathSync(generatedRoot))) {
    throw new WriteError("--output must be inside .sslz/generated/.");
  }
  const content = `${JSON.stringify(document, null, 2)}\n`;
  const temporary = `${absolute}.${process.pid}.tmp`;
  const descriptor = openSync(temporary, "wx", 0o600);
  try {
    writeSync(descriptor, content);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  try {
    renameSync(temporary, absolute);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  return {
    written: relative(root, absolute).split(sep).join("/"),
    kind: options.kind,
    schema: `agent/schemas/${name}`,
    sha256: createHash("sha256").update(content).digest("hex"),
    filledFromSession: [...filled].sort(),
    azureCalls: "none",
  };
}

function main() {
  try {
    const options = parseArguments(process.argv.slice(2));
    if (options.help) {
      console.log(usage());
      return;
    }
    if (process.stdin.isTTY) throw new WriteError("Pipe the answers as one JSON object on stdin.");
    console.log(JSON.stringify(writeInput(options, readFileSync(0, "utf8")), null, 2));
  } catch (error) {
    if (!(error instanceof WriteError)) throw error;
    console.error(`Input not written: ${error.message}`);
    process.exitCode = 2;
  }
}

export { KINDS, TOKENS, writeInput };

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
