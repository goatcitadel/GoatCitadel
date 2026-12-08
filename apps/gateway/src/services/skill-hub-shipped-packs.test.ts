import { createSkillImportSettings } from "./skill-import-settings.test-support.js";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SHIPPED_SKILL_PACKS } from "@goatcitadel/contracts";
import { Storage, createSqliteAsyncStorage } from "@goatcitadel/storage";
import { NodeSkillHubArtifactFilesystem, SkillHubArtifactStore } from "./skill-hub-artifact-store.js";
import {
  NodeSkillHubWindowsSecurity,
  PowerShellSkillHubWindowsSecurityProtocol,
} from "./skill-hub-windows-security.js";
import { SkillHubReviewService } from "./skill-hub-review-service.js";
import { SkillImportService } from "./skill-import-service.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const packRoot = process.env.GOATCITADEL_TEST_SHIPPED_PACK_ROOT ?? path.join(repoRoot, "skills", "import-packs");

const LEGACY_PACK_IDS = ["github-cli", "himalaya"];
const F13_PACK_IDS = [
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
const EXPECTED_PACK_IDS = [...LEGACY_PACK_IDS, ...F13_PACK_IDS].sort();

let rootDir: string;
let storage: Storage;
let windowsSecurity: PowerShellSkillHubWindowsSecurityProtocol | undefined;
let service: SkillHubReviewService;

beforeAll(async () => {
  rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "gc-skill-packs-"));
  storage = new Storage({
    dbPath: path.join(rootDir, "gateway.sqlite"),
    transcriptsDir: path.join(rootDir, "transcripts"),
    auditDir: path.join(rootDir, "audit"),
  });
  windowsSecurity =
    process.platform === "win32"
      ? new PowerShellSkillHubWindowsSecurityProtocol({ idleShutdownMs: Number.POSITIVE_INFINITY })
      : undefined;
  service = new SkillHubReviewService({
    storage: createSqliteAsyncStorage(storage),
    artifactStore: new SkillHubArtifactStore(path.join(rootDir, "artifacts"), {
      filesystem: new NodeSkillHubArtifactFilesystem(
        windowsSecurity ? { windowsSecurity: new NodeSkillHubWindowsSecurity(windowsSecurity) } : {},
      ),
    }),
    skillImport: new SkillImportService(repoRoot, createSkillImportSettings()),
    shippedSkillPackRoot: packRoot,
  });
}, 180_000); // One full SQLite migration replay.

afterAll(async () => {
  windowsSecurity?.dispose();
  storage?.close();
  await fs.rm(rootDir, { recursive: true, force: true });
});

