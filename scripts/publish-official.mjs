#!/usr/bin/env node
// Publishes the classic SSLZ from this repository (source of truth) into a clean clone of the official
// Microsoft repository, as described by .github/official-publish.json. See scripts/publish-official.sh.
//
// It never pushes. It commits on sync/<date> in the target only when every check and validation step passes.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MARK = {
  agentStart: "<!-- sslz:agent-only:start -->",
  agentEnd: "<!-- sslz:agent-only:end -->",
  agentLine: "<!-- sslz:agent-only:line -->",
  officialStart: /<!-- sslz:official:start ([A-Za-z0-9_-]+) -->/,
  officialEnd: /<!-- sslz:official:end ([A-Za-z0-9_-]+) -->/,
  officialLine: /<!-- sslz:official:line ([A-Za-z0-9_-]+) -->/,
};

function usage(code) {
  console.log(`Usage: scripts/publish-official.sh <official-clone-dir> [--source <dir>] [--date YYYY-MM-DD] [--skip-validate]
       scripts/publish-official.sh --dry-run [--source <dir>]

--dry-run lists the tracked files that would be copied and the agent-aware files that stay in this repository. It
needs no target, reads nothing but this repository's tracked file list and writes nothing.

Copies the classic SSLZ into the official repository clone as described by .github/official-publish.json,
strips agent-only blocks, keeps official blocks, rewrites personal URLs, updates
.github/migration-provenance.json, runs the validation steps and commits on sync/<date>. Never pushes.`);
  process.exit(code);
}

function fail(message) {
  console.error(`\nERROR: ${message}`);
  process.exit(1);
}

function git(cwd, args, options = {}) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options }).replace(/\n$/, "");
}

// --- arguments -----------------------------------------------------------------------------------------
const args = process.argv.slice(2);
let target = "";
let source = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let date = new Date().toISOString().slice(0, 10);
let skipValidate = false;
let dryRun = false;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "-h" || a === "--help") usage(0);
  else if (a === "--source") source = resolve(args[++i] ?? fail("--source needs a directory"));
  else if (a === "--date") date = args[++i] ?? fail("--date needs YYYY-MM-DD");
  else if (a === "--skip-validate") skipValidate = true;
  else if (a === "--dry-run") dryRun = true;
  else if (a.startsWith("-")) fail(`Unknown option: ${a}`);
  else if (!target) target = resolve(a);
  else fail(`Unexpected argument: ${a}`);
}
if (!target && !dryRun) usage(1);
if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail(`--date must be YYYY-MM-DD, got '${date}'`);

const manifestPath = join(source, ".github", "official-publish.json");
if (!existsSync(manifestPath)) fail(`Manifest not found: ${manifestPath}`);
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

// --- glob matching ---------------------------------------------------------------------------------------
function globToRegExp(pattern) {
  if (pattern.endsWith("/")) pattern += "**";
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*" && pattern[i + 1] === "*") { re += ".*"; i++; }
    else if (c === "*") re += "[^/]*";
    else re += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}
const compile = (list) => (list ?? []).map(globToRegExp);
const included = compile(manifest.include);
const excluded = compile(manifest.exclude);
const preserved = compile(manifest.preserve);
const matches = (res, path) => res.some((re) => re.test(path));
const inScope = (path) => matches(included, path) && !matches(excluded, path) && !matches(preserved, path);

// --- dry run: show the selection, touch nothing ---------------------------------------------------------------
if (dryRun) {
  const tracked = git(source, ["ls-files", "-z"]).split("\0").filter(Boolean).sort();
  const deferred = compile(manifest.deferred?.agentAwarePaths);
  const copy = tracked.filter(inScope);
  const kept = tracked.filter((path) => !inScope(path) && matches(deferred, path));
  console.log(`Dry run: no target read or written.\n\nWould copy ${copy.length} files:`);
  for (const path of copy) console.log(`  ${path}`);
  console.log(`\nAgent-aware files kept in this repository (deferred, not published): ${kept.length}`);
  for (const path of kept) console.log(`  ${path}`);
  process.exit(0);
}

