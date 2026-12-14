#!/usr/bin/env node

// Local, read-only status for the SSLZ Agent's first reply. It makes no Azure call, reads no file outside this
// repository, and never prints a subscription ID: only whether each SSLZ_* variable is set and usable.

import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { TARGET_FILE, TARGET_VARIABLES, guardAgentOutput, targetFromEnvironment } from "./target-binding.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const uuidPattern =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function variableState(environment, name) {
  const value = (environment[name] ?? "").trim();
  if (!value) return "unset";
  return uuidPattern.test(value) ? "set" : "invalid";
}

function commandAvailable(command, environment) {
  const probe = spawnSync(
    process.platform === "win32" ? "where" : "sh",
    process.platform === "win32" ? [command] : ["-c", `command -v ${command}`],
    { env: environment, stdio: "ignore" },
  );
  return probe.status === 0;
}

function generatedOutputIgnored() {
  const probe = spawnSync("git", ["check-ignore", "-q", ".sslz/generated/status-probe.json"], {
    cwd: root,
    stdio: "ignore",
  });
  return probe.status === 0;
}

function status(environment = process.env) {
  const variables = Object.fromEntries(
    Object.values(TARGET_VARIABLES).map((name) => [name, variableState(environment, name)]),
  );
  const discoveryOnly = Boolean((environment.SSLZ_DISCOVERY_ONLY ?? "").trim());
  const target = targetFromEnvironment(environment);
  const problems = [];
  let mode;
  if (discoveryOnly) {
    mode = "planning-only";
  } else if (target.error) {
    mode = "not-usable";
    problems.push(target.error);
  } else if (target.missing) {
    mode = "not-set";
  } else {
    mode = target.startupSubscriptionId ? "one-subscription" : "prod-nonprod-pair";
    if (Object.values(variables).includes("invalid")) {
      problems.push("A target variable is not a subscription ID. Restart through scripts/start-sslz-agent.sh.");
    } else if (
      target.prodSubscriptionId &&
      target.prodSubscriptionId.toLowerCase() === target.nonprodSubscriptionId.toLowerCase()
    ) {
      problems.push(
        "Production and non-production are the same subscription. Use SSLZ_STARTUP_SUBSCRIPTION_ID for one subscription, or pick two.",
      );
    }
    if (problems.length) mode = "not-usable";
  }
  return {
    azureCalls: "none",
    mode,
    // B4-2: where the target came from. The launcher saves it in a private file the agent must not read.
    targetSource: target.source === "session-file" ? TARGET_FILE : target.source === "environment" ? "SSLZ_* variables" : null,
    variables,
    problems,
    azureCliInstalled: commandAvailable("az", environment),
    generatedOutputGitIgnored: generatedOutputIgnored(),
  };
}

const SENTENCES = {
  "planning-only": "Planning-only mode: no Azure account will be read (SSLZ_DISCOVERY_ONLY is set).",
  "prod-nonprod-pair":
    "Azure targets are set for this session: a production and a non-production subscription (IDs are not shown; access is not verified until the preflight runs).",
  "one-subscription":
    "Azure target is set for this session: one subscription for both environments (ID not shown; access is not verified until the preflight runs).",
  "not-set":
    "No Azure targets are set, so planning works but the read-only preflight cannot run. Restart through scripts/start-sslz-agent.sh to choose them.",
  "not-usable": "The Azure target variables are set but not usable.",
};

function printText(result) {
  console.log(`SSLZ Agent status (local only, no Azure calls): ${SENTENCES[result.mode]}`);
  for (const problem of result.problems) console.log(`Problem: ${problem}`);
  if (result.targetSource === TARGET_FILE) {
    console.log(`- Session target: saved by the launcher in ${TARGET_FILE} (IDs stay there; do not read the file)`);
  } else {
    for (const [name, state] of Object.entries(result.variables)) console.log(`- ${name}: ${state}`);
  }
  console.log(`- Azure CLI: ${result.azureCliInstalled ? "installed" : "not installed"}`);
  console.log(
    `- Local outputs under .sslz/: ${result.generatedOutputGitIgnored ? "git-ignored (never committed)" : "NOT git-ignored; do not write there"}`,
  );
}

function main(argv) {
  guardAgentOutput();
  let output = "text";
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--output" && ["text", "json"].includes(argv[index + 1])) {
      output = argv[index + 1];
      index += 1;
    } else if (argv[index] === "--help" || argv[index] === "-h") {
      console.log("Usage: startup-status.mjs [--output text|json]\nLocal and read-only: no Azure calls, no writes, no IDs printed.");
      return;
    } else {
      console.error(`Unknown argument: ${argv[index]}. Usage: startup-status.mjs [--output text|json]`);
      process.exitCode = 2;
      return;
    }
  }
  const result = status();
  if (output === "json") console.log(JSON.stringify(result, null, 2));
  else printText(result);
}

export { status };

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2));
}
