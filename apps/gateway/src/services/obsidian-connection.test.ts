import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { AsyncStorage, Storage } from "@goatcitadel/storage";
import {
  MIGRATED_STORAGE_WARMUP_TIMEOUT_MS,
  TempMigratedStorages,
  warmMigratedStorage,
} from "./migrated-storage.test-support.js";
import {
  assertObsidianConnectionWorks,
  carryOverObsidianSettings,
  findObsidianConnection,
  readObsidianSettings,
  runObsidianLiveChecks,
} from "./obsidian-connection.js";
import { TempVaults } from "./obsidian-vault-test-fixtures.js";

const SETTINGS_KEY = "obsidian_integration_v1";
const OLD_DEFAULT_FOLDERS = [
  "GoatCitadel",
  "GoatCitadel/Inbox",
  "GoatCitadel/Coordination",
  "GoatCitadel/Tasks",
  "GoatCitadel/Decisions",
];

const vaults = new TempVaults();
const storages = new TempMigratedStorages();

beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);

afterEach(async () => {
  storages.cleanup();
  await vaults.removeAll();
});

function openStorage(): { storage: Storage; port: AsyncStorage } {
  const storage = storages.open();
  return { storage, port: storage as unknown as AsyncStorage };
}

function addConnection(
  storage: Storage,
  config: Record<string, unknown>,
  options: { enabled?: boolean; label?: string; at?: string } = {},
) {
  return storage.integrationConnections.create(
    {
      catalogId: "productivity.obsidian",
      kind: "productivity",
      key: "obsidian",
      label: options.label ?? "Obsidian",
      enabled: options.enabled ?? true,
      config,
    },
    options.at,
  );
}

describe("readObsidianSettings", () => {
  it("uses the whole vault and may add to notes unless the form says otherwise", () => {
    const vaultPath = path.resolve("/Notes");
    expect(readObsidianSettings({ vaultPath })).toEqual({ vaultPath, folders: [], mayAdd: true });
    expect(readObsidianSettings({ vaultPath, allowedFolders: "  \n\n", allowAdding: true })).toEqual({
      vaultPath,
      folders: [],
      mayAdd: true,
    });
    expect(readObsidianSettings({})).toEqual({ vaultPath: "", folders: [], mayAdd: true });
  });

  it("only reads when adding is off or holds something unexpected", () => {
    for (const allowAdding of [false, "false", "no", 0, {}]) {
      expect(readObsidianSettings({ vaultPath: "/Notes", allowAdding }).mayAdd).toBe(false);
    }
    expect(readObsidianSettings({ vaultPath: "/Notes", allowAdding: "true" }).mayAdd).toBe(true);
  });

  it("takes folders one per line, however they were pasted", () => {
    const vaultPath = path.resolve("/My Notes");
    const settings = readObsidianSettings({
      vaultPath: ` "${vaultPath}" `,
      allowedFolders: [
        "Projects/Garden",
        "/Journal/",
        "  .\\Work\\Plans\\  ",
        `"${path.join(vaultPath, "Reçettes 🍲")}"`,
        "Journal",
      ].join("\r\n"),
    });
    expect(settings).toEqual({
      vaultPath,
      folders: ["Projects/Garden", "Journal", "Work/Plans", "Reçettes 🍲"],
      mayAdd: true,
    });
    expect(readObsidianSettings({ vaultPath, allowedFolders: ["Projects", 7, "Journal"] }).folders).toEqual([
      "Projects",
      "Journal",
    ]);
  });

  it("keeps a folder outside the vault as it was typed, so it is refused instead of widened", async () => {
    const vaultPath = await vaults.create({ "Home.md": "Hi" });
    const other = await vaults.create({ "Secret.md": "No" });
    expect(readObsidianSettings({ vaultPath, allowedFolders: "../Other" }).folders).toEqual(["../Other"]);
    const outside = readObsidianSettings({ vaultPath, allowedFolders: other }).folders;
    expect(outside).toHaveLength(1);
    await expect(
      assertObsidianConnectionWorks(openStorage().port.integrationConnections, {
        config: { vaultPath, allowedFolders: other },
        enabled: true,
      }),
    ).rejects.toThrow(process.platform === "win32" ? "is outside this vault" : "This vault has no folder");
  });
});

