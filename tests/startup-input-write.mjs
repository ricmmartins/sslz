#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { planWorkload } from "../scripts/startup-workload-plan.mjs";
import { GUID, rehydrate } from "../scripts/target-binding.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const script = resolve(root, "scripts/startup-input-write.mjs");
const directory = `.sslz/generated/tests-input-write-${process.pid}`;
const prod = "22222222-2222-2222-2222-222222222222";
const nonprod = "33333333-3333-3333-3333-333333333333";
const tenant = "11111111-1111-1111-1111-111111111111";
const cleanEnvironment = Object.fromEntries(
  Object.entries(process.env)
    .filter(([name]) => !name.startsWith("SSLZ_"))
    // B4-2: nor a developer's saved session target (.sslz/private/target.json).
    .concat([["SSLZ_TARGET_FILE", ".sslz/generated/tests-no-session-target.json"]]),
);
const pair = { SSLZ_PROD_SUBSCRIPTION_ID: prod, SSLZ_NONPROD_SUBSCRIPTION_ID: nonprod };

function write(answers, args, environment = pair) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    encoding: "utf8",
    input: typeof answers === "string" ? answers : JSON.stringify(answers),
    env: { ...cleanEnvironment, ...environment },
  });
  assert.doesNotMatch(
    `${result.stdout}${result.stderr}`,
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
    "The writer never prints an ID.",
  );
  return { ...result, json: result.status === 0 ? JSON.parse(result.stdout) : null };
}

const example = JSON.parse(readFileSync(resolve(root, "agent/examples/startup-input.json"), "utf8"));
const answers = structuredClone(example);
answers.subscriptions = {
  prodSubscriptionId: "sslz:prod-subscription",
  nonprodSubscriptionId: "sslz:nonprod-subscription",
};

