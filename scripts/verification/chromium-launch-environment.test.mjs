import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const workflowRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.github/workflows");

/** The workflow-level `env:` block, which every job and step inherits. */
function workflowEnvironment(source) {
  const lines = source.split(/\r?\n/u);
  const start = lines.indexOf("env:");
  if (start === -1) return "";
  const end = lines.findIndex((line, index) => index > start && /^\S/u.test(line));
  return lines.slice(start + 1, end === -1 ? undefined : end).join("\n");
}

test("reads only the workflow-level environment", () => {
  assert.equal(workflowEnvironment('env:\r\n  A: "1"\r\njobs:\r\n  B: "2"\r\n'), '  A: "1"');
  assert.equal(workflowEnvironment('jobs:\n  one:\n    env:\n      A: "1"\n'), "");
});

// Without this, Chromium adds the variable while other threads read the environment, and sometimes crashes (signal 11).
test("every workflow that installs Chromium sets FC_FONTATIONS before it starts", () => {
  const sources = fs
    .readdirSync(workflowRoot)
    .filter((name) => /\.ya?ml$/u.test(name))
    .map((name) => ({ name, source: fs.readFileSync(path.join(workflowRoot, name), "utf8") }))
    .filter(({ source }) => /playwright install\b/u.test(source));
  assert.ok(sources.length > 0, "no workflow installs Chromium");
  const missing = sources.filter(({ source }) => !/^ {2}FC_FONTATIONS: "1"$/mu.test(workflowEnvironment(source)));
  assert.deepEqual(
    missing.map(({ name }) => name),
    [],
  );
});
