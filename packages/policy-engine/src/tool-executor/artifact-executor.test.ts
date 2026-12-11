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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "goatcitadel-artifacts-create-"));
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

describe("artifacts.create", () => {
  it("content is written verbatim", async () => {
    const root = createRoot();
    const target = path.join(root, "usability-check.txt");
    const result = await executeArtifactTool(
      "artifacts.create",
      { path: target, title: "usability-check", content: "desktop walk 2026-12-10\n" },
      createConfig(root),
    );
    expect(fs.readFileSync(target, "utf8")).toBe("desktop walk 2026-12-10\n");
    expect(result.bytesWritten).toBe(Buffer.byteLength("desktop walk 2026-12-10\n"));
  });

  it("content never overwrites a file that already exists", async () => {
    const root = createRoot();
    const target = path.join(root, "settings.json");
    fs.writeFileSync(target, '{"keep":true}\n');
    await expect(
      executeArtifactTool("artifacts.create", { path: target, content: "replaced" }, createConfig(root)),
    ).rejects.toThrow(/already exists/);
    expect(fs.readFileSync(target, "utf8")).toBe('{"keep":true}\n');
  });

  it("template path unchanged without content", async () => {
    const root = createRoot();
    const target = path.join(root, "report.md");
    await executeArtifactTool(
      "artifacts.create",
      { path: target, title: "Weekly report", body: "All good." },
      createConfig(root),
    );
    const written = fs.readFileSync(target, "utf8");
    expect(written.startsWith("# Weekly report\n\nTemplate: report\nDate: ")).toBe(true);
    expect(written).toContain("All good.");
  });
});
