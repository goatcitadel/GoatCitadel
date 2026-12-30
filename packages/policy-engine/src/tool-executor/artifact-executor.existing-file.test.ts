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

  it("still says that the name is taken when a longer one can't be checked", async () => {
    const name = `${"a".repeat(252)}.md`;
    vi.spyOn(fsPromises, "lstat")
      .mockResolvedValueOnce({} as never)
      .mockRejectedValueOnce(Object.assign(new Error("name too long"), { code: "ENAMETOOLONG" }));
    expect(await describeExistingArtifactFile("documents.create", path.join(createRoot(), name))).toBe(
      `${name} already exists; documents.create only makes new files. Nothing was written. Use another name.`,
    );
    vi.restoreAllMocks();
  });

  describe("while the file is being written", () => {
    afterEach(() => vi.restoreAllMocks());

    const create = (root: string) =>
      executeArtifactTool(
        "documents.create",
        { path: path.join(root, "report.md"), title: "Weekly", body: "Text." },
        createConfig(root),
      );
    /** Writes only part of the file, runs `meanwhile`, then fails like a full disk. */
    const failHalfway = (meanwhile: () => void = () => undefined) =>
      vi.spyOn(fsPromises, "writeFile").mockImplementationOnce(async (file) => {
        fs.writeFileSync(file as string, "partial");
        meanwhile();
        throw new Error("ENOSPC: no space left on device");
      });

    it("leaves no partial file behind when the write fails, so the next try can use the name", async () => {
      const root = createRoot();
      failHalfway();
      await expect(create(root)).rejects.toThrow("ENOSPC");
      expect(fs.readdirSync(root)).toEqual([]);

      await create(root);
      expect(fs.readdirSync(root)).toEqual(["report.md"]);
      expect(fs.readFileSync(path.join(root, "report.md"), "utf8")).toContain("Text.");
    });

    it("keeps a file that someone else made there before the write failed", async () => {
      const root = createRoot();
      failHalfway(() => fs.writeFileSync(path.join(root, "report.md"), "theirs"));
      await expect(create(root)).rejects.toThrow("ENOSPC");
      expect(fs.readdirSync(root)).toEqual(["report.md"]);
      expect(fs.readFileSync(path.join(root, "report.md"), "utf8")).toBe("theirs");
    });

    it.each(["with", "without"])("keeps one that was made there meanwhile, on a drive %s hard links", async (links) => {
      const root = createRoot();
      const link = fsPromises.link.bind(fsPromises);
      vi.spyOn(fsPromises, "link").mockImplementationOnce(async (from, to) => {
        fs.writeFileSync(to as string, "theirs");
        if (links === "without") throw Object.assign(new Error("not supported"), { code: "ENOTSUP" });
        await link(from, to);
      });
      await expect(create(root)).rejects.toThrow("Use another name, such as report-2.md.");
      expect(fs.readdirSync(root)).toEqual(["report.md"]);
      expect(fs.readFileSync(path.join(root, "report.md"), "utf8")).toBe("theirs");
    });

    it("reports a failed copy on a drive without hard links and leaves nothing behind", async () => {
      const root = createRoot();
      vi.spyOn(fsPromises, "link").mockRejectedValueOnce(Object.assign(new Error("not supported"), { code: "EPERM" }));
      vi.spyOn(fsPromises, "copyFile").mockRejectedValueOnce(new Error("ENOSPC: no space left on device"));
      await expect(create(root)).rejects.toThrow("ENOSPC");
      expect(fs.readdirSync(root)).toEqual([]);
    });

    it("still makes the file on a drive without hard links", async () => {
      const root = createRoot();
      vi.spyOn(fsPromises, "link").mockRejectedValueOnce(Object.assign(new Error("not supported"), { code: "EPERM" }));
      await create(root);
      expect(fs.readdirSync(root)).toEqual(["report.md"]);
      expect(fs.readFileSync(path.join(root, "report.md"), "utf8")).toContain("Text.");
    });
  });

  it("still creates a document under a new name, folders included", async () => {
    const root = createRoot();
    const target = path.join(root, "notes", "report.md");
    await executeArtifactTool("documents.create", { path: target, title: "Weekly", body: "Text." }, createConfig(root));
    expect(fs.readFileSync(target, "utf8")).toContain("Text.");
  });
});
