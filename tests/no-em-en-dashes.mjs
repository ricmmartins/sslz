// Fails if an em dash or en dash (the characters, or their HTML entities) appears in a tracked text file. Use a colon,
// comma, period or parentheses instead, or "to" for a range (5 to 50). Arrows and hyphens are fine.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// The vendored humanizer skill teaches this rule, so its "before" example has to show the dash.
const EXCLUDED = [".github/skills/humanizer/"];
const DASH = /[\u2013\u2014]|&[mn]dash;|&#821[12];|&#x201[34];/i;

const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
  .split("\0")
  .filter((path) => path && !EXCLUDED.some((prefix) => path.startsWith(prefix)));
const found = [];
for (const path of files) {
  let bytes;
  try {
    bytes = readFileSync(join(root, path));
  } catch {
    continue; // listed but deleted in the working tree
  }
  if (bytes.subarray(0, 8000).includes(0)) continue; // binary
  bytes
    .toString("utf8")
    .split("\n")
    .forEach((line, index) => {
      if (DASH.test(line)) found.push(`${path}:${index + 1}: ${line.trim().slice(0, 120)}`);
    });
}
assert.deepEqual(found, [], `Em or en dashes in tracked text files:\n${found.join("\n")}`);

// The pattern itself: the characters and the entities fail; hyphens, arrows and the minus entity pass.
const entity = (name) => `&${name};`; // built here, so this file has no literal entity
for (const text of ["a \u2014 b", "5\u201350", entity("mdash"), entity("ndash"), entity("#8212"), entity("#x2013")]) assert.match(text, DASH);
for (const text of ["a - b", "a -> b", "a \u2192 b", entity("minus"), "pre-seed"]) assert.doesNotMatch(text, DASH);
console.log(`No em or en dashes in ${files.length} tracked files.`);
