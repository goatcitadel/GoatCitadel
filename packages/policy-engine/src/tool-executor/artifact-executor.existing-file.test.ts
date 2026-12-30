import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolPolicyConfig } from "@goatcitadel/contracts";
import { executeArtifactTool } from "./artifact-executor.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function createRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel-existing-file-"));
  roots.push(root);
  return root;
}

function createConfig(root: string): ToolPolicyConfig {
  return {
    profiles: { danger: ["*"] },
    tools: { profile: "danger", allow: [], deny: [] },
    agents: {},
    sandbox: {
      writeJailRoots: [root],
      readOnlyRoots: [root],
      networkAllowlist: [],
      riskyShellPatterns: [],
      requireApprovalForRiskyShell: true,
    },
  };
}

describe("creating a file that already exists", () => {
  it.each([
    ["artifacts.create", "report.md", { title: "Weekly", body: "New text." }],
    ["documents.create", "report.md", { title: "Weekly", body: "New text." }],
    ["documents.create", "report.docx", { title: "Weekly", body: "New text." }],
    [
      "presentations.create",
      "deck.pptx",
      { title: "Weekly results", slides: [{ title: "Results", bullets: ["Sales grew this week"] }] },
    ],
  ])("%s keeps the existing %s and names a free file name", async (tool, name, args) => {
    const root = createRoot();
    const target = path.join(root, name);
    const { name: stem, ext } = path.parse(name);
    fs.writeFileSync(target, "original");
    fs.writeFileSync(path.join(root, `${stem}-2${ext}`), "second");

    await expect(executeArtifactTool(tool, { path: target, ...args }, createConfig(root))).rejects.toThrow(
      `${name} already exists; ${tool} only makes new files. Nothing was written. Use another name, such as ${stem}-3${ext}.`,
    );

    expect(fs.readFileSync(target, "utf8")).toBe("original");
    expect(fs.readdirSync(root).sort()).toEqual([name, `${stem}-2${ext}`].sort());
  });

  it("suggests no name when every one it checked is taken", async () => {
    const root = createRoot();
    const target = path.join(root, "report.md");
    fs.writeFileSync(target, "original");
    for (let suffix = 2; suffix <= 1000; suffix += 1) fs.writeFileSync(path.join(root, `report-${suffix}.md`), "");
    await expect(
      executeArtifactTool("documents.create", { path: target, title: "Weekly", body: "Text." }, createConfig(root)),
    ).rejects.toThrow(/Use another name\.$/);
  });

  it("still creates a document under a new name, folders included", async () => {
    const root = createRoot();
    const target = path.join(root, "notes", "report.md");
    await executeArtifactTool("documents.create", { path: target, title: "Weekly", body: "Text." }, createConfig(root));
    expect(fs.readFileSync(target, "utf8")).toContain("Text.");
  });
});
