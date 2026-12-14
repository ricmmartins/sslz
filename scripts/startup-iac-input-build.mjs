#!/usr/bin/env node

// B3-13: builds the IaC generator input from the saved plan files and the founder's settings, so no agent client has
// to pass the workload and regional plans as one large JSON document on a command line (Phase B3: Claude Code's
// command parser aborted on a 16 KB input). It writes the current input version (B3-17: 3.0.0, local review without
// readiness evidence), carries the PostgreSQL plan when the PostgreSQL extension is selected, fills the target from
// the session like the input writer, validates the result against the schema and the generator's own checks, and
// writes one ignored file. No Azure call; prints no IDs.

import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertGeneratorInput } from "./startup-iac-plan.mjs";
import { WriteError, writeInput } from "./startup-input-write.mjs";
import { guardAgentOutput, rehydrate } from "./target-binding.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CURRENT_INPUT_VERSION = "3.0.0";

const USAGE = [
  "Usage: startup-iac-input-build.mjs build --workload-plan <saved workload plan> --regional-plan <saved regional plan>",
  "         [--postgresql-plan <saved PostgreSQL plan>] --settings <iac-settings file>",
  "         --output .sslz/generated/<name>/iac-input.json --preflight .sslz/generated/<name>/preflight.json [--replace]",
  "",
  "Save the plans with each planner's --save, and write the settings with startup-input-write.mjs --kind iac-settings.",
  `Writes the generator input at schemaVersion ${CURRENT_INPUT_VERSION} (local review; approval stays pending).`,
  "--postgresql-plan is required when the workload selects the PostgreSQL extension, and refused otherwise.",
  "Then run: node scripts/startup-iac-plan.mjs generate --input <output> --provider bicep|terraform|both ...",
].join("\n");

class BuildError extends Error {}

function parseArguments(argv) {
  if (argv.includes("--help") || argv.includes("-h")) return { help: true };
  if (argv[0] !== "build") throw new BuildError("The only supported command is build.");
  const options = { replace: false };
  const valued = ["--workload-plan", "--regional-plan", "--postgresql-plan", "--settings", "--output", "--preflight"];
  for (let index = 1; index < argv.length; index += 1) {
    const argument = argv[index];
    if (valued.includes(argument) && argv[index + 1]) {
      options[argument.slice(2)] = argv[index + 1];
      index += 1;
    } else if (argument === "--replace") {
      options.replace = true;
    } else {
      throw new BuildError(`Unknown or incomplete argument: ${argument}`);
    }
  }
  for (const required of ["workload-plan", "regional-plan", "settings", "output", "preflight"]) {
    if (!options[required]) throw new BuildError(`--${required} is required.`);
  }
  return options;
}

// Reads one saved file under .sslz/generated/ (never through a symbolic link).
function readSaved(path, label) {
  const absolute = resolve(root, path);
  const fromGenerated = relative(resolve(root, ".sslz/generated"), absolute);
  if (!fromGenerated || fromGenerated.startsWith("..") || fromGenerated.startsWith(sep)) {
    throw new BuildError(`${label} must be a saved file inside .sslz/generated/.`);
  }
  let current = root;
  for (const part of relative(root, absolute).split(sep)) {
    current = resolve(current, part);
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) {
      throw new BuildError(`${label} must not pass through a symbolic link.`);
    }
  }
  if (!existsSync(absolute)) throw new BuildError(`${label} does not exist: ${path}.`);
  try {
    return rehydrate(JSON.parse(readFileSync(absolute, "utf8")));
  } catch {
    throw new BuildError(`${label} is not valid JSON.`);
  }
}

