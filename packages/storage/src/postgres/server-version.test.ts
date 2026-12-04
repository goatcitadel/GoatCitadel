import assert from "node:assert/strict";
import test from "node:test";
import type { DatabaseClient } from "../db.js";
import type { PostgresDatabaseClient } from "./client.js";
import {
  MIN_SUPPORTED_POSTGRES_SERVER_VERSION_NUM,
  UnsupportedPostgresServerVersionError,
  assertSupportedPostgresServerVersion,
  assertSupportedPostgresServerVersionSync,
  parsePostgresServerVersionNum,
} from "./server-version.js";

function fakeAsyncClient(reply: unknown): PostgresDatabaseClient {
  return {
    queryOne: async (sql: string) => {
      assert.match(sql, /server_version_num/);
      return { server_version_num: reply };
    },
  } as unknown as PostgresDatabaseClient;
}

function fakeSyncClient(reply: unknown): DatabaseClient {
  return {
    dialect: "postgres",
    prepare: (sql: string) => {
      assert.match(sql, /server_version_num/);
      return { get: () => (reply === "no-row" ? undefined : { server_version_num: reply }) };
    },
  } as unknown as DatabaseClient;
}

const FLOOR_MESSAGE = /GoatCitadel needs PostgreSQL 16 or newer/;
const UNREADABLE_MESSAGE = /could not read the PostgreSQL server version/;

test("async assert rejects PostgreSQL 15 and names the version", async () => {
  const action = assertSupportedPostgresServerVersion(fakeAsyncClient("150004"));
  await assert.rejects(action, FLOOR_MESSAGE);
  await assert.rejects(assertSupportedPostgresServerVersion(fakeAsyncClient("150004")), /15\.4/);
  await assert.rejects(
    assertSupportedPostgresServerVersion(fakeAsyncClient("150004")),
    UnsupportedPostgresServerVersionError,
  );
});

test("async assert accepts 16 and newer", async () => {
  for (const reply of ["160000", 170002]) {
    await assert.doesNotReject(assertSupportedPostgresServerVersion(fakeAsyncClient(reply)));
  }
});

test("async assert rejects an unreadable version", async () => {
  for (const reply of ["abc", "", undefined]) {
    await assert.rejects(assertSupportedPostgresServerVersion(fakeAsyncClient(reply)), UNREADABLE_MESSAGE);
  }
});

test("sync assert throws the floor error for PostgreSQL 15", () => {
  assert.throws(() => assertSupportedPostgresServerVersionSync(fakeSyncClient("150004")), FLOOR_MESSAGE);
  assert.throws(() => assertSupportedPostgresServerVersionSync(fakeSyncClient("150004")), /15\.4/);
  assert.throws(
    () => assertSupportedPostgresServerVersionSync(fakeSyncClient("150004")),
    UnsupportedPostgresServerVersionError,
  );
});

test("sync assert accepts 16 and newer", () => {
  for (const reply of ["160000", 170002]) {
    assert.doesNotThrow(() => assertSupportedPostgresServerVersionSync(fakeSyncClient(reply)));
  }
});

test("sync assert throws the read error when the version is unreadable", () => {
  for (const reply of ["abc", "", undefined, "no-row"]) {
    assert.throws(() => assertSupportedPostgresServerVersionSync(fakeSyncClient(reply)), UNREADABLE_MESSAGE);
  }
});

test("parsePostgresServerVersionNum parses strings and numbers and rejects everything else", () => {
  assert.equal(parsePostgresServerVersionNum("160002"), 160002);
  assert.equal(parsePostgresServerVersionNum(170000), 170000);
  assert.equal(parsePostgresServerVersionNum("0"), undefined);
  assert.equal(parsePostgresServerVersionNum(-5), undefined);
  assert.equal(parsePostgresServerVersionNum(16.5), undefined);
  assert.equal(parsePostgresServerVersionNum(null), undefined);
  assert.equal(MIN_SUPPORTED_POSTGRES_SERVER_VERSION_NUM, 160000);
});
