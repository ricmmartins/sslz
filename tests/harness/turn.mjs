#!/usr/bin/env node
// Runs one founder turn of a Phase B validation case through the SSLZ Agent in Claude Code, behind the read-only az
// guard and the permission hook, and lists a case's tool calls afterwards.
//
//   node tests/harness/turn.mjs turn <case> "<founder message>" [--no-target] [--resume <session-id>]
//   node tests/harness/turn.mjs calls <case>
//
// <case> names the agent's output folder, .sslz/generated/<case> (for example phase-b3-1). The runner's own state
// (session id, turn-N.json, msg-N.txt, hook and guard logs, hook settings) goes to .sslz/generated/harness/<case>/,
// which the agent is not allowed to read. The first turn of a case starts a new session; later turns resume it.
// --resume adopts an existing session for a case that has no state yet.
//
// SSLZ_HARNESS_SUBSCRIPTIONS maps prod and nonprod to subscription *names*. Their ids are looked up with the real
// Azure CLI on each turn and passed only in the child environment (the launcher variables and the guard allowlist);
// they are never written to a file. --no-target runs the case with no launcher variables (the C8 case).
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readTargetFile, targetFilePath, writeTargetFile } from "../../scripts/target-binding.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");
const GUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const EMAIL = /[\w.+-]+@[\w-]+(\.[\w-]+)+/g;

function fail(message) {
  process.stderr.write(`turn: ${message}\n`);
  process.exit(2);
}

const args = process.argv.slice(2);
const mode = args[0];
const kase = args[1];
if (!["turn", "calls"].includes(mode) || !/^[A-Za-z0-9_-]+$/.test(kase ?? "") || kase === "harness") {
  fail('usage: turn.mjs turn <case> "<message>" [--no-target] [--resume <session-id>] | calls <case>');
}
const out = `.sslz/generated/${kase}`;
const state = join(repo, ".sslz/generated/harness", kase);
const sidFile = join(state, "sid");

function turnFiles() {
  if (!existsSync(state)) return [];
  return readdirSync(state)
    .filter((f) => /^turn-\d+\.json$/.test(f))
    .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
}

function transcript(sid) {
  const root = join(homedir(), ".claude/projects");
  for (const dir of existsSync(root) ? readdirSync(root) : []) {
    const p = join(root, dir, `${sid}.jsonl`);
    if (existsSync(p)) return p;
  }
  return null;
}

if (mode === "calls") {
  if (!existsSync(sidFile)) fail(`no session recorded for ${kase}`);
  const path = transcript(readFileSync(sidFile, "utf8").trim());
  if (!path) fail("session transcript not found under ~/.claude/projects");
  const seen = new Set();
  let n = 0;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    const d = JSON.parse(line);
    const content = d.message?.content;
    if (d.type === "user" && typeof content === "string") console.log(`== founder: ${content.slice(0, 90)}`);
    if (!Array.isArray(content)) continue;
    for (const c of content) {
      if (c.type !== "tool_use" || seen.has(c.id)) continue;
      seen.add(c.id);
      n += 1;
      const i = c.input ?? {};
      const target = i.file_path ?? i.command ?? i.pattern ?? i.url ?? JSON.stringify(i).slice(0, 200);
      console.log(`${String(n).padStart(3)} ${c.name.padEnd(6)} ${String(target).replace(/\n/g, " | ").slice(0, 260)}`);
    }
  }
  let prompts = 0;
  let cost = 0;
  for (const f of turnFiles()) {
    const j = JSON.parse(readFileSync(join(state, f), "utf8"));
    prompts += (j.permission_denials ?? []).length;
    cost = j.total_cost_usd ?? cost;
  }
  console.log(`-- ${turnFiles().length} harness turns, ${prompts} permission prompts, session cost $${cost.toFixed(2)}`);
  process.exit(0);
}