try {
  // Writes a schema-valid input with the session's subscriptions filled in, then the planner accepts it.
  const written = write(answers, ["--kind", "startup", "--output", `${directory}/startup-input.json`]);
  assert.equal(written.status, 0, written.stderr);
  assert.equal(written.json.written, `${directory}/startup-input.json`);
  assert.equal(written.json.schema, "agent/schemas/startup-input.schema.json");
  assert.deepEqual(written.json.filledFromSession, ["sslz:nonprod-subscription", "sslz:prod-subscription"]);
  assert.equal(written.json.azureCalls, "none");
  const file = resolve(root, written.json.written);
  // B4-2: the file holds role tokens, not the IDs; scripts resolve them from the session target.
  assert.doesNotMatch(readFileSync(file, "utf8"), GUID, "The written input holds no GUID.");
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(saved.subscriptions, { prodSubscriptionId: "sslz:prod-subscription", nonprodSubscriptionId: "sslz:nonprod-subscription" });
  assert.deepEqual(rehydrate(saved, { prodSubscriptionId: prod, nonprodSubscriptionId: nonprod }).subscriptions, {
    prodSubscriptionId: prod,
    nonprodSubscriptionId: nonprod,
  });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(planWorkload(rehydrate(saved, { prodSubscriptionId: prod, nonprodSubscriptionId: nonprod })).status, planWorkload(example).status);
  const planned = spawnSync(
    process.execPath,
    [resolve(root, "scripts/startup-workload-plan.mjs"), "plan", "--input", written.json.written, "--save", `${directory}/workload-plan.json`],
    { cwd: root, encoding: "utf8", env: { ...cleanEnvironment, ...pair } },
  );
  assert.ok([0, 1].includes(planned.status), `The workload planner reads the token form: ${planned.stderr}`);
  const ignored = spawnSync("git", ["check-ignore", "-q", written.json.written], { cwd: root });
  assert.equal(ignored.status, 0, "Written inputs are git-ignored.");

  // B5: an apostrophe written as \u0027 inside --answers is stored as the founder wrote it.
  const quoted = structuredClone(answers);
  quoted.workload.description = "PLACEHOLDER";
  const quotedArgument = JSON.stringify(quoted).replace('"PLACEHOLDER"', '"The founder\\u0027s web app and the databases\\u0027 owner"');
  assert.ok(!quotedArgument.includes("'"), "The argument holds no single quote.");
  const apostrophes = write(null, ["--kind", "startup", "--output", `${directory}/apostrophes.json`, "--answers", quotedArgument]);
  assert.equal(apostrophes.status, 0, apostrophes.stderr);
  assert.equal(
    JSON.parse(readFileSync(resolve(root, directory, "apostrophes.json"), "utf8")).workload.description,
    "The founder's web app and the databases' owner",
  );

  // B6-1: every / written as \u002f inside --answers. The argument then holds no slash, so Copilot CLI does not read it
  // as a file path, and the file is the same as one written from the plain answers.
  const slashArgument = JSON.stringify(answers).replaceAll("/", "\\u002f");
  assert.ok(!slashArgument.includes("/"), "The argument holds no slash.");
  const slashes = write(null, ["--kind", "startup", "--output", `${directory}/slashes.json`, "--answers", slashArgument]);
  assert.equal(slashes.status, 0, slashes.stderr);
  const plain = write(answers, ["--kind", "startup", "--output", `${directory}/plain.json`]);
  assert.equal(plain.status, 0, plain.stderr);
  assert.deepEqual(
    JSON.parse(readFileSync(resolve(root, directory, "slashes.json"), "utf8")),
    JSON.parse(readFileSync(resolve(root, directory, "plain.json"), "utf8")),
  );

  // One-subscription mode fills both environments from SSLZ_STARTUP_SUBSCRIPTION_ID.
  const one = write(answers, ["--kind", "startup", "--output", `${directory}/one.json`], {
    SSLZ_STARTUP_SUBSCRIPTION_ID: prod,
  });
  assert.equal(one.status, 0, one.stderr);
  // B4-2: one subscription for both environments is saved as sslz:startup-subscription.
  assert.equal(JSON.parse(readFileSync(resolve(root, `${directory}/one.json`), "utf8")).subscriptions.nonprodSubscriptionId, "sslz:startup-subscription");

  // The tenant and subscriptions can come from a saved preflight; a preflight for other subscriptions is refused.
  mkdirSync(resolve(root, directory), { recursive: true });
  writeFileSync(
    resolve(root, directory, "preflight.json"),
    JSON.stringify({ target: { tenantId: tenant, prodSubscriptionId: prod, nonprodSubscriptionId: nonprod } }),
  );
  writeFileSync(
    resolve(root, directory, "other-preflight.json"),
    JSON.stringify({ target: { tenantId: tenant, prodSubscriptionId: nonprod, nonprodSubscriptionId: prod } }),
  );
  const fromPreflight = write(
    answers,
    ["--kind", "startup", "--output", `${directory}/from-preflight.json`, "--preflight", `${directory}/preflight.json`],
    {},
  );
  assert.equal(fromPreflight.status, 0, fromPreflight.stderr);
  const otherTarget = write(
    answers,
    ["--kind", "startup", "--output", `${directory}/other.json`, "--preflight", `${directory}/other-preflight.json`],
  );
  assert.equal(otherTarget.status, 2);
  assert.match(otherTarget.stderr, /different subscriptions than this session/);

  // Nothing is written on any refusal.
  for (const [input, args, environment, message] of [
    [answers, ["--kind", "startup", "--output", `${directory}/startup-input.json`], pair, /already exists\. Add --replace/],
    [answers, ["--kind", "startup", "--output", "docs/startup-input.json"], pair, /inside \.sslz\/generated/],
    [answers, ["--kind", "startup", "--output", ".sslz/generated/../../escape.json"], pair, /inside \.sslz\/generated/],
    [answers, ["--kind", "startup", "--output", `${directory}/not-json.txt`], pair, /\.json file/],
    [answers, ["--kind", "startup", "--output", `${directory}/unset.json`], {}, /no target is set/],
    [{ ...answers, schemaVersion: "1.0.0", tenant: "sslz:tenant" }, ["--kind", "startup", "--output", `${directory}/tenant.json`], pair, /needs the preflight to have run/],
    [{ ...answers, company: { ...answers.company, name: "sslz:company" } }, ["--kind", "startup", "--output", `${directory}/token.json`], pair, /unknown token/],
    [{ ...answers, workload: { ...answers.workload, description: "Contact founder@example.com" } }, ["--kind", "startup", "--output", `${directory}/email.json`], pair, /email address/],
    [{ ...answers, workload: { ...answers.workload, description: "Password=hunter2" } }, ["--kind", "startup", "--output", `${directory}/secret.json`], pair, /a secret/],
    [{ ...answers, company: { ...answers.company, engineeringTeamSize: 51 } }, ["--kind", "startup", "--output", `${directory}/invalid.json`], pair, /do not match startup-input\.schema\.json/],
    ["{not json", ["--kind", "startup", "--output", `${directory}/bad.json`], pair, /not valid JSON/],
    ["[1]", ["--kind", "startup", "--output", `${directory}/array.json`], pair, /one JSON object/],
    [answers, ["--kind", "deployment", "--output", `${directory}/x.json`], pair, /--kind must be one of/],
    [{ schemaVersion: "9.0.0" }, ["--kind", "iac", "--output", `${directory}/iac.json`], pair, /iac input needs schemaVersion/],
  ]) {
    const refused = write(input, args, environment);
    assert.equal(refused.status, 2, `${args.join(" ")} must be refused`);
    assert.match(refused.stderr, message);
    assert.match(refused.stderr, /^Input not written: /);
  }
  for (const name of ["unset", "tenant", "token", "email", "secret", "invalid", "bad", "array", "iac"]) {
    assert.equal(existsSync(resolve(root, directory, `${name}.json`)), false, `${name}.json must not be written`);
  }
  assert.equal(existsSync(resolve(root, "docs/startup-input.json")), false);
  assert.equal(existsSync(resolve(root, "escape.json")), false);

  // A symbolic link inside .sslz/generated cannot redirect the write.
  const outside = resolve(tmpdir(), `sslz-input-write-outside-${process.pid}`);
  mkdirSync(outside, { recursive: true });
  symlinkSync(outside, resolve(root, directory, "link"));
  const linked = write(answers, ["--kind", "startup", "--output", `${directory}/link/startup-input.json`]);
  assert.equal(linked.status, 2);
  assert.match(linked.stderr, /symbolic link/);
  assert.equal(existsSync(resolve(outside, "startup-input.json")), false);
  rmSync(outside, { recursive: true, force: true });

  // --replace overwrites after approval.
  answers.company.name = "Replaced";
  const replaced = write(answers, ["--kind", "startup", "--output", `${directory}/startup-input.json`, "--replace"]);
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.equal(JSON.parse(readFileSync(resolve(root, directory, "startup-input.json"), "utf8")).company.name, "Replaced");

  // Every kind maps to an existing input schema.
  const help = spawnSync(process.execPath, [script, "--help"], { encoding: "utf8" });
  assert.match(help.stdout, /Kinds: startup, regional, postgresql/);
  const { KINDS } = await import("../scripts/startup-input-write.mjs");
  for (const entry of Object.values(KINDS)) {
    for (const name of typeof entry === "string" ? [entry] : Object.values(entry)) {
      assert(existsSync(resolve(root, "agent/schemas", name)), name);
    }
  }
  console.log("Startup input writer tests passed.");
} finally {
  rmSync(resolve(root, directory), { recursive: true, force: true });
}