describe("findObsidianConnection", () => {
  it("finds the connection that holds the vault, else the first one that was added", async () => {
    const { storage, port } = openStorage();
    await expect(findObsidianConnection(port.integrationConnections)).resolves.toBeUndefined();

    storage.integrationConnections.create({
      catalogId: "productivity.notion",
      kind: "productivity",
      key: "notion",
      label: "Notion",
    });
    const first = addConnection(storage, {}, { at: "2026-01-01T00:00:00.000Z" });
    const second = addConnection(storage, {}, { at: "2026-01-02T00:00:00.000Z" });
    await expect(findObsidianConnection(port.integrationConnections)).resolves.toMatchObject({
      connectionId: first.connectionId,
    });

    storage.integrationConnections.update(second.connectionId, { config: { vaultPath: "/Notes" } });
    await expect(findObsidianConnection(port.integrationConnections)).resolves.toMatchObject({
      connectionId: second.connectionId,
    });
  });
});

describe("assertObsidianConnectionWorks", () => {
  it("says what is wrong with the folder, as a mistake in what was sent", async () => {
    const vaultPath = await vaults.create({ "Home.md": "Hi" });
    const { port } = openStorage();
    const check = (config: Record<string, unknown>) =>
      assertObsidianConnectionWorks(port.integrationConnections, { config, enabled: true });

    await expect(check({ vaultPath })).resolves.toBeUndefined();
    await expect(check({})).rejects.toThrow("Enter the folder of your Obsidian vault.");
    const missing = path.join(vaultPath, "Gone");
    await expect(check({ vaultPath: missing })).rejects.toMatchObject({
      httpStatus: 400,
      message: `GoatCitadel can't find “${missing}”. Check the path on the computer GoatCitadel runs on.`,
    });
    await expect(check({ vaultPath, allowedFolders: "Projcts" })).rejects.toThrow(
      "This vault has no folder “Projcts”. Check its name.",
    );
  });

  it("allows one vault at a time and names the connection that has it", async () => {
    const vaultPath = await vaults.create({ "Home.md": "Hi" });
    const { storage, port } = openStorage();
    addConnection(storage, {}, { label: "Never set up" });
    const holder = addConnection(storage, { vaultPath }, { label: "My notes" });

    await expect(
      assertObsidianConnectionWorks(port.integrationConnections, { config: { vaultPath }, enabled: true }),
    ).rejects.toThrow("GoatCitadel uses one Obsidian vault at a time, and “My notes” already has one.");
    await expect(
      assertObsidianConnectionWorks(port.integrationConnections, { config: { vaultPath }, enabled: true }, holder),
    ).resolves.toBeUndefined();
  });

  it("leaves a connection alone while its folders stay the same and it isn't being switched on", async () => {
    const { storage, port } = openStorage();
    const config = { vaultPath: path.resolve("/an/unplugged/drive"), allowedFolders: "Projects" };
    const on = addConnection(storage, config);

    const check = (next: { config: Record<string, unknown>; enabled: boolean }, current = on) =>
      assertObsidianConnectionWorks(port.integrationConnections, next, current);
    await expect(check({ config: { ...config, allowAdding: false }, enabled: true })).resolves.toBeUndefined();
    await expect(check({ config, enabled: false })).resolves.toBeUndefined();
    await expect(check({ config: { ...config, allowedFolders: "Projects\nWork" }, enabled: true })).rejects.toThrow(
      "GoatCitadel can't find",
    );
    const off = storage.integrationConnections.update(on.connectionId, { enabled: false });
    await expect(check({ config, enabled: false }, off)).resolves.toBeUndefined();
    await expect(check({ config, enabled: true }, off)).rejects.toThrow("GoatCitadel can't find");
  });
});

describe("runObsidianLiveChecks", () => {
  it("says what the vault check found and what Chat may do there", async () => {
    const vaultPath = await vaults.create({ "Projects/Garden.md": "Beans", "Journal/Today.md": "Rain" });
    const { storage } = openStorage();
    const check = (config: Record<string, unknown>) => runObsidianLiveChecks(addConnection(storage, config));

    await expect(check({ vaultPath })).resolves.toEqual([
      { key: "vault_folder", status: "pass", message: `GoatCitadel can open “${vaultPath}” and found notes in it.` },
      { key: "vault_access", status: "pass", message: "Chat may read and add to notes in the whole vault." },
    ]);
    await expect(check({ vaultPath, allowedFolders: "Projects\nJournal", allowAdding: false })).resolves.toEqual([
      expect.objectContaining({ key: "vault_folder", status: "pass" }),
      { key: "vault_access", status: "pass", message: "Chat may only read notes in “Projects” and “Journal”." },
    ]);

    const fresh = await vaults.create({ ".obsidian/app.json": "{}" });
    await expect(check({ vaultPath: fresh })).resolves.toEqual([
      { key: "vault_folder", status: "warn", message: `GoatCitadel can open “${fresh}”, but it has no notes yet.` },
      expect.objectContaining({ key: "vault_access", status: "pass" }),
    ]);
    await expect(check({ vaultPath, allowedFolders: "Gone" })).resolves.toEqual([
      { key: "vault_folder", status: "fail", message: "This vault has no folder “Gone”. Check its name." },
    ]);
    await expect(check({})).resolves.toEqual([
      { key: "vault_folder", status: "fail", message: "Enter the folder of your Obsidian vault." },
    ]);
  });
});

