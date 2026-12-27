import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AsyncStorage } from "@goatcitadel/storage";
import { idempotencyHeaderPlugin } from "../plugins/idempotency.js";
import {
  MIGRATED_STORAGE_WARMUP_TIMEOUT_MS,
  TempMigratedStorages,
  warmMigratedStorage,
} from "../services/migrated-storage.test-support.js";
import { createObsidianRoutePort, createObsidianRouteService } from "../services/obsidian-route-service.js";
import { ObsidianVaultService } from "../services/obsidian-vault-service.js";
import { readText, TempVaults } from "../services/obsidian-vault-test-fixtures.js";
import { registerObsidianIntegrationRoutes } from "./integrations-obsidian-routes.js";

const vaults = new TempVaults();
const storages = new TempMigratedStorages();
let app: FastifyInstance | undefined;

beforeAll(warmMigratedStorage, MIGRATED_STORAGE_WARMUP_TIMEOUT_MS);

afterEach(async () => {
  await app?.close();
  app = undefined;
  storages.cleanup();
  await vaults.removeAll();
});

async function openApp(afterWrite: () => void = () => undefined) {
  const storage = storages.open() as unknown as AsyncStorage;
  const vault = new ObsidianVaultService(storage);
  const server = Fastify();
  await server.register(idempotencyHeaderPlugin, { mutationStore: storage.mutationIdempotency });
  const port = createObsidianRoutePort({
    appendObsidianNote: async (...args: Parameters<ObsidianVaultService["appendToNote"]>) => {
      const added = await vault.appendToNote(...args);
      afterWrite();
      return added;
    },
    captureObsidianInboxEntry: async (...args: Parameters<ObsidianVaultService["captureInboxEntry"]>) => {
      const captured = await vault.captureInboxEntry(...args);
      afterWrite();
      return captured;
    },
    getObsidianIntegrationStatus: () => vault.getStatus(),
    readObsidianNote: (notePath: string) => vault.readNote(notePath),
    searchObsidianNotes: (query: string, limit?: number) => vault.searchNotes(query, limit),
    testObsidianIntegration: () => vault.testConnection(),
    updateObsidianIntegrationConfig: (input: never) => vault.updateConfig(input),
  });
  server.decorate("services", { obsidian: createObsidianRouteService(port) } as never);
  registerObsidianIntegrationRoutes(server);
  app = server;
  const send = (method: "PATCH" | "POST", url: string, payload: object, key: string) =>
    server.inject({
      method,
      url: `/api/v1/integrations/obsidian/${url}`,
      payload,
      headers: { "idempotency-key": key },
    });
  return { server, send };
}

describe("Obsidian routes", () => {
  it("sets up a vault, finds a note, reads it and adds to it", async () => {
    const vaultPath = await vaults.create({ "Projects/Garden.md": "# Garden\r\nBeans\r\n" });
    const { server, send } = await openApp();

    const saved = await send("PATCH", "config", { enabled: true, vaultPath }, "config-1");
    expect(saved.json()).toEqual({ enabled: true, vaultPath, mode: "read_append", allowedSubpaths: [] });
    const wrong = await send("PATCH", "config", { vaultPath: `${vaultPath}-gone` }, "config-2");
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json()).toEqual({
      error: `GoatCitadel can't find “${vaultPath}-gone”. Check the path on the computer GoatCitadel runs on.`,
    });

    const found = await send("POST", "search", { query: "beans garden" }, "search-1");
    expect(found.json()).toMatchObject({ items: [{ relativePath: "Projects/Garden.md", title: "Garden" }] });
    const added = await send("POST", "append", { path: "Projects/Garden.md", markdownBlock: "Peas" }, "append-1");
    expect(added.json()).toMatchObject({ relativePath: "Projects/Garden.md" });
    const read = await server.inject({
      method: "GET",
      url: "/api/v1/integrations/obsidian/note?path=Projects/Garden.md",
    });
    expect(read.json()).toMatchObject({ content: "# Garden\r\nBeans\r\n\r\nPeas\r\n" });
  });

  it("adds once when a request is sent again, even after an answer that got lost", async () => {
    const vaultPath = await vaults.create({ "Garden.md": "Beans\n" });
    const afterWrite = vi.fn(() => {
      throw new Error("the answer got lost");
    });
    const { send } = await openApp(afterWrite);
    await send("PATCH", "config", { enabled: true, vaultPath }, "config-1");

    for (const [url, payload] of [
      ["append", { path: "Garden.md", markdownBlock: "Peas" }],
      ["inbox/capture", { id: "GC-1", request: "Water the peas" }],
    ] as const) {
      expect((await send("POST", url, payload, "same-key")).statusCode).toBe(400);
      expect((await send("POST", url, payload, "same-key")).statusCode).toBe(409);
    }

    expect(afterWrite).toHaveBeenCalledTimes(2);
    await expect(readText(vaultPath, "Garden.md")).resolves.toBe("Beans\n\nPeas\n");
    const inbox = await readText(vaultPath, "GoatCitadel/Inbox/GoatCitadel Inbox.md");
    expect(inbox.match(/Water the peas/gu)).toHaveLength(1);
  });

  it("lets a request be sent again when nothing was added", async () => {
    const vaultPath = await vaults.create({ "Garden.md": "Beans\n" });
    const { send } = await openApp();
    await send("PATCH", "config", { enabled: true, vaultPath, mode: "read_only" }, "config-1");
    const append = () => send("POST", "append", { path: "Garden.md", markdownBlock: "Peas" }, "same-key");

    expect((await append()).statusCode).toBe(400);
    await send("PATCH", "config", { mode: "read_append" }, "config-2");
    expect((await append()).statusCode).toBe(200);
    await expect(readText(vaultPath, "Garden.md")).resolves.toBe("Beans\n\nPeas\n");
  });
});
