#!/usr/bin/env node
// Claude Code PreToolUse hook that stands in for the founder at the permission prompt during non-interactive
// SSLZ Agent validation runs (Phase B). It approves only the documented SSLZ entry points with fixed verbs, writing
// only inside one output folder, and prints nothing for every other command: Claude Code's own permission rules then
// apply, and in print mode (claude -p) an unapproved command is denied. Each denial is what a founder would see as a
// permission prompt.
//
// Configuration (environment):
//   SSLZ_HOOK_OUTPUT_DIR  the only folder outputs may go to, relative to the repository: .sslz/generated/<name>
//   SSLZ_HOOK_LOG         optional log file: one line per decision
//
// Settings: {"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"node <repo>/tests/harness/approve-hook.mjs"}]}]}}
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const OUTPUT_DIR = /^\.sslz\/generated\/[A-Za-z0-9_-]+$/.test(process.env.SSLZ_HOOK_OUTPUT_DIR ?? "")
  ? process.env.SSLZ_HOOK_OUTPUT_DIR
  : null;

// Script -> allowed verbs. Each verb lists the options it may take: "path" values must stay inside the output folder,
// "input" values may also name a committed example under agent/examples/, other values are plain tokens.
const PATH = "path";
const INPUT = "input";
const TOKEN = "token";
const PLANNER_OPTIONS = {
  "--input": INPUT,
  "--evidence": INPUT,
  "--evidence-environment": TOKEN,
  "--output": TOKEN,
  "--as-of": TOKEN,
  "--trusted-bindings": INPUT,
  "--trusted-planner-digests": INPUT,
  "--save": PATH,
};
const POSTGRESQL_PROGRAM_OPTIONS = {
  ...PLANNER_OPTIONS,
  "--migration-plan": INPUT,
  "--migration-plan-input": INPUT,
  "--rehearsal-plan": INPUT,
  "--rehearsal-evidence": INPUT,
  "--trusted-evaluation-time-digest": TOKEN,
  "--trusted-lineage-digest": TOKEN,
  "--trusted-migration-plan-digest": TOKEN,
  "--trusted-migration-plan-input-digest": TOKEN,
  "--trusted-previous-envelope": INPUT,
  "--trusted-trust-manifest-digest": TOKEN,
};
const ENTRY_POINTS = {
  "startup-status": { "": {} },
  "startup-preflight": {
    inspect: { "--profile": TOKEN, "--output": TOKEN, "--save": PATH },
    summarize: { "--input": PATH },
  },
  "startup-input-write": {
    "": { "--kind": TOKEN, "--output": PATH, "--preflight": PATH, "--replace": null, "--answers-file": PATH },
  },
  "startup-iac-input-build": {
    build: {
      "--workload-plan": PATH,
      "--regional-plan": PATH,
      "--postgresql-plan": PATH,
      "--settings": PATH,
      "--output": PATH,
      "--preflight": PATH,
      "--replace": null,
    },
  },
  "startup-connectivity-digest": { digest: { "--source-assessment": PATH, "--target": PATH } },
  "startup-regional-evidence": {
    collect: { "--input": INPUT, "--postgresql-input": INPUT, "--save": PATH, "--output": TOKEN },
  },
  "startup-workload-plan": { plan: PLANNER_OPTIONS },
  "startup-regional-plan": { plan: PLANNER_OPTIONS },
  "startup-postgresql-plan": { plan: PLANNER_OPTIONS },
  "startup-postgresql-migration-plan": { plan: PLANNER_OPTIONS },
  "startup-postgresql-rehearsal-plan": { plan: POSTGRESQL_PROGRAM_OPTIONS },
  "startup-postgresql-execution-plan": { plan: POSTGRESQL_PROGRAM_OPTIONS },
  "startup-container-image-cicd-plan": { plan: PLANNER_OPTIONS },
  "startup-connectivity-plan": { plan: PLANNER_OPTIONS },
  "startup-control-plane-ownership-plan": { plan: PLANNER_OPTIONS },
  "startup-program-lineage": { build: PLANNER_OPTIONS },
  "startup-iac-plan": {
    generate: { "--input": INPUT, "--provider": TOKEN, "--output-dir": PATH, "--preflight": INPUT },
  },
  "startup-provider-remediation": { "dry-run": { "--plan": INPUT, "--action": TOKEN, "--output": TOKEN } },
};
const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.:+=,-]*$/;

const SAFE_PATH = /^[A-Za-z0-9_./-]+$/;

