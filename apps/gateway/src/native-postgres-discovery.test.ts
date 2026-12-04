import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MIN_SUPPORTED_POSTGRES_MAJOR,
  discoverNativePostgresCommands,
  discoverNativePostgresTool,
  highestVersionedNativePostgresCommands,
  listTooOldNativePostgresInstalls,
  nativePostgresCommandsFromPathEnv,
  nativePostgresInstallRoots,
} from "./native-postgres-discovery.js";

const tempDirs: string[] = [];

async function makeProgramFiles(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "goatcitadel-pg-discovery-"));
  tempDirs.push(dir);
  return dir;
}

async function writeTool(programFiles: string, version: string, fileName: string): Promise<string> {
  const bin = path.join(programFiles, "PostgreSQL", version, "bin");
  await fs.mkdir(bin, { recursive: true });
  const command = path.join(bin, fileName);
  await fs.writeFile(command, "", "utf8");
  return command;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("discoverNativePostgresTool", () => {
  it("finds pg_dump in a standard install root that is not on PATH", async () => {
    const programFiles = await makeProgramFiles();
    const command = await writeTool(programFiles, "16", "pg_dump.exe");

    expect(discoverNativePostgresTool("pg_dump", "win32", { ProgramFiles: programFiles })).toBe(command);
  });

  it("prefers the highest major version and accepts client-only installs", async () => {
    const programFiles = await makeProgramFiles();
    await writeTool(programFiles, "14", "pg_dump.exe");
    const newest = await writeTool(programFiles, "17", "pg_dump.exe");

    expect(discoverNativePostgresTool("pg_dump", "win32", { ProgramFiles: programFiles })).toBe(newest);
  });

  it("returns undefined when no install ships the tool", async () => {
    const programFiles = await makeProgramFiles();
    await writeTool(programFiles, "16", "psql.exe");

    expect(discoverNativePostgresTool("pg_dump", "win32", { ProgramFiles: programFiles })).toBeUndefined();
  });

  it("reads the major from the resolved path of an unversioned entry like Homebrew libpq", async () => {
    const programFiles = await makeProgramFiles();
    await writeTool(programFiles, "16", "pg_dump.exe");
    const keg = path.join(programFiles, "Cellar", "libpq", "18.0_1");
    await fs.mkdir(path.join(keg, "bin"), { recursive: true });
    await fs.writeFile(path.join(keg, "bin", "pg_dump.exe"), "", "utf8");
    await fs.symlink(keg, path.join(programFiles, "PostgreSQL", "libpq"), "junction");

    expect(discoverNativePostgresTool("pg_dump", "win32", { ProgramFiles: programFiles })).toBe(
      path.join(programFiles, "PostgreSQL", "libpq", "bin", "pg_dump.exe"),
    );
  });
});

describe("nativePostgresInstallRoots", () => {
  it("includes the EDB macOS installer root", () => {
    expect(nativePostgresInstallRoots("darwin", {})).toContain("/Library/PostgreSQL");
  });
});

async function writeServerInstall(root: string, entry: string): Promise<string> {
  const bin = path.join(root, entry, "bin");
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(path.join(bin, "initdb.exe"), "", "utf8");
  await fs.writeFile(path.join(bin, "pg_ctl.exe"), "", "utf8");
  return bin;
}

describe("PostgreSQL 16 floor", () => {
  it("exports the floor", () => {
    expect(MIN_SUPPORTED_POSTGRES_MAJOR).toBe(16);
  });

  it("skips a too-old install when a supported one exists", async () => {
    const root = await makeProgramFiles();
    await writeServerInstall(root, "15");
    const bin16 = await writeServerInstall(root, "16");

    expect(highestVersionedNativePostgresCommands([root], "win32")?.initdb).toBe(path.join(bin16, "initdb.exe"));
  });

  it("returns undefined and reports the old install when only PostgreSQL 15 exists", async () => {
    const programFiles = await makeProgramFiles();
    const bin15 = await writeServerInstall(path.join(programFiles, "PostgreSQL"), "15");
    const env = { ProgramFiles: programFiles, PATH: "" };

    expect(highestVersionedNativePostgresCommands([path.join(programFiles, "PostgreSQL")], "win32")).toBeUndefined();
    expect(listTooOldNativePostgresInstalls("win32", env)).toEqual([{ major: 15, binDir: bin15 }]);
  });

  it("keeps an unversioned candidate eligible", async () => {
    const root = await makeProgramFiles();
    const bin = await writeServerInstall(root, "local");

    expect(highestVersionedNativePostgresCommands([root], "win32")?.initdb).toBe(path.join(bin, "initdb.exe"));
  });

  it("skips an old PATH entry and keeps scanning", async () => {
    const root = await makeProgramFiles();
    const bin15 = await writeServerInstall(path.join(root, "PostgreSQL"), "15");
    const bin17 = await writeServerInstall(path.join(root, "PostgreSQL"), "17");

    expect(nativePostgresCommandsFromPathEnv("win32", { PATH: `${bin15};${bin17}` })?.initdb).toBe(
      path.join(bin17, "initdb.exe"),
    );
    expect(nativePostgresCommandsFromPathEnv("win32", { PATH: bin15 })).toBeUndefined();

    const only15 = await makeProgramFiles();
    const onlyBin15 = await writeServerInstall(path.join(only15, "PostgreSQL"), "15");
    const env = { PATH: onlyBin15, ProgramFiles: only15 };
    expect(discoverNativePostgresCommands("win32", env)).toBeUndefined();
    expect(listTooOldNativePostgresInstalls("win32", env)).toEqual([{ major: 15, binDir: onlyBin15 }]);
  });
});
