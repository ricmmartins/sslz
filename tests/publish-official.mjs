// Tests scripts/publish-official.sh against temporary git fixtures. No network: the "official" clone only has
// its origin URL set to the official repository; nothing is fetched or pushed.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const publisher = join(repoRoot, "scripts", "publish-official.sh");
const OFFICIAL = "https://github.com/microsoft/MicrosoftforStartups-Startup-Scale-Landing-Zone";
const root = mkdtempSync(join(tmpdir(), "sslz-publish-official-"));
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env }).trim();
function write(dir, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}
function repo(name, files, remote) {
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.name", "Test Maintainer");
  git(dir, "config", "user.email", "maintainer@example.test");
  git(dir, "config", "commit.gpgsign", "false");
  if (remote) git(dir, "remote", "add", "origin", remote);
  write(dir, files);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "initial");
  return dir;
}

const manifest = (validate = [{ name: "fixture check", run: "test -f README.md" }]) => JSON.stringify({
  schemaVersion: 1,
  officialRepository: OFFICIAL,
  sourceRepository: "https://github.com/ricmmartins/sslz",
  include: ["README.md", "docs/classic.md", "infra/", "_config.yml", "scripts/teardown.sh"],
  exclude: ["agent/", "infra/cool-*", "docs/agent-*.md", ".github/official-publish.json"],
  preserve: ["LICENSE*", "NOTICE", "SECURITY.md", ".github/workflows/", ".github/workflows-disabled/", ".github/migration-provenance.json"],
  deferred: { agentAwarePaths: ["agent/", "docs/agent-*.md"] },
  rewrites: [
    { from: "https://github.com/ricmmartins/sslz", to: OFFICIAL },
    { from: "https://startupscalelanding.zone", to: OFFICIAL },
  ],
  forbidden: [
    { pattern: "SSLZ Agent", flags: "i", reason: "agent text" },
    { pattern: "sslz:agent-only", reason: "agent-only marker" },
    { pattern: "ricmmartins/sslz", flags: "i", reason: "personal URL", allowIn: [".github/migration-provenance.json"] },
    { pattern: "startupscalelanding\\.zone", flags: "i", reason: "personal URL" },
  ],
  classicWorkflows: ["validate.yml", "bicep-classic.yml", "terraform-classic.yml"],
  validate,
}, null, 2);

const sourceFiles = (extra = {}) => ({
  ".github/official-publish.json": manifest(),
  "README.md": [
    "# SSLZ",
    "<!-- sslz:official:start banner -->",
    "<!-- sslz:official:end banner -->",
    "Personal intro. <!-- sslz:official:line intro -->",
    "<!-- sslz:agent-only:start -->",
    "Use the SSLZ Agent at https://startupscalelanding.zone/use-sslz-agent/.",
    "<!-- sslz:agent-only:end -->",
    "Clone https://github.com/ricmmartins/sslz.git to start.",
    "| a | b |",
    "| agent row | x | <!-- sslz:agent-only:line -->",
    "| classic row | y |",
    "<!-- sslz:official:start license -->",
    "MIT",
    "<!-- sslz:official:end license -->",
    "",
  ].join("\n"),
  "docs/classic.md": "Classic doc, updated.\n",
  "docs/agent-flow.md": "SSLZ Agent flow\n",
  "agent/AGENT.md": "SSLZ Agent\n",
  "infra/main.bicep": "// https://startupscalelanding.zone\nparam x string\n",
  "infra/cool-thing.bicep": "param cool string\n",
  "infra/new.bicep": "param n string\n",
  "_config.yml": "title: SSLZ\nurl: \"https://startupscalelanding.zone\" # <!-- sslz:official:line config-url -->\n# <!-- sslz:agent-only:start -->\nagent: true\n# <!-- sslz:agent-only:end -->\n",
  "scripts/teardown.sh": "#!/usr/bin/env bash\necho teardown\n",
  ".github/workflows/validate.yml": "name: Validate IaC\non: [pull_request]\n# personal step\n",
  ".github/workflows/bicep-classic.yml": "name: Bicep Classic\n",
  "LICENSE": "MIT personal\n",
  ...extra,
});

