#!/usr/bin/env node

// Mock Azure CLI for scripts/startup-regional-evidence.mjs. It answers only the read-only commands the collector
// may build, refuses anything else with exit 2, and records every argument list in AZ_TRACE_FILE.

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
if (option("--output") !== "json" || option("--subscription") !== fixture.subscriptionId) {
  console.error("Mock az: every call must name the target subscription and --output json.");
  process.exit(2);
}
const region = option("--location");
const error = fixture.errors?.[`${region}:${command}`] ?? fixture.errors?.[command];
if (error) {
  console.error(error);
  process.exit(1);
}
const regionData = fixture.regions[region] ?? {};
const response = {
  "account list-locations": fixture.locations,
  "provider show": fixture.providers[option("--namespace")],
  "vm list-skus": regionData.vmSkus,
  "vm list-usage": regionData.vmUsage,
  "aks get-versions": regionData.aksVersions,
  "cognitiveservices model list": regionData.models,
  "cognitiveservices usage list": regionData.modelUsage,
  "postgres flexible-server list-skus": regionData.postgresSkus,
}[command];
console.log(JSON.stringify(response ?? []));
