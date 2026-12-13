#!/usr/bin/env node

// Mock Azure CLI for scripts/startup-regional-evidence.mjs. It replays recorded read-only responses (by default the
// sanitized live capture in fixtures/regional-evidence/), answers only the collector's read shapes, refuses anything
// else with exit 2, and records every argument list in AZ_TRACE_FILE.
//
// Fixture: { subscriptions: { prod, nonprod }, responses: { <role>: { "<command>[ <namespace|location>]": json } },
//            errors: { "<role>:<key>" | "<key>" | "<command>": "stderr text" } }

import { appendFileSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const fixtureDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/regional-evidence");
const args = process.argv.slice(2);
if (process.env.AZ_TRACE_FILE) appendFileSync(process.env.AZ_TRACE_FILE, `${args.join(" ")}\n`);

const fixture = JSON.parse(readFileSync(resolve(fixtureDirectory, process.env.AZ_FIXTURE), "utf8"));
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const routes = [
  "account list-locations",
  "policy assignment list",
  "provider show",
  "vm list-skus",
  "vm list-usage",
  "aks get-versions",
  "cognitiveservices model list",
  "cognitiveservices usage list",
  "postgres flexible-server list-skus",
];
const command = routes.find((route) => args.join(" ").startsWith(`${route} `));
if (!command) {
  console.error(`Unsupported mock az command: ${args.join(" ")}`);
  process.exit(2);
}
const role = Object.entries(fixture.subscriptions).find(([, id]) => id === option("--subscription"))?.[0];
if (option("--output") !== "json" || !role) {
  console.error("Mock az: every call must name a fixture subscription and --output json.");
  process.exit(2);
}
const argument = option("--namespace") ?? option("--location");
const key = argument ? `${command} ${argument}` : command;
const error = fixture.errors?.[`${role}:${key}`] ?? fixture.errors?.[`${role}:${command}`] ?? fixture.errors?.[key] ?? fixture.errors?.[command];
if (error) {
  console.error(error);
  process.exit(error.includes("unrecognized arguments") ? 2 : 1);
}
const response = fixture.responses[role]?.[key];
if (response === undefined) {
  console.error(`Mock az: no recorded response for ${role} ${key}.`);
  process.exit(2);
}
console.log(JSON.stringify(response));