describe("shipped skill packs", { timeout: 120_000 }, () => {
  it("ships one directory with a SKILL.md, licence and provenance note for every listed pack", async () => {
    const directories = (await fs.readdir(packRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(SHIPPED_SKILL_PACKS.map((pack) => pack.packId).sort()).toEqual(EXPECTED_PACK_IDS);
    expect(directories).toEqual(EXPECTED_PACK_IDS);
    for (const pack of SHIPPED_SKILL_PACKS) {
      for (const file of ["SKILL.md", "LICENSE", "UPSTREAM.md"]) {
        await expect(fs.stat(path.join(packRoot, pack.packId, file))).resolves.toBeTruthy();
      }
    }
  });

  it.each(F13_PACK_IDS)("%s identifies and hashes every shipped file in its pack", async (packId) => {
    const packDir = path.join(packRoot, packId);
    const files = await fs.readdir(packDir, { withFileTypes: true });
    for (const file of files) {
      expect(file.isFile(), file.name).toBe(true);
      expect(file.name).toMatch(/^(?:[a-zA-Z0-9_-]+\.md|(?:LICENSE|NOTICE)(?:\.txt)?)$/u);
    }
    const skill = await fs.readFile(path.join(packDir, "SKILL.md"), "utf8");
    expect(skill.split(/\r?\n/u).slice(0, 2)).toEqual(["---", `name: ${packId}`]);
    const provenance = await fs.readFile(path.join(packDir, "UPSTREAM.md"), "utf8");
    expect(provenance).toMatch(/Upstream commit: `[a-f0-9]{40}`/u);
    expect(provenance).toMatch(/License: (?:MIT|Apache-2\.0)/u);
    expect(provenance).toMatch(/## Original source SHA-256\r?\n[\s\S]+?`[a-f0-9]{64}`/u);
    const shipped = provenance.split("## Shipped files SHA-256")[1] ?? "";
    const hashes = [...shipped.matchAll(/^\| `([a-zA-Z0-9_.-]+)` \| `([a-f0-9]{64})` \|$/gmu)];
    expect(hashes.map(([, name]) => name).sort()).toEqual(
      files
        .filter((file) => file.name !== "UPSTREAM.md")
        .map((file) => file.name)
        .sort(),
    );
    for (const [, name, digest] of hashes) {
      const bytes = await fs.readFile(path.join(packDir, name!));
      expect(createHash("sha256").update(bytes).digest("hex"), name).toBe(digest);
    }
  });

  it.each(SHIPPED_SKILL_PACKS.filter((pack) => pack.packId !== "humanizer").map((pack) => [pack.packId] as const))(
    "%s passes production Skill Hub review as an inactive candidate",
    async (packId) => {
      const reviewed = await service.reviewSource({
        workspaceId: "workspace-1",
        packId,
        idempotencyKey: `pack-review-${packId}`,
        actorId: "operator:alice",
      });
      expect(reviewed.snapshot).toMatchObject({
        operation: "review",
        sourceType: "local_path",
        sourceRef: path.join(path.resolve(packRoot), packId),
        trustDisposition: "candidate",
        blockerCodes: [],
      });
      // The SKILL.md name the operator resolves the approved skill id from; the pack folder's key ends in a hash.
      expect(reviewed.snapshot.provenance).toMatchObject({ skillName: packId });
      expect(reviewed.snapshot.permissionEnvelope).toMatchObject({
        scripts: [],
        ...(LEGACY_PACK_IDS.includes(packId) ? { toolIds: expect.arrayContaining(["tool:shell.exec"]) } : {}),
      });
    },
  );

  it("keeps Humanizer blocked under the existing copy-editing review policy", async () => {
    const reviewed = await service.reviewSource({
      workspaceId: "workspace-1",
      packId: "humanizer",
      idempotencyKey: "pack-review-humanizer",
      actorId: "operator:alice",
    });
    expect(reviewed.snapshot).toMatchObject({
      operation: "review",
      trustDisposition: "blocked",
      blockerCodes: ["CONDITIONAL_REVIEW_REQUIRED"],
      provenance: { skillName: "humanizer" },
      permissionEnvelope: { toolIds: [], scripts: [] },
    });
  });

  it("rejects unknown packs, mixed sources and a Gateway without a pack root", async () => {
    await expect(
      service.reviewSource({ workspaceId: "w", packId: "../bundled", idempotencyKey: "k1", actorId: "operator:alice" }),
    ).rejects.toThrow("Unknown shipped skill pack.");
    await expect(
      service.reviewSource({ workspaceId: "w", packId: "gog", idempotencyKey: "k0", actorId: "operator:alice" }),
    ).rejects.toThrow("Unknown shipped skill pack.");
    await expect(
      service.reviewSource({
        workspaceId: "w",
        packId: "himalaya",
        sourceRef: "https://github.com/example/skill",
        idempotencyKey: "k2",
        actorId: "operator:alice",
      }),
    ).rejects.toThrow("not both");
    await expect(
      service.reviewSource({ workspaceId: "w", packId: "trello", idempotencyKey: "k4", actorId: "operator:alice" }),
    ).rejects.toThrow("Unknown shipped skill pack.");
    const withoutRoot = new SkillHubReviewService({
      storage: createSqliteAsyncStorage(storage),
      artifactStore: new SkillHubArtifactStore(path.join(rootDir, "artifacts-2")),
      skillImport: { withMaterializedValidation: async () => Promise.reject(new Error("unreachable")) },
    });
    await expect(
      withoutRoot.reviewSource({
        workspaceId: "w",
        packId: "himalaya",
        idempotencyKey: "k3",
        actorId: "operator:alice",
      }),
    ).rejects.toThrow("not available in this Gateway");
  });
});
