#!/usr/bin/env node
// D6 (findings B3-15, B3-16, B3-18): template tests for the parameters the agent sets. Each keeps today's default.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { azureCliInvocation } from "../scripts/azure-cli-invocation.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function build(file) {
  const invocation = azureCliInvocation(["bicep", "build", "--file", resolve(root, file), "--stdout"]);
  const result = spawnSync(invocation.executable, invocation.arguments, { cwd: root, encoding: "utf8", shell: false, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}
const list = (resources) => (Array.isArray(resources) ? resources : Object.values(resources ?? {}));

const main = build("infra/bicep/main.bicep");

// B3-15: Defender for Servers plan, default P2 (today's hard-coded value), only P1 or P2.
assert.deepEqual(
  { type: main.parameters.defenderForServersPlan.type, defaultValue: main.parameters.defenderForServersPlan.defaultValue, allowedValues: main.parameters.defenderForServersPlan.allowedValues },
  { type: "string", defaultValue: "P2", allowedValues: ["P1", "P2"] },
);
const defender = main.resources.defender;
assert.equal(defender.properties.parameters.defenderForServersPlan.value, "[parameters('defenderForServersPlan')]");
const defenderTemplate = defender.properties.template;
assert.equal(defenderTemplate.parameters.defenderForServersPlan.defaultValue, "P2");
const servers = list(defenderTemplate.resources).filter((resource) => resource.name === "VirtualMachines");
assert.equal(servers.length, 2, "Defender for Servers keeps its Standard and Free resources.");
const standard = servers.find((resource) => resource.properties.pricingTier === "Standard");
assert.equal(standard.properties.subPlan, "[parameters('defenderForServersPlan')]");
assert.equal(standard.condition, "[parameters('enableDefenderForServers')]");
assert(!("subPlan" in servers.find((resource) => resource.properties.pricingTier === "Free").properties), "Free sends no subPlan.");

// B3-16: app subnet delegation, default App Service; "none" leaves the subnet undelegated.
assert.equal(main.parameters.appSubnetDelegation.defaultValue, "Microsoft.Web/serverFarms");
const networking = main.resources.networking;
assert.equal(networking.properties.parameters.appSubnetDelegation.value, "[parameters('appSubnetDelegation')]");
assert.equal(networking.properties.template.parameters.appSubnetDelegation.defaultValue, "Microsoft.Web/serverFarms");
const vnet = list(networking.properties.template.resources).find((resource) => resource.type === "Microsoft.Network/virtualNetworks");
assert(
  vnet.properties.subnets.includes(
    "'delegations', if(equals(parameters('appSubnetDelegation'), 'none'), createArray(), createArray(createObject('name', 'delegation-web', 'properties', createObject('serviceName', parameters('appSubnetDelegation')))))",
  ),
  "The app subnet must carry the delegation unless it is none.",
);

// B3-18: the template's per-environment default is unchanged; the generator passes distinct prefixes explicitly.
assert.equal(main.parameters.vnetAddressPrefix.defaultValue, "[if(equals(parameters('environment'), 'prod'), '10.0.0.0/16', '10.1.0.0/16')]");

// The cool foundation passes the same delegation value through to the shared networking module.
const cool = build("infra/bicep/cool-foundation.bicep");
assert.equal(cool.parameters.appSubnetDelegation.defaultValue, "Microsoft.Web/serverFarms");
const coolNetworking = list(cool.resources).find((resource) => resource.name?.includes("deploy-cool-networking"));
assert.equal(coolNetworking.properties.parameters.appSubnetDelegation.value, "[parameters('appSubnetDelegation')]");

// The values the agent writes compile against main.bicep, and the plan accepts only P1 or P2.
const scratch = mkdtempSync(join(tmpdir(), "sslz-agent-parameters-"));
try {
  const usingPath = relative(scratch, resolve(root, "infra/bicep/main.bicep")).split("\\").join("/");
  const parameterFile = (plan) => {
    const file = join(scratch, `agent-${plan}.bicepparam`);
    writeFileSync(
      file,
      [
        `using '${usingPath}'`,
        "param companyName = 'contoso'",
        "param environment = 'nonprod'",
        "param location = 'centralus'",
        "param securityContactEmail = 'security-alerts@example.invalid'",
        "param monthlyBudgetAmount = 100",
        "param budgetAlertEmails = ['budget-alerts@example.invalid']",
        "param budgetStartDate = '2027-01-01T00:00:00Z'",
        "param vnetAddressPrefix = '10.21.0.0/16'",
        "param appSubnetDelegation = 'none'",
        "param enableDefenderForServers = true",
        `param defenderForServersPlan = '${plan}'`,
        "",
      ].join("\n"),
    );
    const invocation = azureCliInvocation(["bicep", "build-params", "--file", file, "--stdout"]);
    return spawnSync(invocation.executable, invocation.arguments, { cwd: root, encoding: "utf8", shell: false, maxBuffer: 64 * 1024 * 1024 });
  };
  const accepted = parameterFile("P1");
  assert.equal(accepted.status, 0, accepted.stderr);
  const compiled = JSON.parse(JSON.parse(accepted.stdout).parametersJson).parameters;
  assert.equal(compiled.defenderForServersPlan.value, "P1");
  assert.equal(compiled.appSubnetDelegation.value, "none");
  assert.equal(compiled.vnetAddressPrefix.value, "10.21.0.0/16");
  const rejected = parameterFile("P3");
  assert.notEqual(rejected.status, 0, "defenderForServersPlan must reject values other than P1 and P2.");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log("Agent-set Bicep parameters keep today's defaults: Defender for Servers plan, app subnet delegation, VNet prefix.");
