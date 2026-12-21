import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { scanUnusedUi } from "./check-mission-control-next-unused.mjs";

const app = "apps/mission-control-next";
const shared = "packages/mission-control-shared";
const core = "packages/threaded-surface-core";

function fixture(t, files) {
  const root = mkdtempSync(path.join(tmpdir(), "mission-control-unused-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries({
    [app + "/index.html"]: '<script type="module" src="/src/main.tsx"></script>',
    [app + "/testbench.html"]: '<script src="/src/__testbench__/main.tsx"></script>',
    [app + "/chat-demo.html"]: '<script src="/src/__demo__/chat.tsx"></script>',
    [app + "/src/main.tsx"]: "",
    [app + "/src/__testbench__/main.tsx"]: "",
    [app + "/src/__demo__/chat.tsx"]: "",
    [shared + "/package.json"]: JSON.stringify({
      name: "@goatcitadel/mission-control-shared",
      exports: { ".": "./dist/index.js", "./components/*": { default: "./dist/components/*.js" } },
    }),
    [shared + "/src/index.ts"]: "",
    [core + "/package.json"]: JSON.stringify({
      name: "@goatcitadel/threaded-surface-core",
      exports: { ".": "./dist/index.js", "./work-trust": { default: "./dist/chat/work-trust.js" } },
    }),
    [core + "/src/index.ts"]: "",
    [core + "/src/chat/work-trust.ts"]: "",
    ...files,
  })) {
    if (text === null) continue;
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  return scanUnusedUi(root);
}

test("follows aliases, lazy routes, type references, exports and side effects from all UI entry points", (t) => {
  const result = fixture(t, {
    [app + "/src/main.tsx"]: 'void import("@next/route"); import "./init.js";',
    [app + "/src/init.ts"]: 'import type { Model } from "./model";',
    [app + "/src/model.ts"]: 'export type Model = import("./id").Id;',
    [app + "/src/id.ts"]: "export type Id = string;",
    [app + "/src/route/index.tsx"]: 'export * from "@goatcitadel/mission-control-shared/components/Card";',
    [app + "/src/__demo__/chat.tsx"]: 'import "../demo.js"; import "./sample.mp3?url";',
    [app + "/src/__demo__/sample.mp3"]: "",
    [app + "/src/demo.js"]: 'import "./helper";',
    [app + "/src/helper.ts"]: "",
    [app + "/src/__testbench__/main.tsx"]: 'import "../bench";',
    [app + "/src/bench.ts"]: "",
    [shared + "/src/components/Card.tsx"]: "",
    [shared + "/src/components/Spare.tsx"]: "",
    [core + "/src/chat/work-trust.ts"]: 'export * from "./helpers.js";',
    [core + "/src/chat/helpers.ts"]: "",
  });
  assert.deepEqual(result, {
    problems: [],
    candidates: [{ file: shared + "/src/components/Spare.tsx", reason: "unreferenced" }],
  });
});

test("separates test-only dependencies from disconnected cycles and ignores declarations", (t) => {
  const result = fixture(t, {
    [app + "/src/route.test.tsx"]: 'import "./test/helper"; void import(testModule);',
    [app + "/src/test/helper.ts"]: 'import "../route";',
    [app + "/src/route.tsx"]: "",
    [app + "/src/a.ts"]: 'import "./b";',
    [app + "/src/b.ts"]: 'import "./a";',
    [app + "/src/vite-env.d.ts"]: "",
    [app + "/src/route.test-data.ts"]: "",
  });
  assert.deepEqual(result, {
    problems: [],
    candidates: [
      { file: app + "/src/a.ts", reason: "unreferenced" },
      { file: app + "/src/b.ts", reason: "unreferenced" },
      { file: app + "/src/route.tsx", reason: "test-only" },
    ],
  });
});

test("withholds candidates when an application entry or explicit export goes missing", (t) => {
  const result = fixture(t, {
    [app + "/src/main.tsx"]: null,
    [core + "/src/chat/work-trust.ts"]: null,
    [app + "/src/orphan.ts"]: "",
  });
  assert.equal(result.problems.length, 2);
  assert.deepEqual(result.candidates, []);
});

test("withholds candidates for computed lazy imports or unresolved glob imports", (t) => {
  const result = fixture(t, {
    [app + "/src/main.tsx"]: "void import(routeName);",
    [app + "/src/__testbench__/main.tsx"]: 'import.meta.glob("./*.tsx");',
    [app + "/src/orphan.tsx"]: "",
  });
  assert.equal(result.problems.length, 2);
  assert.deepEqual(result.candidates, []);
});

test("reports a missing HTML root or unresolved route without guessing unused files", (t) => {
  for (const files of [{ [app + "/index.html"]: null }, { [app + "/src/main.tsx"]: 'void import("@next/missing");' }]) {
    const result = fixture(t, { ...files, [app + "/src/orphan.ts"]: "" });
    assert.equal(result.problems.length, 1);
    assert.deepEqual(result.candidates, []);
  }
});
