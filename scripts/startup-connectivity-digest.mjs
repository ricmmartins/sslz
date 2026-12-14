#!/usr/bin/env node

// B3-4: computes the integrity claims of a connectivity plan input from the founder-provided files: the source-cloud
// assessment and the complete Azure target document (including regionPolicy). It uses the connectivity planner's own
// canonical digest (sha256 of the JSON with sorted keys and no whitespace), so the claims bind the plan to exactly the
// files the founder handed over; any later change to either file makes the planner report the mismatch. It does not
// prove who produced the files or that they are current: say where they came from. Local only; no Azure call.

import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { connectivityPlanDigest } from "./startup-connectivity-plan.mjs";
import { guardAgentOutput, rehydrate } from "./target-binding.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const USAGE = [
  "Usage: startup-connectivity-digest.mjs digest --source-assessment <file> --target <file>",
  "",
  "Prints the integrityClaims for a connectivity plan input: sourceAssessmentDigestClaim and targetEvidenceDigestClaim.",
  "Both files must be inside the repository (copy founder-provided files under .sslz/generated/<name>/source/).",
  "--target is the complete Azure target document, including regionPolicy, exactly as it goes into the input.",
].join("\n");

class DigestError extends Error {}

function readDocument(path, label) {
  const absolute = resolve(root, path);
  const fromRoot = relative(root, absolute);
  if (!fromRoot || fromRoot.startsWith("..") || fromRoot.startsWith(sep) || /^[A-Za-z]:/.test(fromRoot)) {
    throw new DigestError(`${label} must be inside the repository.`);
  }
  let current = root;
  for (const part of fromRoot.split(sep)) {
    current = resolve(current, part);
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) {
      throw new DigestError(`${label} must not pass through a symbolic link.`);
    }
  }
  if (!existsSync(absolute) || !lstatSync(absolute).isFile()) throw new DigestError(`${label} does not exist: ${path}.`);
  let document;
  try {
    document = rehydrate(JSON.parse(readFileSync(absolute, "utf8")));
  } catch {
    throw new DigestError(`${label} is not valid JSON.`);
  }
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    throw new DigestError(`${label} must hold one JSON object.`);
  }
  return document;
}

function digestClaims(sourceAssessment, target) {
  if (!target.regionPolicy) {
    throw new DigestError("--target has no regionPolicy: the claim covers the complete target document, regionPolicy included.");
  }
  return {
    sourceAssessmentDigestClaim: connectivityPlanDigest(sourceAssessment),
    targetEvidenceDigestClaim: connectivityPlanDigest(target),
  };
}

function parseArguments(argv) {
  if (argv.includes("--help") || argv.includes("-h")) return { help: true };
  if (argv[0] !== "digest") throw new DigestError("The only supported command is digest.");
  const options = {};
  for (let index = 1; index < argv.length; index += 1) {
    if (["--source-assessment", "--target"].includes(argv[index]) && argv[index + 1]) {
      options[argv[index].slice(2)] = argv[index + 1];
      index += 1;
    } else {
      throw new DigestError(`Unknown or incomplete argument: ${argv[index]}`);
    }
  }
  if (!options["source-assessment"] || !options.target) {
    throw new DigestError("--source-assessment and --target are both required.");
  }
  return options;
}

function main() {
  guardAgentOutput();
  try {
    const options = parseArguments(process.argv.slice(2));
    if (options.help) {
      console.log(USAGE);
      return;
    }
    const integrityClaims = digestClaims(
      readDocument(options["source-assessment"], "--source-assessment"),
      readDocument(options.target, "--target"),
    );
    console.log(
      JSON.stringify(
        {
          integrityClaims,
          files: { sourceAssessment: options["source-assessment"], target: options.target },
          note: "Copy integrityClaims into the connectivity input unchanged. They bind the plan to these exact files; they do not show who produced them or that they are current.",
          azureOperations: "none",
        },
        null,
        2,
      ),
    );
  } catch (error) {
    if (!(error instanceof DigestError)) throw error;
    console.error(`Digests not computed: ${error.message}`);
    process.exitCode = 2;
  }
}

export { digestClaims };

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
