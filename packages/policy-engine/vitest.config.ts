import { defineConfig } from "vitest/config";
import { resolveLocalTestMaxWorkers, restoredTestExclude } from "../../vitest.shared";

// Keep the real browser suites out of each other's launch windows, including when CI sets --maxWorkers.
// Each file runs exactly once and all other suites retain the normal worker pool.
const browserSuites = [
  "src/errand-browser/computer-actions.test.ts",
  "src/errand-browser/errand-browser.test.ts",
  "src/errand-browser/errand-overlay.test.ts",
];

export default defineConfig({
  test: {
    maxWorkers: resolveLocalTestMaxWorkers(),
    exclude: restoredTestExclude,
    projects: [
      ...browserSuites.map((file, index) => ({
        extends: true as const,
        test: { name: file.split("/").at(-1), include: [file], sequence: { groupOrder: index } },
      })),
      {
        extends: true,
        test: { name: "policy", exclude: browserSuites, sequence: { groupOrder: browserSuites.length } },
      },
    ],
  },
});