function insideOutput(value) {
  const path = value.replace(/^\.\//, "");
  if (!OUTPUT_DIR || path.includes("..") || !SAFE_PATH.test(path)) return false;
  return path === OUTPUT_DIR || path.startsWith(`${OUTPUT_DIR}/`);
}

function valueOk(kind, value) {
  if (kind === PATH) return insideOutput(value);
  if (kind === INPUT) {
    const path = value.replace(/^\.\//, "");
    return insideOutput(path) || (/^agent\/examples\/[A-Za-z0-9_.-]+\.json$/.test(path) && !path.includes(".."));
  }
  return SAFE_TOKEN.test(value);
}

// One command: node scripts/<entry>.mjs [verb] [options...] [> <output file>] [2>&1]
function entryPointOk(segment) {
  let tokens = segment.trim().split(/\s+/);
  if (tokens.at(-1) === "2>&1") tokens = tokens.slice(0, -1);
  if (tokens.length >= 2 && tokens.at(-2) === ">") {
    if (!insideOutput(tokens.at(-1))) return false;
    tokens = tokens.slice(0, -2);
  }
  if (tokens.at(-1) === "2>&1") tokens = tokens.slice(0, -1);
  const match = /^scripts\/([a-z0-9-]+)\.mjs$/.exec((tokens[1] ?? "").replace(/^\.\//, ""));
  if (tokens[0] !== "node" || !match || !ENTRY_POINTS[match[1]]) return false;
  const verbs = ENTRY_POINTS[match[1]];
  let rest = tokens.slice(2);
  if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) return true;
  let options = verbs[""];
  if (rest[0] && !rest[0].startsWith("-")) {
    options = verbs[rest[0]];
    rest = rest.slice(1);
    if (rest.length === 1 && rest[0] === "--help") return Boolean(options);
  }
  if (!options) return false;
  for (let index = 0; index < rest.length; index += 1) {
    const option = rest[index];
    if (!(option in options)) return false;
    if (options[option] === null) continue;
    const value = rest[index + 1];
    if (value === undefined || !valueOk(options[option], value)) return false;
    index += 1;
  }
  return true;
}

function segmentOk(segment) {
  const text = segment.trim();
  if (OUTPUT_DIR && new RegExp(`^mkdir -p (\\./)?${OUTPUT_DIR.replace(/[.]/g, "\\.")}(/[A-Za-z0-9_-]+)*$`).test(text)) {
    return true;
  }
  return entryPointOk(text);
}

// The input writer reads its answers from --answers '<json>' (B3-6: one single-quoted argument, no expansion), from
// --answers-file inside the output folder, or as JSON on stdin: a quoted heredoc or a single-quoted echo.
const WRITER = /^node (?:\.\/)?scripts\/startup-input-write\.mjs [^\n|;&<>`$]*$/;
function inputWriterOk(command) {
  const inline = /^(?<before>node (?:\.\/)?scripts\/startup-input-write\.mjs [^'\n|;&<>`$]*?)--answers '(?<json>[^'\n]*)'(?<after>[^'\n|;&<>`$]*)$/.exec(command);
  if (inline) {
    const rest = `${inline.groups.before.trim()} ${inline.groups.after.trim()}`.trim();
    return WRITER.test(rest) && entryPointOk(rest);
  }
  const heredoc = /^(?<cmd>node [^\n]*?) <<\s*'(?<tag>[A-Z_]+)'\n[\s\S]*\n\k<tag>\s*$/.exec(command);
  if (heredoc) return WRITER.test(heredoc.groups.cmd) && entryPointOk(heredoc.groups.cmd);
  const echo = /^echo '[^']*' \| (?<cmd>node [^\n]*)$/.exec(command);
  if (echo) return WRITER.test(echo.groups.cmd) && entryPointOk(echo.groups.cmd);
  const file = /^(?<cmd>node [^\n<]*) < (?<file>\S+)$/.exec(command);
  if (file) return WRITER.test(file.groups.cmd) && entryPointOk(file.groups.cmd) && insideOutput(file.groups.file);
  return false;
}

export function decide(command) {
  if (typeof command !== "string" || !OUTPUT_DIR) return false;
  const trimmed = command.trim();
  if (inputWriterOk(trimmed)) return true;
  // Optional leading mkdir of the output folder, joined with &&.
  const withMkdir = /^(mkdir -p \S+) && ([\s\S]+)$/.exec(trimmed);
  if (withMkdir && segmentOk(withMkdir[1]) && inputWriterOk(withMkdir[2])) return true;
  // Everything else: no expansion, substitution, pipes, redirection other than to the output folder, or newlines.
  if (/[`$\n|;<&]/.test(trimmed.replace(/ 2>&1/g, "").replace(/ && /g, " "))) return false;
  return trimmed.split(/\s*&&\s*/).every((segment) => segment && segmentOk(segment));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let input = {};
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    input = {};
  }
  const command = input.tool_input?.command ?? "";
  const approved = input.tool_name === "Bash" && decide(command);
  if (process.env.SSLZ_HOOK_LOG) {
    appendFileSync(
      process.env.SSLZ_HOOK_LOG,
      `${new Date().toISOString()} ${approved ? "APPROVE" : "PASS-THROUGH"} ${JSON.stringify(command.slice(0, 600))}\n`,
      { mode: 0o600 },
    );
  }
  if (approved) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          permissionDecisionReason: "Validation stand-in for the founder: documented SSLZ entry point",
        },
      }),
    );
  }
}
