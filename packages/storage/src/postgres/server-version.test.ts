import { describe, expect, it } from "vitest";
import type { PostgresDatabaseClient } from "./client.js";
import {
  MIN_SUPPORTED_POSTGRES_SERVER_VERSION_NUM,
  assertSupportedPostgresServerVersion,
  parsePostgresServerVersionNum,
} from "./server-version.js";

function fakeClient(reply: unknown): PostgresDatabaseClient {
  return {
    queryOne: async (sql: string) => {
      expect(sql).toContain("server_version_num");
      return { server_version_num: reply };
    },
  } as unknown as PostgresDatabaseClient;
}

describe("assertSupportedPostgresServerVersion", () => {
  it("rejects PostgreSQL 15 and names the version", async () => {
    const action = assertSupportedPostgresServerVersion(fakeClient("150004"));
    await expect(action).rejects.toThrow("GoatCitadel needs PostgreSQL 16 or newer");
    await expect(action).rejects.toThrow("15.4");
  });

  it.each(["160000", 170002])("accepts %s", async (reply) => {
    await expect(assertSupportedPostgresServerVersion(fakeClient(reply))).resolves.toBeUndefined();
  });

  it.each(["abc", "", undefined])("rejects an unreadable version %j", async (reply) => {
    await expect(assertSupportedPostgresServerVersion(fakeClient(reply))).rejects.toThrow(
      "could not read the PostgreSQL server version",
    );
  });

  it("rejects when the query returns no row", async () => {
    const client = { queryOne: async () => undefined } as unknown as PostgresDatabaseClient;
    await expect(assertSupportedPostgresServerVersion(client)).rejects.toThrow(
      "could not read the PostgreSQL server version",
    );
  });
});

describe("parsePostgresServerVersionNum", () => {
  it("parses strings and numbers, rejecting everything else", () => {
    expect(parsePostgresServerVersionNum("160002")).toBe(160002);
    expect(parsePostgresServerVersionNum(170000)).toBe(170000);
    expect(parsePostgresServerVersionNum("0")).toBeUndefined();
    expect(parsePostgresServerVersionNum(-5)).toBeUndefined();
    expect(parsePostgresServerVersionNum(16.5)).toBeUndefined();
    expect(parsePostgresServerVersionNum(null)).toBeUndefined();
  });

  it("exposes the floor", () => {
    expect(MIN_SUPPORTED_POSTGRES_SERVER_VERSION_NUM).toBe(160000);
  });
});