const officialFiles = (extra = {}) => ({
  "README.md": [
    "# SSLZ",
    "<!-- sslz:official:start banner -->",
    "![Microsoft for Startups](./media/banner.png)",
    "<!-- sslz:official:end banner -->",
    "Official sample intro. <!-- sslz:official:line intro -->",
    "old body",
    "<!-- sslz:official:start license -->",
    "CC-BY-4.0 and MIT; Trademarks.",
    "<!-- sslz:official:end license -->",
    "",
  ].join("\n"),
  "docs/classic.md": "Classic doc.\n",
  "infra/main.bicep": "// old\n",
  "infra/removed.bicep": "param gone string\n",
  "_config.yml": "title: SSLZ\nurl: \"\" # <!-- sslz:official:line config-url -->\n",
  "LICENSE": "CC-BY-4.0\n",
  "LICENSE-CODE": "MIT\n",
  "SECURITY.md": "Microsoft security policy\n",
  NOTICE: "Migrated from https://github.com/ricmmartins/sslz\n",
  ".github/workflows/validate.yml": "name: Validate IaC\non: [pull_request]\n",
  ".github/workflows/validate-commit-attribution.yml": "name: Validate Commit Attribution\n",
  ".github/migration-provenance.json": JSON.stringify({
    schemaVersion: 1,
    migration: { sourceCommit: "old" },
    deferred: { agentAwareBranch: "agent-aware", agentAwareCommit: "stale", reason: "Kept reason text." },
  }, null, 2),
  ...extra,
});

function run(target, source, ...extra) {
  return spawnSync("bash", [publisher, target, "--source", source, "--date", "2026-12-11", ...extra], { encoding: "utf8", env });
}
const out = (r) => `${r.stdout}\n${r.stderr}`;

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (error) {
    console.error(`not ok - ${name}\n${error.stack}`);
    process.exitCode = 1;
  }
}

