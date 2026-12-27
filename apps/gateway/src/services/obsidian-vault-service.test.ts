import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AsyncStorage, Storage } from "@goatcitadel/storage";
import {
  MIGRATED_STORAGE_WARMUP_TIMEOUT_MS,
  TempMigratedStorages,
  warmMigratedStorage,
} from "./migrated-storage.test-support.js";
import { linkFolder, readText, TempVaults, writeNotes } from "./obsidian-vault-test-fixtures.js";
import { ObsidianVaultService } from "./obsidian-vault-service.js";

const NOTHING_SET_UP = "No Obsidian vault is set up. Add one under Capabilities › Connectors.";
const SWITCHED_OFF = "The Obsidian connection is off. Switch it on under Capabilities › Connectors.";
const READ_ONLY =
  "GoatCitadel may only read this vault. To let it add to notes, change the Obsidian connection under Capabilities › Connectors.";

const vaults = new TempVaults();
const storages = new TempMigratedStorages();

beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);

afterEach(async () => {
  storages.cleanup();
  await vaults.removeAll();
});

function openService(): { service: ObsidianVaultService; storage: Storage } {
  const storage = storages.open();
  return { service: new ObsidianVaultService(storage as unknown as AsyncStorage), storage };
}

function createVault(): Promise<string> {
  return vaults.create({
    "Alpha.md": "Alpha note about release readiness and gateway diagnostics.",
    "Tasks/Release Plan.md": "The release plan mentions Alpha, task coordination, and evidence.",
    "Tasks/Ignored.txt": "Alpha",
  });
}

describe("ObsidianVaultService settings", () => {
  it("keeps the API's settings in the Obsidian connection", async () => {
    const vaultPath = await createVault();
    const { service, storage } = openService();
    await expect(service.getConfig()).resolves.toEqual({
      enabled: false,
      vaultPath: "",
      mode: "read_append",
      allowedSubpaths: [],
    });

    const updated = await service.updateConfig({
      enabled: true,
      vaultPath: `  ${vaultPath}  `,
      mode: "read_only",
      allowedSubpaths: [" /Tasks/ ", "Tasks"],
    });

    expect(updated).toEqual({ enabled: true, vaultPath, mode: "read_only", allowedSubpaths: ["Tasks"] });
    const [connection, ...others] = storage.integrationConnections.list("productivity");
    expect(others).toEqual([]);
    expect(connection).toMatchObject({
      catalogId: "productivity.obsidian",
      label: "Obsidian",
      enabled: true,
      config: { vaultPath, allowedFolders: "Tasks", allowAdding: false },
    });

    // What a patch leaves out stays as it is, and no folders at all means the whole vault.
    await expect(service.updateConfig({ mode: "read_append" })).resolves.toMatchObject({
      enabled: true,
      vaultPath,
      allowedSubpaths: ["Tasks"],
    });
    await expect(service.updateConfig({ allowedSubpaths: [] })).resolves.toMatchObject({ allowedSubpaths: [] });
    expect(storage.integrationConnections.list("productivity")).toHaveLength(1);
  });

  it("shows and changes what was set up in the app", async () => {
    const vaultPath = await createVault();
    const { service, storage } = openService();
    const added = storage.integrationConnections.create({
      catalogId: "productivity.obsidian",
      kind: "productivity",
      key: "obsidian",
      label: "My notes",
      enabled: true,
      config: { vaultPath, allowedFolders: "Tasks\n", allowAdding: true },
    });
    await expect(service.getConfig()).resolves.toEqual({
      enabled: true,
      vaultPath,
      mode: "read_append",
      allowedSubpaths: ["Tasks"],
    });

    await service.updateConfig({ enabled: false });
    expect(storage.integrationConnections.get(added.connectionId)).toMatchObject({ label: "My notes", enabled: false });
    storage.integrationConnections.update(added.connectionId, { enabled: true, status: "paused" });
    await expect(service.getConfig()).resolves.toMatchObject({ enabled: false });
    await expect(service.updateConfig({ enabled: true })).resolves.toMatchObject({ enabled: true });
  });

  it("refuses a folder that can't work and keeps what was there", async () => {
    const vaultPath = await createVault();
    const { service } = openService();
    await service.updateConfig({ enabled: true, vaultPath });

    await expect(service.updateConfig({ vaultPath: path.join(vaultPath, "Alpha.md") })).rejects.toThrow(
      "is a file. Enter the folder that holds your notes.",
    );
    await expect(service.updateConfig({ allowedSubpaths: ["../escape"] })).rejects.toThrow(
      "“../escape” is outside this vault.",
    );
    await expect(service.getConfig()).resolves.toMatchObject({ vaultPath, allowedSubpaths: [] });
  });

  it("keeps working for someone who set it up through the API before", async () => {
    const vaultPath = await createVault();
    await writeNotes(vaultPath, { "GoatCitadel/Diary.md": "Planted garlic" });
    const { service, storage } = openService();
    storage.systemSettings.set("obsidian_integration_v1", {
      enabled: true,
      vaultPath,
      mode: "read_only",
      allowedSubpaths: ["GoatCitadel", "GoatCitadel/Inbox"],
    });

    const [config, found] = await Promise.all([service.getConfig(), service.searchNotes("garlic")]);

    expect(config).toEqual({ enabled: true, vaultPath, mode: "read_only", allowedSubpaths: ["GoatCitadel"] });
    expect(found).toMatchObject([{ relativePath: "GoatCitadel/Diary.md" }]);
    expect(storage.integrationConnections.list("productivity")).toHaveLength(1);
  });

  it("tries again when the old settings couldn't be moved the first time", async () => {
    const vaultPath = await createVault();
    const { service, storage } = openService();
    storage.systemSettings.set("obsidian_integration_v1", { enabled: true, vaultPath, mode: "read_append" });
    vi.spyOn(storage.integrationConnections, "create").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    await expect(service.carryOverApiSettings()).resolves.toBeUndefined();
    expect(storage.integrationConnections.list("productivity")).toEqual([]);
    await expect(service.getConfig()).resolves.toMatchObject({ enabled: true, vaultPath });
  });
});

