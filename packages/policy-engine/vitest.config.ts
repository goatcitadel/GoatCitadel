import { defineConfig } from "vitest/config";
import { resolveLocalTestMaxWorkers, restoredTestExclude } from "../../vitest.shared";

// Keep the real browser suites out of each other's launch windows, including when CI sets --maxWorkers.
// Each file runs exactly once and all other suites retain the normal worker pool.
const browserSuites = [
  "src/browser-tools-fetched-page.test.ts",
  "src/errand-browser/computer-actions.test.ts",
  "src/errand-browser/errand-browser.test.ts",
  "src/errand-browser/errand-overlay.test.ts",
];

// Prime Storage's validated schema for real on-disk fixtures before their existing
// setup hooks. Each fixture retains its own database, audit and transcript directory.
const sqliteSuites = [
  "src/engine.chat-work.test.ts",
  "src/engine.code-mode-request.test.ts",
  "src/engine.matrix-grant-hosts.test.ts",
  "src/engine.ntfy-grant-hosts.test.ts",
  "src/engine.obsidian-tools.security.test.ts",
  "src/firecrawl-endpoint.test.ts",
  "src/mcp-named-policy.test.ts",
  "src/mesh-named-policy.test.ts",
  "src/native-runtime-admission.test.ts",
  "src/own-delivery.test.ts",
  "src/tool-group-policy.test.ts",
];

export default defineConfig({
  test: {
    maxWorkers: resolveLocalTestMaxWorkers(),
    exclude: restoredTestExclude,
    projects: [
      ...browserSuites.map((file, index) => ({
        extends: true as const,
        test: {
          name: file.split("/").at(-1),
          include: [file],
          sequence: { groupOrder: index },
          // Windows can take tens of seconds to release a Chromium profile.
          // Keep teardown bounded but let its named cleanup step fail first.
          ...(process.platform === "win32" && /\/(computer-actions|errand-browser)\.test\.ts$/u.test(file)
            ? { testTimeout: 30_000, hookTimeout: 95_000 }
            : {}),
        },
      })),
      {
        extends: true,
        test: {
          name: "policy-sqlite",
          include: sqliteSuites,
          sequence: { groupOrder: browserSuites.length },
          env: { GOATCITADEL_SQLITE_SCHEMA_TEMPLATE: process.env.GOATCITADEL_SQLITE_SCHEMA_TEMPLATE ?? "1" },
          setupFiles: ["./vitest.sqlite-setup.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "policy",
          exclude: [...browserSuites, ...sqliteSuites],
          sequence: { groupOrder: browserSuites.length },
        },
      },
    ],
  },
});
