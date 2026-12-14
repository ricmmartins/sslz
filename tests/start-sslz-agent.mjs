#!/usr/bin/env node

// Drives scripts/start-sslz-agent.sh with a fake Azure CLI and fake Copilot, Claude Code and Codex binaries. No real
// client, Azure account or network is used.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const launcher = resolve(root, "scripts/start-sslz-agent.sh");
const tenant = "11111111-1111-1111-1111-111111111111";
const prod = "22222222-2222-2222-2222-222222222222";
const nonprod = "33333333-3333-3333-3333-333333333333";
const other = "44444444-4444-4444-4444-444444444444";
const email = "founder@startup.example";
const work = mkdtempSync(join(tmpdir(), "sslz-launcher-"));

const fakeAz = `#!/usr/bin/env bash
args="$*"
[ "$FAKE_AZ_SIGNED_IN" = "1" ] || { echo "Please run az login" >&2; exit 1; }
case "$args" in
  "account show") echo '{}' ;;
  "account show --query tenantId -o tsv") echo "${tenant}" ;;
  "account show --query user.name -o tsv") echo "${email}" ;;
  "bicep version") echo "Bicep CLI version 0.0.0" ;;
  account\\ list*"length(@)"*) printf '%s\\n' "$FAKE_AZ_SUBSCRIPTIONS" | grep -c . || true ;;
  account\\ list*"[name,id]"*) printf '%s\\n' "$FAKE_AZ_SUBSCRIPTIONS" | grep . | tr '|' '\\t' || true ;;
  *) echo "unexpected az call: $args" >&2; exit 2 ;;
esac
`;
const fakeClient = (name) => `#!/usr/bin/env bash
{
  echo "client=${name}"
  for argument in "$@"; do echo "arg=$argument"; done
  echo "prod=\${SSLZ_PROD_SUBSCRIPTION_ID:-}"
  echo "nonprod=\${SSLZ_NONPROD_SUBSCRIPTION_ID:-}"
  echo "startup=\${SSLZ_STARTUP_SUBSCRIPTION_ID:-}"
  echo "discovery=\${SSLZ_DISCOVERY_ONLY:-}"
} > "$FAKE_CLIENT_LOG"
`;

function binDirectory(clients) {
  const bin = mkdtempSync(join(work, "bin-"));
  const write = (name, content) => {
    writeFileSync(join(bin, name), content);
    chmodSync(join(bin, name), 0o755);
  };
  write("az", fakeAz);
  for (const name of clients) write(name, fakeClient(name));
  return bin;
}
const allClients = binDirectory(["copilot", "claude", "codex"]);
const copilotOnly = binDirectory(["copilot"]);

function launch(args, { input = "", environment = {}, subscriptions = [], signedIn = true, bin = allClients } = {}) {
  const log = join(work, `client-${Math.random().toString(16).slice(2)}.log`);
  // B4-2: each launch saves its target to its own private file (the default is .sslz/private/target.json).
  const targetFile = join(work, `target-${Math.random().toString(16).slice(2)}.json`);
  const result = spawnSync("bash", [launcher, ...args], {
    encoding: "utf8",
    input,
    env: {
      PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: work,
      FAKE_AZ_SIGNED_IN: signedIn ? "1" : "0",
      FAKE_AZ_SUBSCRIPTIONS: subscriptions.map(([name, id]) => `${name}|${id}`).join("\n"),
      FAKE_CLIENT_LOG: log,
      SSLZ_TARGET_FILE: targetFile,
      ...environment,
    },
  });
  const lines = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  const field = (key) => lines.filter((line) => line.startsWith(`${key}=`)).map((line) => line.slice(key.length + 1));
  const output = `${result.stdout}${result.stderr}`;
  // L2: the launcher never prints the tenant ID, a subscription ID or the signed-in account.
  assert.doesNotMatch(output, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, output);
  assert(!output.includes(email), "The launcher must not print the signed-in account.");
  // B4-2: the client's environment holds no ID; the target is in the private file, mode 0600.
  if (lines.length) {
    for (const key of ["prod", "nonprod", "startup"]) assert.equal(field(key)[0], "", `${key} ID left in the agent's environment`);
  }
  const saved = existsSync(targetFile) ? JSON.parse(readFileSync(targetFile, "utf8")) : null;
  if (saved) assert.equal(statSync(targetFile).mode & 0o777, 0o600);
  const oneSubscription = saved?.mode === "one-subscription";
  return {
    status: result.status,
    output,
    client: field("client")[0] ?? null,
    args: field("arg"),
    prod: saved && !oneSubscription ? saved.prodSubscriptionId : null,
    nonprod: saved && !oneSubscription ? saved.nonprodSubscriptionId : null,
    startup: oneSubscription ? saved.prodSubscriptionId : null,
    discovery: field("discovery")[0] ?? null,
  };
}

const three = [["contoso-prod", prod], ["contoso-nonprod", nonprod], ["contoso-shared", other]];
const journeyNote = /^Start a new founder journey\. Launcher note: two subscriptions are set/;