describe("ObsidianVaultService status", () => {
  it("says whether the vault can be reached and when it was last used", async () => {
    const vaultPath = await createVault();
    const { service, storage } = openService();
    const off = await service.getStatus();
    expect(off.vaultReachable).toBe(false);
    expect(off.lastError).toBeUndefined();

    await service.updateConfig({ enabled: true, vaultPath: "   " });
    await expect(service.getStatus()).resolves.toMatchObject({ vaultReachable: false, lastError: NOTHING_SET_UP });

    await service.updateConfig({ vaultPath });
    const reachable = await service.testConnection();
    expect(reachable).toMatchObject({ enabled: true, vaultPath, vaultReachable: true });
    expect(reachable.lastError).toBeUndefined();
    expect(reachable.lastOperationAt).toBeUndefined();
    await service.searchNotes("alpha", 1);
    expect((await service.getStatus()).lastOperationAt).toEqual(expect.any(String));

    const [connection] = storage.integrationConnections.list("productivity");
    storage.integrationConnections.update(connection!.connectionId, { config: { vaultPath, allowedFolders: "Gone" } });
    await expect(service.getStatus()).resolves.toMatchObject({
      vaultReachable: true,
      lastError: "This vault has no folder “Gone”. Check its name.",
    });
    storage.integrationConnections.update(connection!.connectionId, { config: { vaultPath: `${vaultPath}-moved` } });
    await expect(service.getStatus()).resolves.toMatchObject({
      vaultReachable: false,
      lastError: expect.stringContaining("GoatCitadel can't find"),
    });
  });
});

