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
//
// The base is SSLZ_BASE_REF, else origin/main (fetched shallowly when absent, as in CI's single-commit checkout).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { azureCliInvocation } from "../scripts/azure-cli-invocation.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLASSIC = ["infra/bicep/parameters/prod.bicepparam", "infra/bicep/parameters/nonprod.bicepparam"];
const NEW_PARAMETERS = { defenderForServersPlan: "P2" };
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
          if ("type" in definition) assert.equal(definition.defaultValue, NEW_PARAMETERS[name], `${name} default`);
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
    assert.deepEqual(
      normalize(current.template, { substituteDefaults: true }),
      // Both sides: once the base has the new parameters too (after this change merged), its templates carry the
      // same parameters and guards, and substituting the defaults on one side only would make them differ.
      normalize(base.template, { substituteDefaults: true }),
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
