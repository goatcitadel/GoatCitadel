import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { describeFailedScenarios, listFailedTests } from "./failed-tests.mjs";

const VITEST_OUTPUT = `
⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯

\u001b[31m\u001b[1m\u001b[7m FAIL \u001b[27m\u001b[22m\u001b[39m src/suite.test.ts\u001b[2m [ src/suite.test.ts ]\u001b[22m
Error: the file can't load

⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  src/fail.test.ts > a group > fails plainly
AssertionError: expected 1 to be 2 // Object.is equality
 FAIL  src/fail.test.ts > a group > is slow
Error: Test timed out in 15000ms.
If this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".

⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯

This error originated in "src/unhandled.test.ts" test file. It doesn't mean the error was thrown inside the file itself.
ERROR: Coverage for lines (79.9%) does not meet global threshold (80%)
`;

const NODE_TAP_OUTPUT = `TAP version 13
# Subtest: a group
    # Subtest: fails plainly
    not ok 1 - fails plainly
      ---
      location: 'C:\\\\repo\\\\src\\\\zz.test.mjs:4:3'
      failureType: 'testCodeFailure'
      ...
    ok 2 - passes
    not ok 3 - is planned # TODO
      ---
      failureType: 'testCodeFailure'
      ...
not ok 1 - a group
  ---
  location: 'C:\\\\repo\\\\src\\\\zz.test.mjs:3:1'
  failureType: 'subtestsFailed'
  ...
not ok 2 - is slow
  ---
  location: '/repo/src/zz.test.mjs:8:1'
  failureType: 'testTimeoutFailure'
  ...
`;

test("names each failed Vitest test once, with a time limit it ran into", () => {
  assert.deepEqual(listFailedTests(VITEST_OUTPUT), [
    "src/suite.test.ts",
    "src/fail.test.ts > a group > fails plainly",
    "src/fail.test.ts > a group > is slow (Test timed out in 15000ms.)",
    "src/unhandled.test.ts (an error outside its tests)",
    "Coverage for lines (79.9%) does not meet global threshold (80%)",
  ]);
  const twice = "packages/skills test:coverage:  FAIL  src/a.test.ts > one\n FAIL  src/a.test.ts > one\n";
  assert.deepEqual(listFailedTests(twice), ["src/a.test.ts > one"]);
});

test("names each failed test of Node's own runner with its place, not its groups or planned tests", () => {
  assert.deepEqual(listFailedTests(NODE_TAP_OUTPUT), [
    "fails plainly (zz.test.mjs:4:3)",
    "is slow (zz.test.mjs:8:1, testTimeoutFailure)",
  ]);
  assert.deepEqual(
    listFailedTests("▶ a group\n  ✖ fails plainly (1.34ms)\n✖ failing tests:\n✖ fails plainly (1.34ms)\n"),
    ["fails plainly"],
  );
});

test("says which failed checks named no test, and passes every line through the redactor", async () => {
  const artifactRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gc-failed-tests-"));
  try {
    const names = Array.from({ length: 45 }, (_, index) => ` FAIL  src/many.test.ts > case ${index + 1}`).join("\n");
    await fs.writeFile(path.join(artifactRoot, "shard1.stderr.log"), names);
    await fs.writeFile(path.join(artifactRoot, "types.stdout.log"), "error TS2322: secret-value\n");
    const lines = await describeFailedScenarios(
      artifactRoot,
      [
        { id: "fast.test.gateway.shard1", status: "failed", artifacts: { logs: ["shard1.stderr.log", "gone.log"] } },
        { id: "fast.typecheck", status: "failed", artifacts: { logs: ["types.stdout.log"] } },
        { id: "fast.docs", status: "passed", artifacts: { logs: ["shard1.stderr.log"] } },
        { id: "fast.build", status: "failed" },
      ],
      { redact: async (text) => text.replaceAll("case 2", "[REDACTED]") },
    );
    assert.equal(lines[0], "Failed: fast.test.gateway.shard1");
    assert.equal(lines[1], "  src/many.test.ts > case 1");
    assert.equal(lines[2], "  src/many.test.ts > [REDACTED]");
    assert.equal(lines[41], "  … and 5 more in shard1.stderr.log, gone.log");
    assert.equal(lines[42], "Failed: fast.typecheck (its log names no test: types.stdout.log)");
    assert.equal(lines[43], "Failed: fast.build (it left no log)");
    assert.equal(lines.length, 44);
  } finally {
    await fs.rm(artifactRoot, { recursive: true, force: true });
  }
});

test("hides a secret from the environment before it shortens a long name", async (t) => {
  const password = "correct horse battery st";
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "goat-failed-tests-"));
  process.env.ZZ_FAILED_TESTS_PASSWORD = password;
  t.after(async () => {
    delete process.env.ZZ_FAILED_TESTS_PASSWORD;
    await fs.rm(root, { recursive: true, force: true });
  });
  // The name is cut inside the password, so a redactor that only sees the start would not know it.
  const start = `src/a.test.ts > ${"x".repeat(262)}`;
  await fs.writeFile(path.join(root, "a.log"), ` FAIL  ${start}${password} and more\n`);
  const [, line] = await describeFailedScenarios(root, [{ id: "a", status: "failed", artifacts: { logs: ["a.log"] } }]);
  assert.ok(!line.includes("correct"), line);
  assert.ok(line.length < 320, String(line.length));
});