function assemble(workloadPlan, regionalPlan, postgresqlPlan, settings) {
  if (settings?.schemaVersion !== "1.0.0" || !settings.deployment) {
    throw new BuildError("--settings must be an iac-settings file written with startup-input-write.mjs --kind iac-settings.");
  }
  if (workloadPlan?.status !== "ready") {
    throw new BuildError(`The workload plan is ${workloadPlan?.status ?? "unknown"}, not ready; resolve it and save it again.`);
  }
  if (!["ready", "review-required"].includes(regionalPlan?.status) || !regionalPlan.selectedPrimary) {
    throw new BuildError(
      `The regional plan is ${regionalPlan?.status ?? "unknown"} with no selected primary region. A quota shortfall does not cause this; a capability gap or missing evidence does.`,
    );
  }
  const postgresqlSelected = workloadPlan.profileExtensions.includes("postgresql");
  if (postgresqlSelected && !postgresqlPlan) {
    throw new BuildError("The workload selects PostgreSQL: pass the saved PostgreSQL plan with --postgresql-plan.");
  }
  if (!postgresqlSelected && postgresqlPlan) {
    throw new BuildError("The workload does not select PostgreSQL: leave out --postgresql-plan.");
  }
  // B3-11, B3-15: the founder's Defender for Servers plan, recorded in the startup input, flows to the generator.
  const defender = workloadPlan.defenderDecision;
  const recordedPlan = defender?.serversPlanSource === "founder-decision" ? defender.serversPlan : undefined;
  const settingsPlan = settings.deployment.defenderForServersPlan;
  if (recordedPlan && settingsPlan && recordedPlan !== settingsPlan) {
    throw new BuildError(
      `The settings say Defender for Servers ${settingsPlan}, but the startup input records ${recordedPlan}. Correct one of them.`,
    );
  }
  if (recordedPlan && settings.deployment.paidPlans?.defenderForServers !== true) {
    throw new BuildError("The startup input records a Defender for Servers plan, but the settings turn Defender for Servers off.");
  }
  const defenderForServersPlan = settingsPlan ?? recordedPlan;
  return {
    schemaVersion: CURRENT_INPUT_VERSION,
    planId: settings.planId,
    target: {
      tenantId: "sslz:tenant",
      environments: [
        { name: "prod", subscriptionId: "sslz:prod-subscription" },
        { name: "nonprod", subscriptionId: "sslz:nonprod-subscription" },
      ],
    },
    workloadPlan,
    regionalPlan,
    ...(postgresqlPlan ? { postgresqlPlan } : {}),
    deployment: {
      proposedActions: [],
      ...settings.deployment,
      ...(defenderForServersPlan ? { defenderForServersPlan } : {}),
    },
    approval: null,
  };
}

function build(options) {
  const workloadPlan = readSaved(options["workload-plan"], "--workload-plan");
  const regionalPlan = readSaved(options["regional-plan"], "--regional-plan");
  const postgresqlPlan = options["postgresql-plan"] ? readSaved(options["postgresql-plan"], "--postgresql-plan") : null;
  const settings = readSaved(options.settings, "--settings");
  const input = assemble(workloadPlan, regionalPlan, postgresqlPlan, settings);
  const written = writeInput(
    { kind: "iac", output: options.output, preflight: options.preflight, replace: options.replace },
    JSON.stringify(input),
    (document) => assertGeneratorInput(document),
  );
  return {
    ...written,
    schemaVersion: CURRENT_INPUT_VERSION,
    contract: "current version, local review: no readiness evidence, approval pending",
    carries: {
      workloadPlan: `${workloadPlan.computeProfile} + ${workloadPlan.profileExtensions.join(", ") || "no extensions"}`,
      regionalPlan: `${regionalPlan.status}, primary ${regionalPlan.selectedPrimary.region}${
        regionalPlan.secondaryRecommendation ? `, secondary ${regionalPlan.secondaryRecommendation.region}` : ""
      }`,
      postgresqlPlan: postgresqlPlan ? `${postgresqlPlan.status}, ${postgresqlPlan.selectedRegion}` : null,
      terraformBackend: settings.deployment.terraformBackend ? "set" : "not set (Bicep only)",
      // B4-1: the founder's address spaces and reviewed network design, when recorded.
      addressSpaces: settings.deployment.network?.vnetAddressPrefixes
        ? `prod ${settings.deployment.network.vnetAddressPrefixes.prod}, nonprod ${settings.deployment.network.vnetAddressPrefixes.nonprod} (founder settings)`
        : "SSLZ defaults (prod 10.0.0.0/16, then the next free /16 for nonprod)",
      reviewedNetworkDesign: settings.deployment.network?.reviewedDesign?.reference ?? null,
      defenderForServersPlan: input.deployment.paidPlans?.defenderForServers
        ? input.deployment.defenderForServersPlan ?? "P2 (template default)"
        : "off",
    },
    // B4-1: a reviewed cross-cloud link with no recorded network design means the ranges are SSLZ defaults, which the
    // reviewed design may not allow.
    reviewItems:
      workloadPlan.architectureReview?.review?.decisions?.some(({ trigger }) => trigger === "hybrid-connectivity") &&
      !settings.deployment.network?.reviewedDesign
        ? [
            "The workload has a reviewed cross-cloud or hybrid link, but the settings record no network design: the landing zone uses the address spaces above. Ask for the reviewed ranges and record them in deployment.network (vnetAddressPrefixes and reviewedDesign) before generating.",
          ]
        : [],
    deploymentBlockers: [
      ...(regionalPlan.deploymentBlockers ?? []).map(({ region, summary }) => ({ region, summary })),
      ...(postgresqlPlan?.deploymentBlockers ?? []).map(({ region, summary }) => ({ region, summary })),
    ],
  };
}

function main() {
  try {
    guardAgentOutput();
    const options = parseArguments(process.argv.slice(2));
    if (options.help) {
      console.log(USAGE);
      return;
    }
    console.log(JSON.stringify(build(options), null, 2));
  } catch (error) {
    if (!(error instanceof BuildError || error instanceof WriteError)) throw error;
    console.error(`IaC input not built: ${error.message}`);
    process.exitCode = 2;
  }
}

export { assemble, build, CURRENT_INPUT_VERSION };

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