try {
  // Copilot stays the default: pick by name, export the pair, open the guided journey.
  const copilot = launch([], { input: "1\n2\n", subscriptions: three });
  assert.equal(copilot.status, 0, copilot.output);
  assert.equal(copilot.client, "copilot");
  assert.deepEqual(copilot.args.slice(0, 3), ["--agent", "sslz-agent", "--interactive"]);
  assert.match(copilot.args[3], journeyNote);
  assert.equal(copilot.prod, prod);
  assert.equal(copilot.nonprod, nonprod);
  assert.match(copilot.output, /1\) contoso-prod\n  2\) contoso-nonprod\n  3\) contoso-shared/);
  assert.match(copilot.output, /Signed in to Azure\./);
  assert.doesNotMatch(copilot.output, /Active Azure tenant/);

  // B3 + L1: the same checks and variables for Claude Code and Codex.
  const claude = launch(["--client", "claude"], { input: "3\n1\n", subscriptions: three });
  assert.equal(claude.status, 0, claude.output);
  assert.equal(claude.client, "claude");
  assert.deepEqual(claude.args.slice(0, 2), ["--agent", "sslz-agent"]);
  assert.match(claude.args[2], journeyNote);
  assert.equal(claude.args.length, 3);
  assert.equal(claude.prod, other);
  assert.equal(claude.nonprod, prod);

  const codex = launch(["--client=codex", "We run on AWS. What should we do first?"], {
    environment: { SSLZ_PROD_SUBSCRIPTION_ID: prod, SSLZ_NONPROD_SUBSCRIPTION_ID: nonprod },
    subscriptions: three,
  });
  assert.equal(codex.status, 0, codex.output);
  assert.equal(codex.client, "codex");
  assert.deepEqual(codex.args, [
    "Read agent/adapters/codex-sslz-agent.md and follow it as SSLZ Agent for this session. We run on AWS. What should we do first?",
  ]);
  assert.equal(codex.prod, prod);
  assert.doesNotMatch(codex.output, /Select the/, "Preset variables skip the questions.");

  assert.deepEqual(launch(["--client", "claude", "--blank"], { signedIn: false }).args, ["--agent", "sslz-agent"]);
  assert.deepEqual(launch(["--client", "codex", "--blank"], { signedIn: false }).args, [
    "Read agent/adapters/codex-sslz-agent.md and follow it as SSLZ Agent for this session.",
  ]);
  assert.deepEqual(launch(["--blank"], { signedIn: false }).args, ["--agent", "sslz-agent"]);

  // Signed out: planning-only for every client.
  for (const client of ["copilot", "claude", "codex"]) {
    const signedOut = launch(["--client", client], { signedIn: false });
    assert.equal(signedOut.status, 0, signedOut.output);
    assert.equal(signedOut.discovery, "1");
    assert.match(signedOut.args.at(-1), /Launcher note: planning-only mode/);
  }

  // L3: one-subscription mode from SSLZ_STARTUP_SUBSCRIPTION_ID, or offered when exactly one subscription exists.
  const presetOne = launch(["--client", "claude"], {
    environment: { SSLZ_STARTUP_SUBSCRIPTION_ID: prod },
    subscriptions: three,
  });
  assert.equal(presetOne.status, 0, presetOne.output);
  assert.equal(presetOne.startup, prod);
  assert.equal(presetOne.prod, null);
  assert.match(presetOne.args.at(-1), /Launcher note: one subscription is set for both environments/);
  const offeredYes = launch([], { input: "y\n", subscriptions: [["Startup", prod]] });
  assert.equal(offeredYes.status, 0, offeredYes.output);
  assert.match(offeredYes.output, /one enabled Azure subscription: Startup\./);
  assert.equal(offeredYes.startup, prod);
  assert.equal(offeredYes.discovery, "");
  const offeredNo = launch([], { input: "n\n", subscriptions: [["Startup", prod]] });
  assert.equal(offeredNo.startup, null, "Planning-only mode saves no target.");
  assert.equal(offeredNo.discovery, "1");
  const noInput = launch([], { subscriptions: [["Startup", prod]] });
  assert.equal(noInput.discovery, "1", "Without an answer the launcher stays planning-only.");
  const none = launch([], { subscriptions: [] });
  assert.equal(none.discovery, "1");
  assert.match(none.output, /no enabled Azure subscription/);

  // Refusals.
  for (const [args, options, message] of [
    [["--client", "gemini"], {}, /Unknown client: gemini/],
    [["--client"], {}, /--client needs copilot, claude or codex/],
    [["--client", "claude"], { bin: copilotOnly }, /Missing prerequisite: claude/],
    [["--blank", "hello"], {}, /either --blank or a first message/],
    [["--nope"], {}, /Unknown option: --nope/],
    [[], { input: "1\n1\n", subscriptions: three }, /must be different\. To use one subscription for both, set SSLZ_STARTUP_SUBSCRIPTION_ID/],
    [
      [],
      { environment: { SSLZ_STARTUP_SUBSCRIPTION_ID: prod, SSLZ_PROD_SUBSCRIPTION_ID: prod }, subscriptions: three },
      /either SSLZ_STARTUP_SUBSCRIPTION_ID/,
    ],
  ]) {
    const refused = launch(args, { subscriptions: [], ...options });
    assert.equal(refused.status, 1, `${args.join(" ")}: ${refused.output}`);
    assert.match(refused.output, message);
    assert.equal(refused.client, null, "No client starts after a refusal.");
  }

  const help = spawnSync("bash", [launcher, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--client copilot\|claude\|codex/);
  assert.match(help.stdout, /SSLZ_STARTUP_SUBSCRIPTION_ID/);
  console.log("Launcher tests passed for Copilot CLI, Claude Code and Codex.");
} finally {
  rmSync(work, { recursive: true, force: true });
}