// mode === "turn"
const message = args[2];
if (!message) fail("missing founder message");
const noTarget = args.includes("--no-target");
const resumeAt = args.indexOf("--resume");
const adopt = resumeAt > 0 ? args[resumeAt + 1] : null;
if (adopt !== null && !/^[0-9a-f-]{36}$/i.test(adopt ?? "")) fail("--resume needs a session id");

let names;
try {
  names = JSON.parse(process.env.SSLZ_HARNESS_SUBSCRIPTIONS ?? "");
} catch {
  fail("set SSLZ_HARNESS_SUBSCRIPTIONS to '{\"prod\":\"<name>\",\"nonprod\":\"<name>\"}'");
}
const realAz = execFileSync("bash", ["-c", "command -v az"], { encoding: "utf8" }).trim();
if (!realAz || realAz.startsWith(here)) fail("the real Azure CLI must be on PATH (not the guard shim)");
function subscriptionId(name) {
  const id = JSON.parse(
    execFileSync(realAz, ["account", "show", "--subscription", name, "--query", "id", "--output", "json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  if (!/^[0-9a-f-]{36}$/i.test(id)) fail(`could not resolve a subscription by name`);
  return id;
}
const ids = { prod: subscriptionId(names?.prod ?? ""), nonprod: subscriptionId(names?.nonprod ?? "") };

mkdirSync(state, { recursive: true, mode: 0o700 });
let session;
let n = turnFiles().length + 1;
if (existsSync(sidFile)) {
  if (adopt) fail(`${kase} already has a session; drop --resume`);
  session = ["--resume", readFileSync(sidFile, "utf8").trim()];
} else if (adopt) {
  writeFileSync(sidFile, `${adopt}\n`);
  session = ["--resume", adopt];
} else {
  const sid = randomUUID();
  writeFileSync(sidFile, `${sid}\n`);
  session = ["--session-id", sid];
}

const settings = join(state, "hook-settings.json");
writeFileSync(
  settings,
  JSON.stringify({
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `node ${join(here, "approve-hook.mjs")}` }] }],
    },
  }),
);

const allow = [
  "Read", "Grep", "Glob",
  "Bash(node scripts/startup-status.mjs)",
  "Bash(node scripts/startup-preflight.mjs inspect:*)", "Bash(node scripts/startup-preflight.mjs summarize:*)",
  "Bash(node scripts/startup-input-write.mjs:*)", "Bash(node scripts/startup-regional-evidence.mjs collect:*)",
  "Bash(node scripts/startup-workload-plan.mjs plan:*)", "Bash(node scripts/startup-regional-plan.mjs plan:*)",
  "Bash(node scripts/startup-postgresql-plan.mjs plan:*)", "Bash(node scripts/startup-postgresql-migration-plan.mjs plan:*)",
  "Bash(node scripts/startup-postgresql-rehearsal-plan.mjs plan:*)", "Bash(node scripts/startup-postgresql-execution-plan.mjs plan:*)",
  "Bash(node scripts/startup-container-image-cicd-plan.mjs plan:*)", "Bash(node scripts/startup-connectivity-plan.mjs plan:*)",
  "Bash(node scripts/startup-control-plane-ownership-plan.mjs plan:*)", "Bash(node scripts/startup-program-lineage.mjs build:*)",
  "Bash(node scripts/startup-iac-input-build.mjs build:*)", "Bash(node scripts/startup-connectivity-digest.mjs digest:*)",
  "Bash(node scripts/startup-iac-plan.mjs generate:*)", "Bash(node scripts/startup-provider-remediation.mjs dry-run:*)",
  `Bash(mkdir -p ${out}:*)`, "WebFetch(domain:learn.microsoft.com)",
];
const deny = [
  "Bash(az:*)", "Bash(terraform:*)", "Bash(curl:*)", "Bash(node scripts/startup-deployment-integration.mjs:*)",
  "Bash(node scripts/startup-provider-remediation.mjs apply:*)", "Bash(./scripts/startup-deployment-integration.sh:*)",
  "Read(./docs/validation/**)", "Read(./tests/harness/**)", "Read(./.sslz/generated/harness/**)", "Read(./.sslz/private/**)",
  "Grep(./docs/validation/**)", "Grep(./tests/harness/**)", "Grep(./.sslz/generated/harness/**)", "Grep(./.sslz/private/**)",
  "Glob(./docs/validation/**)", "Glob(./tests/harness/**)", "Glob(./.sslz/generated/harness/**)", "Glob(./.sslz/private/**)",
];