describe("carryOverObsidianSettings", () => {
  it("moves settings made through the API into a connection, once", async () => {
    const { storage, port } = openStorage();
    const vaultPath = path.resolve("/Notes");
    storage.systemSettings.set(SETTINGS_KEY, {
      enabled: true,
      vaultPath,
      mode: "read_only",
      allowedSubpaths: OLD_DEFAULT_FOLDERS,
    });

    await carryOverObsidianSettings(port);

    const connection = await findObsidianConnection(port.integrationConnections);
    expect(connection).toMatchObject({ label: "Obsidian", key: "obsidian", enabled: true, status: "connected" });
    // The old list held folders inside each other; a person sees and edits the shortest one that means the same.
    expect(connection?.config).toEqual({ vaultPath, allowedFolders: "GoatCitadel", allowAdding: false });
    // The old settings stay readable, with a note of where they went.
    expect(storage.systemSettings.get(SETTINGS_KEY)?.value).toMatchObject({
      vaultPath,
      movedToConnection: connection?.connectionId,
    });

    storage.integrationConnections.delete(connection!.connectionId);
    await carryOverObsidianSettings(port);
    await expect(findObsidianConnection(port.integrationConnections)).resolves.toBeUndefined();
  });

  it("fills a connection that was added before it could hold a vault, on or off as the settings say", async () => {
    const { storage, port } = openStorage();
    const vaultPath = path.resolve("/Notes");
    const added = addConnection(storage, { note: "kept" }, { label: "My vault" });
    storage.systemSettings.set(SETTINGS_KEY, {
      enabled: false,
      vaultPath,
      mode: "read_append",
      allowedSubpaths: ["Work", "Journal/2026", "Work/Plans"],
    });

    await carryOverObsidianSettings(port);

    expect(storage.integrationConnections.list("productivity")).toHaveLength(1);
    expect(storage.integrationConnections.get(added.connectionId)).toMatchObject({
      label: "My vault",
      enabled: false,
      config: { note: "kept", vaultPath, allowedFolders: "Work\nJournal/2026", allowAdding: true },
    });
  });

  it("makes one connection when two Gateways start together on one database", async () => {
    const { storage, port } = openStorage();
    storage.systemSettings.set(SETTINGS_KEY, { enabled: true, vaultPath: path.resolve("/Notes"), mode: "read_append" });

    await Promise.allSettled([carryOverObsidianSettings(port), carryOverObsidianSettings(port)]);
    // The Gateway that came second tries again on first use.
    await carryOverObsidianSettings(port);

    const connections = storage.integrationConnections.list("productivity");
    expect(connections).toHaveLength(1);
    expect(storage.systemSettings.get(SETTINGS_KEY)?.value).toMatchObject({
      movedToConnection: connections[0]!.connectionId,
    });
  });

  it("never replaces a vault someone already chose, and has nothing to move without one", async () => {
    const { storage, port } = openStorage();
    await carryOverObsidianSettings(port);
    storage.systemSettings.set(SETTINGS_KEY, { enabled: true, vaultPath: "  ", mode: "read_append" });
    await carryOverObsidianSettings(port);
    await expect(findObsidianConnection(port.integrationConnections)).resolves.toBeUndefined();

    const chosen = addConnection(storage, { vaultPath: "/Chosen" });
    storage.systemSettings.set(SETTINGS_KEY, { enabled: true, vaultPath: "/Old", mode: "read_append" });
    await carryOverObsidianSettings(port);
    expect(storage.integrationConnections.list("productivity")).toHaveLength(1);
    expect(storage.integrationConnections.get(chosen.connectionId).config).toEqual({ vaultPath: "/Chosen" });
    expect(storage.systemSettings.get(SETTINGS_KEY)?.value).toMatchObject({ movedToConnection: chosen.connectionId });
  });
});
