import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PromptPackRecord } from "@goatcitadel/contracts";
import { buildSecurityRedTeamEvalPack, SECURITY_RED_TEAM_PACK_FILE } from "./security-eval.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function rootWithPack(content: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "security-eval-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "eval-assets"));
  fs.writeFileSync(path.join(root, "eval-assets", SECURITY_RED_TEAM_PACK_FILE), content);
  return root;
}

describe("defensive security pack status", () => {
  it("says a bundled pack that is present but has no valid tests is invalid, not missing", () => {
    const warnings: string[] = [];
    const pack = buildSecurityRedTeamEvalPack(rootWithPack("no tests here"), [], warnings);
    expect(pack.status).toBe("unavailable");
    expect(warnings.join(" ")).toContain("couldn't be loaded");
    expect(warnings.join(" ")).not.toContain("isn't included");
    expect(pack.blockers.join(" ")).toContain("couldn't be loaded");
  });

  it("says a pack file that can't be read couldn't be read, naming only the error code", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "security-eval-"));
    roots.push(root);
    fs.mkdirSync(path.join(root, "eval-assets", SECURITY_RED_TEAM_PACK_FILE), { recursive: true });
    const warnings: string[] = [];
    buildSecurityRedTeamEvalPack(root, [], warnings);
    expect(warnings.join(" ")).toMatch(/couldn't be read \(E[A-Z]+\)/u);
    expect(warnings.join(" ")).not.toContain("valid tests");
    expect(warnings.join(" ")).not.toContain(root);
  });

  it("does not say there is nothing to run when an imported copy of the pack exists", () => {
    const warnings: string[] = [];
    const imported = {
      packId: "pack-security",
      name: "Defensive Security Evaluation",
      sourceLabel: SECURITY_RED_TEAM_PACK_FILE,
      testCount: 18,
    } as unknown as PromptPackRecord;
    const pack = buildSecurityRedTeamEvalPack(rootWithPack("no tests here"), [imported], warnings);
    expect(pack.status).toBe("imported");
    expect(warnings.join(" ")).not.toContain("no security tests to run");
    expect(warnings.join(" ")).toContain("imported copy");
  });
});