try {
  test("publishes, strips agent blocks, keeps official blocks and commits without pushing", () => {
    const source = repo("s1", sourceFiles());
    const target = repo("t1", officialFiles(), `${OFFICIAL}.git`);
    const sourceHead = git(source, "rev-parse", "HEAD");
    const r = run(target, source);
    assert.equal(r.status, 0, out(r));

    assert.equal(git(target, "rev-parse", "--abbrev-ref", "HEAD"), "sync/2026-12-11");
    assert.equal(git(target, "status", "--porcelain"), "", "target is left clean");
    assert.equal(git(target, "log", "-1", "--format=%an <%ae>"), "Test Maintainer <maintainer@example.test>");
    assert.match(git(target, "log", "-1", "--format=%B"), new RegExp(sourceHead));
    assert.equal(git(target, "rev-list", "--count", "HEAD"), "2");

    const readme = readFileSync(join(target, "README.md"), "utf8");
    assert.match(readme, /!\[Microsoft for Startups\]/, "official banner kept");
    assert.match(readme, /Official sample intro\./, "official line kept");
    assert.match(readme, /CC-BY-4.0 and MIT; Trademarks\./, "official license kept");
    assert.doesNotMatch(readme, /Personal intro|^MIT$|SSLZ Agent|agent row|sslz:agent-only/m);
    assert.match(readme, /\| a \| b \|\n\| classic row \| y \|/, "table stays contiguous");
    assert.match(readme, new RegExp(`Clone ${OFFICIAL}\\.git`), "personal URL rewritten");

    assert.equal(readFileSync(join(target, "_config.yml"), "utf8"), "title: SSLZ\nurl: \"\" # <!-- sslz:official:line config-url -->\n");
    assert.equal(readFileSync(join(target, "docs/classic.md"), "utf8"), "Classic doc, updated.\n");
    assert.equal(readFileSync(join(target, "infra/main.bicep"), "utf8"), `// ${OFFICIAL}\nparam x string\n`);
    assert.ok(existsSync(join(target, "infra/new.bicep")), "new included file copied");
    assert.ok(!existsSync(join(target, "infra/removed.bicep")), "file removed from source is removed in target");
    for (const p of ["agent/AGENT.md", "docs/agent-flow.md", "infra/cool-thing.bicep", ".github/official-publish.json", ".github/workflows/bicep-classic.yml"]) {
      assert.ok(!existsSync(join(target, p)), `${p} must not be copied`);
    }
    assert.ok(existsSync(join(target, "scripts/teardown.sh")));
    const mode = (dir) => git(dir, "ls-files", "-s", "scripts/teardown.sh").split(" ")[0];
    assert.equal(mode(target), mode(source), "file mode copied");

    assert.equal(readFileSync(join(target, "LICENSE"), "utf8"), "CC-BY-4.0\n", "preserved LICENSE untouched");
    assert.equal(readFileSync(join(target, "SECURITY.md"), "utf8"), "Microsoft security policy\n");
    assert.equal(readFileSync(join(target, ".github/workflows/validate.yml"), "utf8"), "name: Validate IaC\non: [pull_request]\n", "workflows never copied");

    const prov = JSON.parse(readFileSync(join(target, ".github/migration-provenance.json"), "utf8"));
    assert.equal(prov.migration.sourceCommit, "old", "migration record kept");
    assert.equal(prov.sync.sourceCommit, sourceHead);
    assert.equal(prov.sync.syncedAt, "2026-12-11");
    assert.deepEqual(prov.deferred, {
      agentAwareRepository: "https://github.com/ricmmartins/sslz",
      agentAwareBranch: "main",
      agentAwareCommit: sourceHead,
      agentAwarePaths: ["agent/", "docs/agent-*.md"],
      reason: "Kept reason text.",
    }, "deferred points at source main and the agent paths, reason kept");

    assert.match(r.stdout, /validate\.yml: official \.github\/workflows\/validate\.yml vs this repository/);
    assert.match(r.stdout, /\+# personal step/, "workflow diff printed");
    assert.match(r.stdout, /bicep-classic\.yml: not in the official/);
    assert.match(r.stdout, /PASS {2}fixture check/);
  });

  test("a second run with nothing new commits nothing", () => {
    const source = join(root, "s1");
    const target = join(root, "t1");
    const r = run(target, source);
    assert.equal(r.status, 0, out(r));
    assert.equal(git(target, "rev-list", "--count", "HEAD"), "2");
  });

  test("refuses a dirty target", () => {
    const source = repo("s2", sourceFiles());
    const target = repo("t2", officialFiles(), OFFICIAL);
    writeFileSync(join(target, "stray.txt"), "x");
    const r = run(target, source);
    assert.notEqual(r.status, 0);
    assert.match(out(r), /has uncommitted changes/);
    assert.equal(git(target, "rev-parse", "--abbrev-ref", "HEAD"), "main");
  });

  test("--dry-run lists the selection and needs no target", () => {
    const source = repo("s-dry", sourceFiles());
    writeFileSync(join(source, "docs/classic.md"), "uncommitted edit\n");
    const r = spawnSync("bash", [publisher, "--dry-run", "--source", source], { encoding: "utf8", env });
    assert.equal(r.status, 0, out(r));
    const [copy, kept] = r.stdout.split("Agent-aware files kept in this repository");
    for (const path of ["README.md", "docs/classic.md", "infra/main.bicep", "infra/new.bicep", "_config.yml", "scripts/teardown.sh"]) {
      assert.match(copy, new RegExp(`^  ${path.replace(".", "\\.")}$`, "m"), path);
    }
    for (const path of ["agent/AGENT.md", "docs/agent-flow.md"]) {
      assert.doesNotMatch(copy, new RegExp(`^  ${path}$`, "m"), path);
      assert.match(kept, new RegExp(`^  ${path}$`, "m"), path);
    }
    assert.doesNotMatch(copy, /infra\/cool-thing\.bicep/);
    assert.equal(readFileSync(join(source, "docs/classic.md"), "utf8"), "uncommitted edit\n", "source untouched");
  });

  test("the real manifest keeps the agent profile and its guide files together, unpublished", () => {
    const r = spawnSync("bash", [publisher, "--dry-run"], { encoding: "utf8", env });
    assert.equal(r.status, 0, out(r));
    const [copy, kept] = r.stdout.split("Agent-aware files kept in this repository");
    for (const path of [".github/agents/sslz-agent.agent.md", ".claude/agents/sslz-agent.md", "agent/adapters/codex-sslz-agent.md"]) {
      assert.match(kept, new RegExp(`^  ${path.replace(/\./g, "\\.")}$`, "m"), path);
    }
    // The core profile routes to agent/guide/; the guide must travel with it, never without it.
    assert.doesNotMatch(copy, /^  agent\//m, "No agent/ file is published.");
    // The agent demo video lives with the agent page, which is not published.
    assert.doesNotMatch(copy, /^  assets\/video\/agent\//m, "The agent demo video is not published.");
    assert.match(copy, /^  assets\/video\/sslz-walkthrough\.mp4$/m, "The classic walkthrough video is published.");
    const guide = git(repoRoot, "ls-files", "agent/guide").split("\n").filter(Boolean);
    for (const path of guide) assert.match(kept, new RegExp(`^  ${path.replace(/\./g, "\\.")}$`, "m"), path);
  });

  test("refuses a dirty source", () => {
    const source = repo("s3", sourceFiles());
    const target = repo("t3", officialFiles(), OFFICIAL);
    writeFileSync(join(source, "docs/classic.md"), "edited\n");
    const r = run(target, source);
    assert.notEqual(r.status, 0);
    assert.match(out(r), /This repository .* has uncommitted changes/);
  });

  test("refuses to publish from a branch other than main", () => {
    const source = repo("s10", sourceFiles());
    const target = repo("t10", officialFiles(), OFFICIAL);
    git(source, "switch", "-q", "-c", "feature");
    const r = run(target, source);
    assert.notEqual(r.status, 0);
    assert.match(out(r), /on 'feature'\. Publish from main/);
    assert.equal(git(target, "rev-parse", "--abbrev-ref", "HEAD"), "main", "target untouched");
  });

  test("refuses a clone of another repository", () => {
    const source = repo("s4", sourceFiles());
    const target = repo("t4", officialFiles(), "https://github.com/ricmmartins/sslz.git");
    const r = run(target, source);
    assert.notEqual(r.status, 0);
    assert.match(out(r), /not https:\/\/github.com\/microsoft/);
  });

  test("fails loudly on agent text outside markers and commits nothing", () => {
    const source = repo("s5", sourceFiles({ "docs/classic.md": "Try the SSLZ Agent.\n" }));
    const target = repo("t5", officialFiles(), OFFICIAL);
    const r = run(target, source);
    assert.notEqual(r.status, 0);
    assert.match(out(r), /agent text in docs\/classic\.md:1/);
    assert.equal(git(target, "rev-list", "--count", "HEAD"), "1", "no commit");
  });

  // The repository's own forbidden patterns: agent phrases fail, classic uses of "agent" pass.
  const realForbidden = JSON.parse(readFileSync(join(repoRoot, ".github", "official-publish.json"), "utf8")).forbidden;
  const withRealForbidden = () => {
    const document = JSON.parse(manifest());
    document.forbidden = realForbidden;
    return JSON.stringify(document, null, 2);
  };
  for (const [index, [file, text]] of [
    ["infra/variables.tf", 'description = "Approved agent plans require an empty list."\n'],
    ["docs/classic.md", "# Startup agent generated plans and local parameters\n"],
    ["docs/classic.md", "Agent-generated parameter files.\n"],
    ["docs/classic.md", "Review the agent plan first.\n"],
  ].entries()) {
    test(`fails on the agent phrase in "${text.trim()}"`, () => {
      const source = repo(`s-phrase-${index}`, sourceFiles({ ".github/official-publish.json": withRealForbidden(), [file]: text }));
      const target = repo(`t-phrase-${index}`, officialFiles(), OFFICIAL);
      const r = run(target, source);
      assert.notEqual(r.status, 0);
      assert.match(out(r), new RegExp(`agent text \\(agent plans, agent-generated\\) in ${file.replace(".", "\\.")}:1`));
      assert.equal(git(target, "rev-list", "--count", "HEAD"), "1", "no commit");
    });
  }
  test("classic uses of agent pass the repository's patterns", () => {
    const classic = "CI/CD agents, jump boxes. Self-hosted CI/CD agents need outbound. omsagent { enabled = true } oms_agent {}\n";
    const source = repo("s-classic-agent", sourceFiles({ ".github/official-publish.json": withRealForbidden(), "docs/classic.md": classic }));
    const target = repo("t-classic-agent", officialFiles(), OFFICIAL);
    const r = run(target, source);
    assert.equal(r.status, 0, out(r));
  });

  test("fails when the official copy lacks a marked block", () => {
    const official = officialFiles();
    official["README.md"] = official["README.md"].replace(/<!-- sslz:official:start license -->[\s\S]*<!-- sslz:official:end license -->\n/, "");
    const source = repo("s6", sourceFiles());
    const target = repo("t6", official, OFFICIAL);
    const r = run(target, source);
    assert.notEqual(r.status, 0);
    assert.match(out(r), /README\.md: the official copy has no official block for: license/);
  });

  test("fails on an unclosed agent-only block", () => {
    const source = repo("s7", sourceFiles({ "docs/classic.md": "<!-- sslz:agent-only:start -->\nagent\n" }));
    const target = repo("t7", officialFiles(), OFFICIAL);
    const r = run(target, source);
    assert.notEqual(r.status, 0);
    assert.match(out(r), /docs\/classic\.md: agent-only block is not closed/);
  });

  test("files created by validation are removed and the target stays clean", () => {
    const source = repo("s9", sourceFiles({ ".github/official-publish.json": manifest([{ name: "leaves a file", run: "touch generated.lock" }]) }));
    const target = repo("t9", officialFiles(), OFFICIAL);
    const r = run(target, source);
    assert.equal(r.status, 0, out(r));
    assert.ok(!existsSync(join(target, "generated.lock")));
    assert.equal(git(target, "status", "--porcelain"), "");
  });

  test("a failing validation step blocks the commit", () => {
    const source = repo("s8", sourceFiles({ ".github/official-publish.json": manifest([{ name: "always fails", run: "echo boom >&2; exit 3" }]) }));
    const target = repo("t8", officialFiles(), OFFICIAL);
    const r = run(target, source);
    assert.notEqual(r.status, 0);
    assert.match(out(r), /FAIL {2}always fails/);
    assert.match(out(r), /boom/);
    assert.equal(git(target, "rev-list", "--count", "HEAD"), "1", "no commit");
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log(`${passed} passed`);