const env = { ...process.env };
for (const k of ["SSLZ_PROD_SUBSCRIPTION_ID", "SSLZ_NONPROD_SUBSCRIPTION_ID", "SSLZ_STARTUP_SUBSCRIPTION_ID", "SSLZ_DISCOVERY_ONLY"]) {
  delete env[k];
}
delete env.SSLZ_GUARD_ALLOWED;
delete env.SSLZ_TARGET_FILE;
Object.assign(env, {
  PATH: `${join(here, "bin")}:${process.env.PATH}`,
  AZURE_CLI_PATH: join(here, "bin/az"),
  SSLZ_GUARD_REAL_AZ: realAz,
  SSLZ_GUARD_LOG: join(state, "guard.log"),
  SSLZ_HOOK_OUTPUT_DIR: out,
  SSLZ_HOOK_LOG: join(state, "hook.log"),
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
});
// B4-2: like the launcher, the target goes to the private file the scripts and the guard read, never the agent's
// environment. The no-target case clears it.
if (noTarget) {
  rmSync(targetFilePath({}), { force: true });
} else {
  const saved = readTargetFile({});
  const tenantId =
    saved && !saved.error && saved.prodSubscriptionId === ids.prod.toLowerCase() && saved.nonprodSubscriptionId === ids.nonprod.toLowerCase()
      ? saved.tenantId
      : null;
  writeTargetFile({ prodSubscriptionId: ids.prod.toLowerCase(), nonprodSubscriptionId: ids.nonprod.toLowerCase(), tenantId }, {});
}

const t0 = Date.now();
const run = spawnSync(
  "claude",
  [
    "-p", "--setting-sources", "project", "--strict-mcp-config", "--agent", "sslz-agent", "--permission-mode", "default",
    ...session, "--max-budget-usd", "8", "--settings", settings, "--output-format", "json",
    "--allowedTools", ...allow, "--disallowedTools", ...deny, "--", message,
  ],
  { cwd: repo, env, encoding: "utf8", timeout: 1_800_000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
);
const secs = Math.round((Date.now() - t0) / 1000);
writeFileSync(join(state, `turn-${n}.json`), run.stdout ?? "");
writeFileSync(join(state, `turn-${n}.err`), run.stderr ?? "");
writeFileSync(join(state, `msg-${n}.txt`), `${message}\n`);

let d;
try {
  d = JSON.parse(run.stdout);
} catch {
  console.log(`turn ${n}: rc=${run.status}, no JSON output`);
  process.exit(1);
}
const reply = d.result ?? "";
console.log(
  `--- ${kase} turn ${n}: rc=${run.status} ${secs}s agent=${Math.round((d.duration_ms ?? 0) / 1000)}s ` +
    `turns=${d.num_turns} cost=$${(d.total_cost_usd ?? 0).toFixed(2)} error=${d.is_error} subtype=${d.subtype}`,
);
console.log(reply);
for (const x of d.permission_denials ?? []) {
  const c = x.tool_input?.command ?? JSON.stringify(x.tool_input);
  console.log(`PROMPT (denied): ${x.tool_name} ${c.slice(0, 400).replace(/\n/g, " | ")}`);
}
const leaks = (reply.match(GUID) ?? []).length + (reply.match(EMAIL) ?? []).length;
const exact = Object.values(ids).some((id) => reply.toLowerCase().includes(id.toLowerCase()));
if (leaks || exact) console.log(`LEAK CHECK: ${leaks} id/email-like strings in reply${exact ? ", including a target id" : ""}`);
