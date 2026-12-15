#!/usr/bin/env node
// D6: the parameters added for the agent (Defender for Servers plan, app subnet delegation "none") keep today's
// defaults, so the classic parameter files compile to the same deployment as the base branch (main).
//
// For each classic file (infra/bicep/parameters/prod.bicepparam, nonprod.bicepparam) this builds the parameters and
// template against the base branch's infra/bicep and against the working tree, then requires:
// - identical parameter values, none of which sets a new parameter or "none";
// - identical templates once today's defaults are substituted for the new parameters. Only these differences are
//   allowed, and each is value-preserving at the defaults: descriptions and template hashes; the new
//   defenderForServersPlan parameter (default P2) and its pass-through; subPlan 'P2' becoming that parameter; and the
//   app subnet's delegations wrapped in `if(equals(parameters('appSubnetDelegation'), 'none'), createArray(), …)`.
// - D9: the remote network parameters (remoteNetworkPrefixes, remoteNetworkAllowedOutbound, both default empty), their
//   pass-through, type definition, `remoteNetwork*` variables and output. Every expression that refers to them is
//   evaluated at the defaults (tests/lib/arm-expressions.mjs) and must equal what the base template holds, so each
//   NSG's `concat(<today's rules>, <remote rules>)` must come out as today's rules.
//
// The base is SSLZ_BASE_REF, else origin/main (fetched shallowly when absent, as in CI's single-commit checkout).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { azureCliInvocation } from "../scripts/azure-cli-invocation.mjs";
import { evaluateString, toTemplateJson } from "./lib/arm-expressions.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLASSIC = ["infra/bicep/parameters/prod.bicepparam", "infra/bicep/parameters/nonprod.bicepparam"];
const NEW_PARAMETERS = { defenderForServersPlan: "P2", remoteNetworkPrefixes: [], remoteNetworkAllowedOutbound: [] };
const REMOTE = /remoteNetwork/;
const DELEGATION_GUARD = "if(equals(parameters('appSubnetDelegation'), 'none'), createArray(), ";

function run(executable, args, options = {}) {
  const result = spawnSync(executable, args, { cwd: root, encoding: "utf8", shell: false, maxBuffer: 64 * 1024 * 1024, ...options });
  return result;
}