// --- preconditions -----------------------------------------------------------------------------------------
const normalizeRemote = (url) => url.trim().replace(/^git@github\.com:/i, "https://github.com/").replace(/\.git$/i, "").replace(/\/$/, "").toLowerCase();
let targetRemote = "";
try {
  if (git(target, ["rev-parse", "--show-toplevel"]) !== target) fail(`${target} is not the top of a git clone.`);
  targetRemote = git(target, ["remote", "get-url", "origin"]);
} catch {
  fail(`${target} is not a git clone with an 'origin' remote.`);
}
if (normalizeRemote(targetRemote) !== normalizeRemote(manifest.officialRepository)) {
  fail(`${target} is a clone of ${targetRemote}, not ${manifest.officialRepository}.`);
}
if (git(target, ["status", "--porcelain", "--untracked-files=all"])) fail(`${target} has uncommitted changes. Commit or remove them first.`);
if (git(source, ["status", "--porcelain", "--untracked-files=all"])) fail(`This repository (${source}) has uncommitted changes. Commit them first.`);
if (resolve(source) === resolve(target)) fail("Source and target are the same directory.");

const sourceCommit = git(source, ["rev-parse", "HEAD"]);
const sourceBranch = git(source, ["rev-parse", "--abbrev-ref", "HEAD"]);
// Provenance must name a commit on the source's main branch (a feature-branch commit disappears on squash merge).
if (sourceBranch !== "main") fail(`This repository is on '${sourceBranch}'. Publish from main, after the change is merged.`);
const branch = `sync/${date}`;
const currentTargetBranch = git(target, ["rev-parse", "--abbrev-ref", "HEAD"]);
const branchExists = spawnSync("git", ["-C", target, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).status === 0;
if (currentTargetBranch === branch) {
  console.log(`Using the checked-out branch ${branch} in the target.`);
} else if (branchExists) {
  fail(`Branch ${branch} already exists in the target but is not checked out. Check it out or delete it first.`);
} else {
  git(target, ["switch", "-c", branch]);
  console.log(`Created branch ${branch} in the target from ${currentTargetBranch}.`);
}

// --- text transforms -----------------------------------------------------------------------------------------
const isText = (buf) => !buf.subarray(0, 8000).includes(0);

function stripAgentOnly(text, path) {
  const out = [];
  let inside = false;
  for (const line of text.split("\n")) {
    if (line.includes(MARK.agentStart)) {
      if (inside) fail(`${path}: nested agent-only start marker.`);
      inside = true;
      continue;
    }
    if (line.includes(MARK.agentEnd)) {
      if (!inside) fail(`${path}: agent-only end marker without a start.`);
      inside = false;
      continue;
    }
    if (inside || line.includes(MARK.agentLine)) continue;
    out.push(line);
  }
  if (inside) fail(`${path}: agent-only block is not closed.`);
  return out.join("\n");
}

// Returns { blocks: Map(name -> lines including markers), lines: Map(name -> line) } for official markers.
function officialParts(text, path) {
  const blocks = new Map();
  const lines = new Map();
  let open = null;
  for (const line of text.split("\n")) {
    const s = line.match(MARK.officialStart);
    const e = line.match(MARK.officialEnd);
    const l = line.match(MARK.officialLine);
    if (s) {
      if (open) fail(`${path}: official block '${s[1]}' starts inside '${open.name}'.`);
      if (blocks.has(s[1]) || lines.has(s[1])) fail(`${path}: official name '${s[1]}' is used twice.`);
      open = { name: s[1], lines: [line] };
    } else if (e) {
      if (!open || open.name !== e[1]) fail(`${path}: official end '${e[1]}' does not match an open block.`);
      open.lines.push(line);
      blocks.set(open.name, open.lines);
      open = null;
    } else if (open) {
      open.lines.push(line);
    } else if (l) {
      if (blocks.has(l[1]) || lines.has(l[1])) fail(`${path}: official name '${l[1]}' is used twice.`);
      lines.set(l[1], line);
    }
  }
  if (open) fail(`${path}: official block '${open.name}' is not closed.`);
  return { blocks, lines };
}

// Replaces every official block and line in the source text with the target's version.
function keepOfficial(text, targetText, path) {
  const src = officialParts(text, `${path} (source)`);
  const dst = officialParts(targetText ?? "", `${path} (official)`);
  const srcNames = [...src.blocks.keys(), ...src.lines.keys()].sort();
  const dstNames = [...dst.blocks.keys(), ...dst.lines.keys()].sort();
  const missing = srcNames.filter((n) => !dstNames.includes(n));
  const extra = dstNames.filter((n) => !srcNames.includes(n));
  if (missing.length) fail(`${path}: the official copy has no official block for: ${missing.join(", ")}. Add the markers there first.`);
  if (extra.length) fail(`${path}: the official copy has official blocks the source does not mark: ${extra.join(", ")}. They would be lost.`);
  if (!srcNames.length) return text;
  for (const n of srcNames) {
    if (src.blocks.has(n) !== dst.blocks.has(n)) fail(`${path}: '${n}' is a block on one side and a single line on the other.`);
  }
  const out = [];
  let skipping = null;
  for (const line of text.split("\n")) {
    const s = line.match(MARK.officialStart);
    if (skipping) {
      if (line.match(MARK.officialEnd)?.[1] === skipping) skipping = null;
      continue;
    }
    if (s) {
      out.push(...dst.blocks.get(s[1]));
      skipping = s[1];
      continue;
    }
    const l = line.match(MARK.officialLine);
    out.push(l ? dst.lines.get(l[1]) : line);
  }
  return out.join("\n");
}

function rewrite(text) {
  for (const { from, to } of manifest.rewrites ?? []) text = text.split(from).join(to);
  return text;
}

// --- copy ----------------------------------------------------------------------------------------------------
const sourceFiles = git(source, ["ls-files", "-z"]).split("\0").filter(Boolean);
const selected = sourceFiles.filter(inScope).sort();
if (!selected.length) fail("The manifest selects no files.");
const targetTracked = git(target, ["ls-files", "-z"]).split("\0").filter(Boolean);

const written = [];
for (const path of selected) {
  const from = join(source, path);
  const to = join(target, path);
  let buf = readFileSync(from);
  if (isText(buf)) {
    let text = buf.toString("utf8");
    text = stripAgentOnly(text, path);
    const targetText = existsSync(to) ? readFileSync(to, "utf8") : null;
    text = keepOfficial(text, targetText, path);
    text = rewrite(text);
    buf = Buffer.from(text, "utf8");
  }
  mkdirSync(dirname(to), { recursive: true });
  const before = existsSync(to) ? readFileSync(to) : null;
  if (!before || !before.equals(buf)) writeFileSync(to, buf);
  chmodSync(to, statSync(from).mode & 0o777);
  written.push(path);
}

// Files the official repo tracks inside the published scope that the source no longer has.
const removed = targetTracked.filter((p) => inScope(p) && !selected.includes(p));
for (const p of removed) git(target, ["rm", "-q", "--", p]);

// --- provenance ------------------------------------------------------------------------------------------------
const provenancePath = join(target, ".github", "migration-provenance.json");
const provenance = existsSync(provenancePath) ? JSON.parse(readFileSync(provenancePath, "utf8")) : { schemaVersion: 1 };
provenance.sync = {
  sourceRepository: manifest.sourceRepository,
  sourceBranch,
  sourceCommit,
  syncedAt: date,
  manifest: ".github/official-publish.json",
  publisher: "scripts/publish-official.sh",
};
provenance.deferred = {
  agentAwareRepository: manifest.sourceRepository,
  agentAwareBranch: sourceBranch,
  agentAwareCommit: sourceCommit,
  agentAwarePaths: manifest.deferred?.agentAwarePaths ?? [],
  reason: provenance.deferred?.reason ?? "Agent-aware content requires a separate review after the classic migration is approved.",
};
mkdirSync(dirname(provenancePath), { recursive: true });
writeFileSync(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`);

git(target, ["add", "--", ...written, ".github/migration-provenance.json"]);

// --- checks ------------------------------------------------------------------------------------------------------
const problems = [];
const targetFiles = git(target, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).split("\0").filter(Boolean);
for (const p of targetFiles) {
  if (matches(excluded, p)) problems.push(`excluded path present: ${p}`);
}
for (const p of targetFiles) {
  // Preserved official files (NOTICE, provenance, governance) are never written here and may cite the source.
  if (matches(preserved, p)) continue;
  const full = join(target, p);
  if (!existsSync(full) || !statSync(full).isFile()) continue;
  const buf = readFileSync(full);
  if (!isText(buf)) continue;
  const lines = buf.toString("utf8").split("\n");
  for (const rule of manifest.forbidden ?? []) {
    if ((rule.allowIn ?? []).includes(p)) continue;
    const re = new RegExp(rule.pattern, rule.flags ?? "");
    lines.forEach((line, i) => {
      if (re.test(line)) problems.push(`${rule.reason} in ${p}:${i + 1}: ${line.trim().slice(0, 140)}`);
    });
  }
}

// --- workflows: never copied, shown for review --------------------------------------------------------------------
console.log("\n=== Classic workflows (not copied; review and port by hand) ===");
for (const name of manifest.classicWorkflows ?? []) {
  const src = join(source, ".github", "workflows", name);
  const candidates = [join(target, ".github", "workflows", name), join(target, ".github", "workflows-disabled", name)];
  const dst = candidates.find(existsSync);
  if (!existsSync(src)) { console.log(`\n--- ${name}: not in this repository`); continue; }
  if (!dst) { console.log(`\n--- ${name}: not in the official .github/workflows or workflows-disabled (new workflow, ${readFileSync(src, "utf8").split("\n").length} lines)`); continue; }
  const rel = dst.slice(target.length + 1);
  const d = spawnSync("git", ["diff", "--no-index", "--stat", "--", dst, src], { encoding: "utf8" });
  const full = spawnSync("git", ["diff", "--no-index", "-U2", "--", dst, src], { encoding: "utf8" });
  console.log(`\n--- ${name}: official ${rel} vs this repository`);
  console.log(full.stdout.trim() ? full.stdout.replace(/^(---|\+\+\+) .*$/gm, (m) => m.replace(target, "<official>").replace(source, "<source>")) : "identical");
  if (d.status > 1) problems.push(`could not diff workflow ${name}`);
}

if (problems.length) {
  console.error(`\n=== ${problems.length} check failure(s) ===`);
  for (const p of problems) console.error(`  - ${p}`);
  fail("Checks failed. Nothing was committed; the target branch has the staged changes for inspection.");
}
console.log("\nChecks passed: no excluded paths, agent markers, personal URLs or SSLZ Agent text.");

// --- validation ------------------------------------------------------------------------------------------------------
const results = [];
if (skipValidate) {
  console.log("\nValidation skipped (--skip-validate).");
} else {
  console.log("\n=== Validation (official repository steps) ===");
  const untracked = () => git(target, ["ls-files", "-z", "--others", "--exclude-standard"]).split("\0").filter(Boolean);
  const before = new Set(untracked());
  process.on("exit", () => {
    // Validation leaves files behind (for example .terraform.lock.hcl from terraform init); remove what it created.
    for (const p of untracked()) if (!before.has(p)) rmSync(join(target, p), { force: true });
  });
  for (const step of manifest.validate ?? []) {
    const started = Date.now();
    const r = spawnSync("bash", ["-c", step.run], { cwd: target, encoding: "utf8" });
    const secs = Math.round((Date.now() - started) / 1000);
    results.push({ name: step.name, ok: r.status === 0, secs });
    console.log(`  ${r.status === 0 ? "PASS" : "FAIL"}  ${step.name} (${secs}s)`);
    if (r.status !== 0) console.log(`${(r.stdout + r.stderr).trim().split("\n").slice(-25).map((l) => `        ${l}`).join("\n")}`);
  }
  const failed = results.filter((r) => !r.ok);
  if (failed.length) fail(`${failed.length} validation step(s) failed. Nothing was committed; the changes are staged in ${target}.`);
}

// --- commit ------------------------------------------------------------------------------------------------------
const stat = git(target, ["diff", "--cached", "--stat"]);
if (!stat) {
  console.log("\nNo changes to commit: the official copy already matches.");
  process.exit(0);
}
const message = [
  `Sync classic SSLZ from source ${sourceCommit.slice(0, 7)}`,
  "",
  `Source: ${manifest.sourceRepository} ${sourceBranch} @ ${sourceCommit}`,
  "Published with scripts/publish-official.sh and .github/official-publish.json in the source repository.",
  `Files written: ${written.length}; removed: ${removed.length}.${skipValidate ? " Validation was skipped." : " Validation passed."}`,
].join("\n");
git(target, ["commit", "-q", "-F", "-"], { input: message, stdio: ["pipe", "pipe", "pipe"] });
console.log(`\n=== Committed on ${branch} in ${target} (not pushed) ===`);
console.log(git(target, ["log", "-1", "--format=%h %an <%ae> %s"]));
console.log(git(target, ["show", "--stat", "--format=", "HEAD"]));