describe("ObsidianVaultService notes", () => {
  it("finds notes in the whole vault, best match first", async () => {
    const vaultPath = await createVault();
    const { service } = openService();
    await expect(service.searchNotes("alpha")).rejects.toThrow(NOTHING_SET_UP);
    await service.updateConfig({ enabled: false, vaultPath });
    await expect(service.searchNotes("alpha")).rejects.toThrow(SWITCHED_OFF);

    await service.updateConfig({ enabled: true });
    const results = await service.searchNotes("ALPHA", 20);
    expect(results.map(({ relativePath, title }) => [relativePath, title])).toEqual([
      ["Alpha.md", "Alpha"],
      ["Tasks/Release Plan.md", "Release Plan"],
    ]);
    expect(results[0]!.score).toBeGreaterThan(results[1]!.score);
    await expect(service.searchNotes("evidence plan")).resolves.toEqual([
      expect.objectContaining({
        relativePath: "Tasks/Release Plan.md",
        snippet: expect.stringContaining("evidence"),
      }),
    ]);
    await expect(service.searchNotes("alpha", 1)).resolves.toHaveLength(1);
  });

  it("reads and adds to notes only in the listed folders", async () => {
    const vaultPath = await createVault();
    const outside = await vaults.create({ "Secret.md": "outside vault" });
    await linkFolder(outside, path.join(vaultPath, "Tasks", "Outside"));
    const { service } = openService();
    await service.updateConfig({ enabled: true, vaultPath, allowedSubpaths: ["Tasks"] });

    await expect(service.readNote("Alpha.md")).rejects.toThrow("outside the folders GoatCitadel may use");
    await expect(service.readNote("Tasks/Outside/Secret.md")).rejects.toThrow("behind a link that leads out");
    await expect(service.appendToNote("Tasks/Outside/New.md", "leak")).rejects.toThrow("behind a link that leads out");
    await expect(service.readNote("Tasks/Ignored.txt")).rejects.toThrow("GoatCitadel only opens notes");
    await expect(service.readNote("Tasks/Release Plan.md")).resolves.toEqual({
      relativePath: "Tasks/Release Plan.md",
      content: "The release plan mentions Alpha, task coordination, and evidence.",
    });

    await expect(service.appendToNote("Tasks/New.md", "## New item\n")).resolves.toEqual({
      relativePath: "Tasks/New.md",
      appendedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/u),
    });
    await service.appendToNote("Tasks/New.md", "Second");
    await expect(readText(vaultPath, "Tasks/New.md")).resolves.toBe("## New item\n\nSecond\n");

    await service.updateConfig({ mode: "read_only" });
    await expect(service.appendToNote("Tasks/New.md", "Third")).rejects.toThrow(READ_ONLY);
    await expect(service.readNote("Tasks/New.md")).resolves.toMatchObject({ content: "## New item\n\nSecond\n" });
  });

  it("tells the route before it writes, and only then", async () => {
    const vaultPath = await createVault();
    const { service } = openService();
    await service.updateConfig({ enabled: true, vaultPath });
    const beforeWrite = vi.fn(async () => {
      await expect(readText(vaultPath, "Alpha.md")).resolves.not.toContain("Added");
    });

    await expect(service.appendToNote("Alpha.md", "  \n", beforeWrite)).rejects.toThrow("There is no text to add.");
    expect(beforeWrite).not.toHaveBeenCalled();
    await service.appendToNote("Alpha.md", "Added", beforeWrite);
    expect(beforeWrite).toHaveBeenCalledTimes(1);
    await expect(readText(vaultPath, "Alpha.md")).resolves.toContain("\n\nAdded\n");
  });

  it("counts a write as done even when it can't note when that was", async () => {
    const vaultPath = await createVault();
    const { service, storage } = openService();
    await service.updateConfig({ enabled: true, vaultPath });
    vi.spyOn(storage.systemSettings, "set").mockImplementation(() => {
      throw new Error("database is locked");
    });

    await expect(service.appendToNote("Alpha.md", "Added")).resolves.toMatchObject({ relativePath: "Alpha.md" });
    await expect(readText(vaultPath, "Alpha.md")).resolves.toContain("\n\nAdded\n");
  });

  it("captures sanitized inbox rows with defaults", async () => {
    const vaultPath = await createVault();
    const { service } = openService();
    await service.updateConfig({ enabled: true, vaultPath });

    const captured = await service.captureInboxEntry({
      id: "GC|12",
      request: "Confirm release gate",
      notes: "needs | escaping",
    });

    expect(captured.relativePath).toBe("GoatCitadel/Inbox/GoatCitadel Inbox.md");
    expect(captured.row).toBe(
      "| GC\\|12 | Confirm release gate | feature | medium |  | Unassigned | new | [[GoatCitadel Tasks]] | - | needs \\| escaping |",
    );
    await expect(readText(vaultPath, captured.relativePath)).resolves.toBe(`${captured.row}\n`);
    await expect(service.captureInboxEntry({ id: "missing-request", request: "   " })).rejects.toThrow(
      "request is required",
    );
  });
});