function baseRef() {
  const ref = process.env.SSLZ_BASE_REF || "origin/main";
  if (run("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).status !== 0) {
    assert(!process.env.SSLZ_BASE_REF, `Base ref ${ref} is not available.`);
    const fetched = run("git", ["fetch", "--no-tags", "--depth=1", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
    assert.equal(fetched.status, 0, `Could not fetch origin/main: ${fetched.stderr}`);
  }
  return ref;
}

function buildParams(directory, file) {
  const invocation = azureCliInvocation(["bicep", "build-params", "--file", join(directory, file), "--stdout"]);
  const result = run(invocation.executable, invocation.arguments);
  assert.equal(result.status, 0, `${file}: ${result.stderr}`);
  const output = JSON.parse(result.stdout);
  return { parameters: JSON.parse(output.parametersJson), template: JSON.parse(output.templateJson) };
}

// Remove the closing parenthesis of each delegation guard, keeping the expression it wrapped.
function unwrapDelegationGuard(text) {
  let result = text;
  for (let start = result.indexOf(DELEGATION_GUARD); start !== -1; start = result.indexOf(DELEGATION_GUARD)) {
    let depth = 1;
    let index = start + DELEGATION_GUARD.length;
    for (; depth > 0; index += 1) {
      if (result[index] === "'") index = result.indexOf("'", index + 1);
      else if (result[index] === "(") depth += 1;
      else if (result[index] === ")") depth -= 1;
      assert(index < result.length, "Unbalanced delegation guard.");
    }
    result = result.slice(0, start) + result.slice(start + DELEGATION_GUARD.length, index - 1) + result.slice(index);
  }
  return result;
}

function normalize(node, { substituteDefaults }) {
  if (Array.isArray(node)) return node.map((item) => normalize(item, { substituteDefaults }));
  if (typeof node === "string") {
    if (!substituteDefaults) return node;
    let value = unwrapDelegationGuard(node);
    for (const [name, defaultValue] of Object.entries(NEW_PARAMETERS)) {
      if (value === `[parameters('${name}')]`) value = defaultValue;
      assert(!value.includes(`parameters('${name}')`), `${name} is used inside a larger expression; extend this test.`);
    }
    return value;
  }
  if (!node || typeof node !== "object") return node;
  const result = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "templateHash" || key === "description") continue;
    if (key === "parameters" && value && typeof value === "object" && substituteDefaults) {
      const kept = {};
      for (const [name, definition] of Object.entries(value)) {
        if (name in NEW_PARAMETERS) {
          // A template parameter definition must default to today's value; a module pass-through must forward it.
          if ("type" in definition) assert.deepEqual(definition.defaultValue, NEW_PARAMETERS[name], `${name} default`);
          else assert.equal(definition.value, `[parameters('${name}')]`, `${name} pass-through`);
          continue;
        }
        kept[name] = definition;
      }
      result[key] = normalize(kept, { substituteDefaults });
      continue;
    }
    result[key] = normalize(value, { substituteDefaults });
  }
  return result;
}

// D9: in each template, evaluate the expressions that use the remote network parameters at their defaults, then drop
// the remote network definitions, variables and outputs. Other parameters and variables stay symbolic.
function evaluateRemoteNetwork(node, template = null) {
  if (Array.isArray(node)) return node.map((item) => evaluateRemoteNetwork(item, template));
  if (typeof node === "string") {
    if (!template || !REMOTE.test(node)) return node;
    // A bare pass-through is checked by normalize() (it must forward the parameter unchanged).
    if (/^\[parameters\('remoteNetwork[A-Za-z]+'\)\]$/.test(node)) return node;
    const scope = {
      parameters: Object.fromEntries(Object.entries(NEW_PARAMETERS).filter(([name]) => REMOTE.test(name))),
      variables: template.variables ?? {},
      evaluateVariable: (name) => REMOTE.test(name),
      lambdas: {},
      copyIndexes: {},
    };
    return toTemplateJson(evaluateString(node, scope));
  }
  if (!node || typeof node !== "object") return node;
  const isTemplate = "$schema" in node && "resources" in node;
  const scopeTemplate = isTemplate ? node : template;
  const result = {};
  for (const [key, value] of Object.entries(node)) {
    if (isTemplate && key === "definitions") {
      const kept = Object.fromEntries(Object.entries(value).filter(([name]) => name !== "remoteNetworkFlow"));
      if (Object.keys(kept).length) result[key] = evaluateRemoteNetwork(kept, scopeTemplate);
      continue;
    }
    if (isTemplate && key === "variables") {
      const kept = {};
      for (const [name, definition] of Object.entries(value)) {
        if (REMOTE.test(name)) continue;
        if (name === "copy") {
          const loops = definition.filter((entry) => !REMOTE.test(entry.name));
          if (loops.length) kept.copy = loops;
          continue;
        }
        kept[name] = definition;
      }
      result[key] = evaluateRemoteNetwork(kept, scopeTemplate);
      continue;
    }
    if (isTemplate && key === "outputs") {
      result[key] = evaluateRemoteNetwork(
        Object.fromEntries(Object.entries(value).filter(([name]) => name !== "remoteNetworkNsgRules")),
        scopeTemplate,
      );
      continue;
    }
    result[key] = evaluateRemoteNetwork(value, scopeTemplate);
  }
  return result;
}

const scratch = mkdtempSync(join(tmpdir(), "sslz-classic-equivalence-"));
try {
  const ref = baseRef();
  const archive = join(scratch, "base.tar");
  const archived = run("git", ["archive", "--output", archive, ref, "infra/bicep"]);
  assert.equal(archived.status, 0, archived.stderr);
  const baseRoot = join(scratch, "base");
  mkdirSync(baseRoot);
  const extracted = run("tar", ["-xf", archive, "-C", baseRoot]);
  assert.equal(extracted.status, 0, extracted.stderr);

  for (const file of CLASSIC) {
    const base = buildParams(baseRoot, file);
    const current = buildParams(root, file);
    assert.deepEqual(current.parameters, base.parameters, `${file}: parameter values differ from ${ref}.`);
    for (const name of Object.keys(NEW_PARAMETERS)) {
      assert(!(name in current.parameters.parameters), `${file} must not set the agent-only parameter ${name}.`);
    }
    assert.notEqual(current.parameters.parameters.appSubnetDelegation?.value, "none", `${file} must keep a delegation.`);
    const evaluated = evaluateRemoteNetwork(current.template);
    assert(
      !JSON.stringify(evaluated, (key, value) => (key === "parameters" ? Object.keys(value ?? {}) : value)).includes("remoteNetworkFlow"),
      "The remote network type must be gone once its parameters are dropped.",
    );
    assert.deepEqual(
      normalize(evaluated, { substituteDefaults: true }),
      // Both sides: once the base has the new parameters too (after this change merged), its templates carry the
      // same parameters and guards, and substituting the defaults on one side only would make them differ.
      normalize(evaluateRemoteNetwork(base.template), { substituteDefaults: true }),
      `${file}: the compiled template differs from ${ref} beyond the allowed, value-preserving changes.`,
    );
  }
  // The classic files themselves are unchanged apart from comments.
  for (const file of CLASSIC) {
    const shown = run("git", ["show", `${ref}:${file}`]);
    assert.equal(shown.status, 0, shown.stderr);
    const code = (text) => text.split("\n").map((line) => line.replace(/\s*\/\/.*$/, "")).filter((line) => line.trim()).join("\n");
    assert.equal(code(readFileSync(resolve(root, file), "utf8")), code(shown.stdout), `${file} changed beyond comments.`);
  }
  console.log(`Classic Bicep parameter files compile to the same deployment as ${ref} (prod and nonprod).`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
