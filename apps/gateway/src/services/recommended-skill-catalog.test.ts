import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseRecommendedSkillCatalog, readRecommendedSkillCatalog } from "./recommended-skill-catalog.js";

const shippedPackRoot = fileURLToPath(new URL("../../../../skills/import-packs", import.meta.url));

describe("Recommended skill catalog", () => {
  it("retains Appendix A order with Trello as a native connector", async () => {
    const packIds = [
      "one-three-one-rule",
      "decision-questionnaire",
      "creative-ideation",
      "simple-english",
      "excalidraw",
      "concept-diagrams",
      "architecture-diagram",
      "humanizer",
      "code-wiki",
      "pr-lens",
      "ast-grep",
      "node-inspect-debugger",
      "python-debugpy",
      "rest-graphql-debug",
      "spike",
      "adversarial-ux-test",
      "docker-management",
      "fastmcp",
      "rss-feeds",
      "arxiv",
      "domain-intel",
      "meeting-action-items",
      "document-to-action-items",
      "weekly-review-planning",
      "maps",
      "excel-author",
      "weather",
    ];
    expect(await readRecommendedSkillCatalog(shippedPackRoot)).toEqual([
      ...packIds.map((packId) => ({ kind: "pack", packId })),
      { kind: "connector", catalogId: "productivity.trello" },
    ]);
  });

  it.each([
    [
      "duplicate pack",
      {
        entries: [
          { kind: "pack", packId: "maps" },
          { kind: "pack", packId: "maps" },
        ],
      },
    ],
    ["duplicate connector", { entries: Array(2).fill({ kind: "connector", catalogId: "productivity.trello" }) }],
    ["unknown pack", { entries: [{ kind: "pack", packId: "trello" }] }],
    ["path traversal", { entries: [{ kind: "pack", packId: "../maps" }] }],
    ["non-native connector", { entries: [{ kind: "connector", catalogId: "automation.gmail" }] }],
    ["entry with a path", { entries: [{ kind: "pack", packId: "maps", path: "/maps" }] }],
    ["entry with a custom order", { entries: [{ kind: "pack", packId: "maps", order: 28 }] }],
    ["invalid root", []],
    ["empty catalog", { entries: [] }],
  ])("rejects %s", (_name, value) => {
    expect(() => parseRecommendedSkillCatalog(value)).toThrow("Invalid recommended skill catalog");
  });

  it("refuses oversized and invalid JSON on disk", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "goat-recommended-skills-"));
    try {
      const filename = path.join(root, "recommended.json");
      await writeFile(filename, " ".repeat(32 * 1024));
      await expect(readRecommendedSkillCatalog(root)).rejects.toThrow("Recommended skill catalog is too large");
      await writeFile(filename, "{");
      await expect(readRecommendedSkillCatalog(root)).rejects.toThrow("Invalid recommended skill catalog");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
