#!/usr/bin/env node

// Writes one planner input from structured answers to an ignored file under .sslz/generated/, so no agent client
// needs a generic file-write tool, heredoc or ad hoc script. It validates the answers against the planner's input
// schema first and writes nothing on any error. The answers come from --answers '<one JSON object>' (B3-6: no pipe
// or redirection), from --answers-file <path> (a file the founder provided, inside the repository), or on stdin.
//
// Answers never need to contain IDs. These exact string values stand for the session's target:
//   "sslz:prod-subscription", "sslz:nonprod-subscription"  the session target (scripts/target-binding.mjs), or the
//                                                           --preflight target
//   "sslz:tenant"                                          the tenant the preflight recorded, or the --preflight target
// B4-2: the writer checks the document with the real IDs, then writes it with the tokens, so the file an agent reads
// holds no ID; the scripts that read it resolve the tokens again. Output names the file, its digest and the tokens
// used; it never prints a value.
//
// B4-3: a regional input names the saved startup input and workload plan instead of embedding them:
//   { "startupInputFile": ".sslz/generated/<name>/startup-input.json",
//     "workloadPlanFile": ".sslz/generated/<name>/workload-plan.json", ...the regional answers }
// The writer reads both saved files and records them in the input, so the command stays short.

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
import { guardAgentOutput, redact, rehydrate, sessionBinding, targetFromEnvironment } from "./target-binding.mjs";
import { defenderBaselineError } from "./startup-workload-plan.mjs";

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
  "iac-settings": "iac-settings.schema.json",
  iac: {
    "1.0.0": "iac-plan-input.schema.json",
    "2.0.0": "iac-plan-input-v2.schema.json",
    "3.0.0": "iac-plan-input-v3.schema.json",
  },
};
const TOKENS = {
  "sslz:prod-subscription": "prodSubscriptionId",
  "sslz:nonprod-subscription": "nonprodSubscriptionId",
  "sslz:startup-subscription": "prodSubscriptionId",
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
    "         (--answers '<one JSON object>' | --answers-file <path> | answers on stdin)",
    "         [--preflight .sslz/generated/<name>/preflight.json] [--replace]",
    "--answers-file reads a file inside the repository, such as one the founder provided.",
    "For the generator input, write --kind iac-settings and run startup-iac-input-build.mjs; do not pass plans here.",
    'For --kind regional, name the saved files: "startupInputFile" and "workloadPlanFile" (paths under .sslz/generated/).',
    "Inside --answers, write an apostrophe as \\u0027 and a slash as \\u002f; the file stores ' and /. --answers-file is for answers already in a file.",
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
    if (["--kind", "--output", "--preflight", "--answers-file"].includes(argument) && value) {
      options[argument.slice(2)] = value;
      index += 1;
    } else if (argument === "--answers" && value !== undefined) {
      options.answers = value;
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
  if (options.answers !== undefined && options["answers-file"]) {
    throw new WriteError("Use either --answers or --answers-file, not both.");
  }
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
  return {
    ...preflightTarget,
    ...environmentTarget,
    tenantId: preflightTarget?.tenantId ?? sessionBinding().tenantId ?? null,
  };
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
          ? `${path} uses "sslz:tenant", which needs the preflight to have run in this session (or --preflight).`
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

function targetBinding(target) {
  return {
    tenantId: target.tenantId ?? null,
    prodSubscriptionId: target.prodSubscriptionId ?? null,
    nonprodSubscriptionId: target.nonprodSubscriptionId ?? null,
  };
}

// Reads one saved JSON file inside .sslz/generated/ (no links) and resolves its role tokens.
function readSavedDocument(path, label) {
  if (typeof path !== "string" || !path) throw new WriteError(`${label} must name a saved file inside .sslz/generated/.`);
  const absolute = insideGeneratedRoot(path, label);
  assertNoLinks(absolute);
  if (!existsSync(absolute) || !lstatSync(absolute).isFile()) throw new WriteError(`${label} does not exist: ${path}.`);
  try {
    return rehydrate(JSON.parse(readFileSync(absolute, "utf8")));
  } catch {
    throw new WriteError(`${label} is not valid JSON.`);
  }
}

// B4-3: the regional answers name the saved startup input and workload plan; both are read here, not passed inline.
function withSavedFiles(answers) {
  const result = { ...answers };
  for (const [fileKey, key, label] of [
    ["startupInputFile", "startupInput", "startupInputFile"],
    ["workloadPlanFile", "workloadPlan", "workloadPlanFile"],
  ]) {
    if (!Object.hasOwn(result, fileKey)) continue;
    if (Object.hasOwn(result, key)) throw new WriteError(`Give either ${fileKey} or ${key}, not both.`);
    result[key] = readSavedDocument(result[fileKey], label);
    delete result[fileKey];
  }
  return result;
}

// check, when given, runs on the filled and schema-valid document before anything is written.
function writeInput(options, stdinText, check = null) {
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
    throw new WriteError("The answers are not valid JSON.");
  }
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
    throw new WriteError("The answers must be one JSON object.");
  }
  // B3-2: refuse Defender for Resource Manager "off" with the reason, before the schema's generic message.
  const defenderError =
    options.kind === "startup"
      ? defenderBaselineError(answers)
      : options.kind === "iac-settings" && answers.deployment?.paidPlans?.defenderForResourceManager === false
        ? defenderBaselineError({ security: { defender: { paidPlans: answers.deployment.paidPlans } } })
        : null;
  if (defenderError) throw new WriteError(defenderError);
  let preflight = null;
  if (options.preflight) {
    const preflightPath = insideGeneratedRoot(options.preflight, "--preflight");
    if (!existsSync(preflightPath)) throw new WriteError("The --preflight file does not exist.");
    preflight = rehydrate(JSON.parse(readFileSync(preflightPath, "utf8")));
  }
  if (options.kind === "regional") answers = withSavedFiles(answers);
  const filled = new Set();
  const document = fillTokens(answers, sessionTarget(preflight), filled);
  const { name, schema } = schemaFor(options.kind, document);
  try {
    validateDocument(schema, document);
  } catch (error) {
    throw new WriteError(`The answers do not match ${name}: ${error.message.replace(uuidPattern, "<id>")}`);
  }
  if (check) {
    try {
      check(document);
    } catch (error) {
      throw new WriteError(error.message.replace(uuidPattern, "<id>"));
    }
  }

  mkdirSync(dirname(absolute), { recursive: true, mode: 0o700 });
  assertNoLinks(absolute);
  if (!realpathSync(dirname(absolute)).startsWith(realpathSync(generatedRoot))) {
    throw new WriteError("--output must be inside .sslz/generated/.");
  }
  // B4-2: written with role tokens in place of the target's IDs.
  const content = `${JSON.stringify(redact(document, targetBinding(sessionTarget(preflight))), null, 2)}\n`;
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

// The answers as text: --answers, then --answers-file (inside the repository, no links), then stdin.
function readAnswers(options) {
  if (options.answers !== undefined) return options.answers;
  if (options["answers-file"]) {
    const absolute = resolve(root, options["answers-file"]);
    const fromRoot = relative(root, absolute);
    if (!fromRoot || fromRoot.startsWith("..") || fromRoot.startsWith(sep) || /^[A-Za-z]:/.test(fromRoot)) {
      throw new WriteError("--answers-file must be inside the repository.");
    }
    assertNoLinks(absolute);
    if (!existsSync(absolute) || !lstatSync(absolute).isFile()) throw new WriteError("The --answers-file does not exist.");
    return readFileSync(absolute, "utf8");
  }
  if (process.stdin.isTTY) {
    throw new WriteError("Give the answers with --answers '<one JSON object>' or --answers-file <path>.");
  }
  return readFileSync(0, "utf8");
}

function main() {
  try {
    guardAgentOutput();
    const options = parseArguments(process.argv.slice(2));
    if (options.help) {
      console.log(usage());
      return;
    }
    console.log(JSON.stringify(writeInput(options, readAnswers(options)), null, 2));
  } catch (error) {
    if (!(error instanceof WriteError)) throw error;
    console.error(`Input not written: ${error.message}`);
    process.exitCode = 2;
  }
}

export { KINDS, TOKENS, WriteError, writeInput };

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
