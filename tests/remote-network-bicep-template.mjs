#!/usr/bin/env node
// D9: remote network NSG rules in the Bicep networking module. The VirtualNetwork service tag includes ranges reached
// over a VPN or peering, so with remoteNetworkPrefixes set every NSG denies them (inbound at 115, above
// AllowVNetInbound at 120; outbound at 300, above the default AllowVnetOutBound) and the AKS subnet may reach only the
// reviewed flows (outbound, 200-249). Empty (the default) adds nothing. The compiled template's expressions are
// evaluated with tests/lib/arm-expressions.mjs; other variables stay symbolic.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { azureCliInvocation } from "../scripts/azure-cli-invocation.mjs";
import { evaluateString, toTemplateJson } from "./lib/arm-expressions.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function build(file) {
  const invocation = azureCliInvocation(["bicep", "build", "--file", resolve(root, file), "--stdout"]);
  const result = spawnSync(invocation.executable, invocation.arguments, { cwd: root, encoding: "utf8", shell: false, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}
const list = (resources) => (Array.isArray(resources) ? resources : Object.values(resources ?? {}));

const main = build("infra/bicep/main.bicep");
const module = main.resources.networking.properties.template;
const nsgs = Object.fromEntries(
  list(module.resources)
    .filter((resource) => resource.type === "Microsoft.Network/networkSecurityGroups")
    .map((resource) => [resource.name.match(/'nsg-\{0\}[^']*', variables\('subnets'\)\.(\w+)\.name/)[1], resource]),
);
assert.deepEqual(Object.keys(nsgs).sort(), ["aks", "app", "containerApps", "data", "shared"]);

function evaluated(text, parameters) {
  return toTemplateJson(
    evaluateString(text, {
      parameters: { remoteNetworkPrefixes: [], remoteNetworkAllowedOutbound: [], aksIngressReservedNsgPriorities: [], ...parameters },
      variables: module.variables,
      evaluateVariable: (name) => /^remoteNetwork/.test(name),
      lambdas: {},
      copyIndexes: {},
    }),
  );
}
const rules = (nsg, parameters) => evaluated(nsgs[nsg].properties.securityRules, parameters);
const remoteRules = (parameters) => evaluated("[variables('remoteNetworkAksRules')]", parameters);

// Parameters: both default empty, passed through main.bicep, typed flows.
assert.deepEqual(main.parameters.remoteNetworkPrefixes.defaultValue, []);
assert.deepEqual(main.parameters.remoteNetworkAllowedOutbound.defaultValue, []);
assert.equal(main.resources.networking.properties.parameters.remoteNetworkPrefixes.value, "[parameters('remoteNetworkPrefixes')]");
assert.equal(main.resources.networking.properties.parameters.remoteNetworkAllowedOutbound.value, "[parameters('remoteNetworkAllowedOutbound')]");
const flow = module.definitions.remoteNetworkFlow;
assert.deepEqual(flow.properties.protocol.allowedValues, ["Tcp", "Udp"]);
assert.deepEqual([flow.properties.port.minValue, flow.properties.port.maxValue], [1, 65535]);
assert.equal(main.outputs.remoteNetworkNsgRules.value, "[if(parameters('deployNetworking'), reference('networking').outputs.remoteNetworkNsgRules.value, createArray())]");

// Empty: every NSG keeps exactly today's rules.
assert.equal(rules("aks", {}), "[variables('aksSecurityRules')]");
assert.deepEqual(remoteRules({}), []);
assert.deepEqual(rules("app", {}).map(({ name }) => name), ["DenyAllInbound"]);
assert.deepEqual(rules("data", {}).map(({ name }) => name), ["AllowFromAksSubnet", "AllowFromAppSubnet", "DenyAllInbound"]);
assert.deepEqual(rules("shared", {}).map(({ name }) => name), ["DenyAllInbound"]);
assert.deepEqual(rules("containerApps", {}).map(({ name }) => name), ["AllowAzureLoadBalancerInbound", "AllowVNetInbound", "DenyAllInbound"]);

// Set (scenario 3): Google Cloud 10.50.0.0/16, and AKS may reach only the Cloud SQL private IP on TCP 5432.
const scenario3 = {
  remoteNetworkPrefixes: ["10.50.0.0/16"],
  remoteNetworkAllowedOutbound: [{ destinationPrefix: "10.50.8.3/32", port: 5432, protocol: "Tcp" }],
};
const denyInbound = {
  name: "DenyRemoteNetworkInbound",
  properties: {
    priority: 115,
    direction: "Inbound",
    access: "Deny",
    protocol: "*",
    sourceAddressPrefixes: ["10.50.0.0/16"],
    sourcePortRange: "*",
    destinationAddressPrefix: "*",
    destinationPortRange: "*",
  },
};
const denyOutbound = {
  name: "DenyRemoteNetworkOutbound",
  properties: {
    priority: 300,
    direction: "Outbound",
    access: "Deny",
    protocol: "*",
    sourceAddressPrefix: "*",
    sourcePortRange: "*",
    destinationAddressPrefixes: ["10.50.0.0/16"],
    destinationPortRange: "*",
  },
};
assert.deepEqual(remoteRules(scenario3), [
  denyInbound,
  {
    name: "AllowRemoteNetworkOutbound1",
    properties: {
      priority: 200,
      direction: "Outbound",
      access: "Allow",
      protocol: "Tcp",
      sourceAddressPrefix: "[variables('subnets').aks.addressPrefix]",
      sourcePortRange: "*",
      destinationAddressPrefix: "10.50.8.3/32",
      destinationPortRange: "5432",
    },
  },
  denyOutbound,
]);
// The inbound deny is evaluated before every AllowVNetInbound rule (priority 120) the AKS subnet can have.
for (const variable of ["legacyAksRules", "privateAksRules", "publicAksRules"]) {
  const vnetAllow = module.variables[variable].find(({ name }) => name === "AllowVNetInbound");
  assert(denyInbound.properties.priority < vnetAllow.properties.priority, `${variable}: deny before AllowVNetInbound`);
}
// The NSG carries today's rules and the remote ones.
assert.equal(nsgs.aks.properties.securityRules, "[concat(variables('aksSecurityRules'), variables('remoteNetworkAksRules'))]");
// Every other subnet denies the remote network outbound; Container Apps also inbound, before its AllowVNetInbound.
assert.deepEqual(rules("app", scenario3).map(({ name }) => name), ["DenyAllInbound", "DenyRemoteNetworkOutbound"]);
assert.deepEqual(rules("data", scenario3).at(-1), denyOutbound);
assert.deepEqual(rules("shared", scenario3).at(-1), denyOutbound);
assert.deepEqual(rules("containerApps", scenario3).map(({ name }) => name), [
  "AllowAzureLoadBalancerInbound",
  "AllowVNetInbound",
  "DenyAllInbound",
  "DenyRemoteNetworkInbound",
  "DenyRemoteNetworkOutbound",
]);
// Prefixes alone: deny only, no allow.
assert.deepEqual(remoteRules({ remoteNetworkPrefixes: ["10.50.0.0/16"] }).map(({ name }) => name), ["DenyRemoteNetworkInbound", "DenyRemoteNetworkOutbound"]);

// Refused: flows without prefixes, a non-CIDR prefix (parseCidr fails first, as it does in ARM), duplicates, a
// collision with a reserved priority, too many flows. Only the remote rules carry the guard.
const guard = /fail\(\): Remote network rules need valid, unique CIDR prefixes/;
const refusals = [
  [{ remoteNetworkAllowedOutbound: scenario3.remoteNetworkAllowedOutbound }, guard],
  [{ remoteNetworkPrefixes: ["10.50.0.0"] }, /parseCidr|fail\(\): Remote network rules/],
  [{ remoteNetworkPrefixes: ["10.50.0.0/16", "10.50.0.0/16"] }, guard],
  [{ ...scenario3, aksIngressReservedNsgPriorities: [115] }, guard],
  [{ ...scenario3, aksIngressReservedNsgPriorities: [200] }, guard],
  [{ ...scenario3, aksIngressReservedNsgPriorities: [300] }, guard],
  [
    {
      remoteNetworkPrefixes: ["10.50.0.0/16"],
      remoteNetworkAllowedOutbound: Array.from({ length: 51 }, (_, i) => ({ destinationPrefix: `10.50.${i}.1/32`, port: 5432, protocol: "Tcp" })),
    },
    guard,
  ],
];
for (const [parameters, message] of refusals) {
  assert.throws(() => remoteRules(parameters), message, JSON.stringify(parameters).slice(0, 120));
}
// A reserved priority outside the remote ones is fine.
assert.equal(remoteRules({ ...scenario3, aksIngressReservedNsgPriorities: [130] }).length, 3);

console.log("Bicep remote network NSG rules: empty adds nothing; set denies the remote ranges and allows only the reviewed flows.");
