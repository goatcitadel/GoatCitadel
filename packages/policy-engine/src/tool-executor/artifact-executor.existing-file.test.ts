import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolPolicyConfig } from "@goatcitadel/contracts";
import { describeExistingArtifactFile, executeArtifactTool } from "./artifact-executor.js";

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

  it("suggests no name when the file's own name can't be shown on one line", async () => {
    vi.spyOn(fsPromises, "lstat").mockResolvedValueOnce({} as never);
    expect(
      await describeExistingArtifactFile("documents.create", path.join(createRoot(), "report\n2026.docx")),
    ).toMatch(/Use another name\.$/);
    vi.restoreAllMocks();
  });

  it("leaves no partial file behind when the write fails, so the next try can use the name", async () => {
    const root = createRoot();
    const target = path.join(root, "report.md");
    const create = () =>
      executeArtifactTool("documents.create", { path: target, title: "Weekly", body: "Text." }, createConfig(root));
    const open = fsPromises.open.bind(fsPromises);
    vi.spyOn(fsPromises, "open").mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      await handle.write("partial");
      handle.writeFile = async () => Promise.reject(new Error("ENOSPC: no space left on device"));
      return handle;
    });

    await expect(create()).rejects.toThrow("ENOSPC");
    expect(fs.readdirSync(root)).toEqual([]);
    vi.restoreAllMocks();

    await create();
    expect(fs.readFileSync(target, "utf8")).toContain("Text.");
  });

  it("still creates a document under a new name, folders included", async () => {
    const root = createRoot();
    const target = path.join(root, "notes", "report.md");
    await executeArtifactTool("documents.create", { path: target, title: "Weekly", body: "Text." }, createConfig(root));
    expect(fs.readFileSync(target, "utf8")).toContain("Text.");
  });
});
