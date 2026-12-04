import { EventEmitter } from "node:events";
import { rmSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class FakePostgresDatabaseClient {
    public readonly options: Record<string, unknown>;
    public readonly queries: Array<{ sql: string; args?: unknown[] }> = [];
    private readonly script: {
      queryOne?: unknown | Error;
      query?: unknown | Error;
    };

    public constructor(options: Record<string, unknown>) {
      this.options = options;
      this.script = mocks.dbScripts.shift() ?? {};
      mocks.clients.push(this);
    }

    public async queryOne<T>(sql: string, args?: unknown[]): Promise<T | undefined> {
      this.queries.push({ sql, args });
      if (this.script.queryOne instanceof Error) {
        throw this.script.queryOne;
      }
      return this.script.queryOne as T | undefined;
    }

    public async query(sql: string, args?: unknown[]): Promise<unknown> {
      this.queries.push({ sql, args });
      if (this.script.query instanceof Error) {
        throw this.script.query;
      }
      return this.script.query;
    }

    public async close(): Promise<void> {
      mocks.closedClients += 1;
    }
  }

  return {
    clients: [] as FakePostgresDatabaseClient[],
    closedClients: 0,
    dbScripts: [] as Array<{ queryOne?: unknown | Error; query?: unknown | Error }>,
    dockerRunningNames: [] as string[],
    dockerMountSources: new Map<string, string>(),
    dockerStates: [] as string[],
    execFile: vi.fn(),
    execFileSync: vi.fn(),
    spawn: vi.fn(),
    isBundledPostgresMode: vi.fn(),
    probeBundledPostgresTcpPort: vi.fn(),
    tcpPortAcceptsConnections: vi.fn(),
    resolveGatewayPostgresConnectionOptions: vi.fn(),
    FakePostgresDatabaseClient,
  };
});

vi.mock("node:child_process", () => ({
  execFile: mocks.execFile,
  execFileSync: mocks.execFileSync,
  spawn: mocks.spawn,
}));

vi.mock("@goatcitadel/storage", () => ({
  PostgresDatabaseClient: mocks.FakePostgresDatabaseClient,
}));

vi.mock("./bundled-postgres-port-probe.js", () => ({
  probeBundledPostgresTcpPort: mocks.probeBundledPostgresTcpPort,
  tcpPortAcceptsConnections: mocks.tcpPortAcceptsConnections,
}));

vi.mock("./postgres-runtime-config.js", () => ({
  AUTO_NATIVE_BIN_DIR: "auto",
  isBundledPostgresMode: mocks.isBundledPostgresMode,
  resolveGatewayPostgresConnectionOptions: mocks.resolveGatewayPostgresConnectionOptions,
}));

import {
  __bundledPostgresRuntimeInternals,
  buildBundledDockerContainerName,
  ensureBundledPostgresRuntime,
  startInstalledNativePostgresRecovery,
} from "./bundled-postgres-runtime.js";
import { NonRetryableStartupError, isBundledPostgresLeftRunningError, readOperatorSummary } from "./startup-errors.js";

const tempDirs: string[] = [];
let savedPathEnv: string | undefined;

beforeEach(() => {
  savedPathEnv = process.env.PATH;
  mocks.clients.length = 0;
  mocks.closedClients = 0;
  mocks.dbScripts.length = 0;
  mocks.dockerRunningNames.length = 0;
  mocks.dockerMountSources.clear();
  mocks.dockerStates.length = 0;
  mocks.execFile.mockReset();
  mocks.execFileSync.mockReset();
  mocks.spawn.mockReset();
  mocks.spawn.mockImplementation(() => mockPgCtlExit(0));
  // Never touch a real local port: a real bundled database may be listening on 45432.
  mocks.tcpPortAcceptsConnections.mockReset();
  mocks.tcpPortAcceptsConnections.mockResolvedValue(false);
  mocks.execFileSync.mockImplementation((command: string, args: string[]) => {
    if (command === "docker" && args[0] === "info") {
      return "";
    }
    if (command === "docker" && args[0] === "ps") {
      return args.includes("--all") ? (mocks.dockerStates.shift() ?? "") : mocks.dockerRunningNames.join("\n");
    }
    if (command === "docker" && args[0] === "inspect" && args.includes("{{json .Mounts}}")) {
      const containerName = args.at(-1) ?? "";
      const source = mocks.dockerMountSources.get(containerName);
      return JSON.stringify(source ? [{ Destination: "/var/lib/postgresql/data", Source: source }] : []);
    }
    if (command === "docker" && args[0] === "inspect") {
      return JSON.stringify([
        {
          State: { Running: true },
          Config: { Env: ["POSTGRES_HOST_AUTH_METHOD=scram-sha-256"] },
          HostConfig: {
            PortBindings: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "45432" }] },
          },
          NetworkSettings: { Ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "45432" }] } },
        },
      ]);
    }
    return "";
  });
  mocks.execFile.mockImplementation(
    (
      command: string,
      args: string[],
      _options: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      try {
        callback(null, String(mocks.execFileSync(command, args, _options) ?? ""), "");
      } catch (error) {
        callback(error as Error, "", "");
      }
    },
  );
  mocks.isBundledPostgresMode.mockImplementation((config: ReturnType<typeof buildConfig>) =>
    Boolean(config.assistant.database.bundledPostgres.enabled),
  );
  mocks.resolveGatewayPostgresConnectionOptions.mockImplementation(
    (config: ReturnType<typeof buildConfig>, options?: { applicationName?: string; databaseOverride?: string }) => ({
      applicationName: options?.applicationName,
      database: options?.databaseOverride ?? config.assistant.database.name,
    }),
  );
});

afterEach(async () => {
  process.env.PATH = savedPathEnv;
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("bundled postgres runtime lifecycle", () => {
  it("does nothing when bundled Postgres mode is disabled", async () => {
    const rootDir = await makeTempDir();
    mocks.isBundledPostgresMode.mockReturnValue(false);

    await expect(ensureBundledPostgresRuntime(buildConfig(rootDir))).resolves.toBeUndefined();

    expect(mocks.clients).toHaveLength(0);
    expect(mocks.execFileSync).not.toHaveBeenCalled();
  });

  it("returns no handle when the expected runtime is already reachable and creates a missing app database", async () => {
    const rootDir = await makeTempDir();
    mocks.dbScripts.push(
      {
        queryOne: {
          data_directory: path.resolve(rootDir, "data", "postgres"),
        },
      },
      {
        queryOne: undefined,
        query: {},
      },
    );

    await expect(ensureBundledPostgresRuntime(buildConfig(rootDir))).resolves.toBeUndefined();

    expect(mocks.clients).toHaveLength(2);
    expect(mocks.clients[1]?.queries).toEqual([
      { sql: "SELECT 1 AS present FROM pg_database WHERE datname = $1", args: ["goat-db"] },
      { sql: 'CREATE DATABASE "goat-db"', args: undefined },
    ]);
    expect(mocks.closedClients).toBe(2);
  });

  it("skips app database creation when the configured target database is postgres", async () => {
    const rootDir = await makeTempDir();
    mocks.resolveGatewayPostgresConnectionOptions.mockImplementation(
      (_config: ReturnType<typeof buildConfig>, options?: { applicationName?: string; databaseOverride?: string }) => ({
        applicationName: options?.applicationName,
        database: options?.databaseOverride ?? "postgres",
      }),
    );
    mocks.dbScripts.push({
      queryOne: {
        data_directory: path.resolve(rootDir, "data", "postgres"),
      },
    });

    await expect(ensureBundledPostgresRuntime(buildConfig(rootDir))).resolves.toBeUndefined();

    expect(mocks.clients).toHaveLength(1);
    expect(mocks.closedClients).toBe(1);
  });

  it("blocks when the configured port belongs to a different Postgres data root", async () => {
    const rootDir = await makeTempDir();
    mocks.dbScripts.push({
      queryOne: {
        data_directory: path.resolve(rootDir, "..", "other-postgres"),
      },
    });

    await expect(ensureBundledPostgresRuntime(buildConfig(rootDir))).rejects.toThrow(
      "is reachable but does not belong to this runtime root",
    );
    expect(mocks.execFileSync).not.toHaveBeenCalled();
  });

  it("blocks unreachable bundled Postgres when autostart is disabled", async () => {
    const rootDir = await makeTempDir();
    mocks.dbScripts.push({ queryOne: new Error("ECONNREFUSED") });

    await expect(ensureBundledPostgresRuntime(buildConfig(rootDir, { autoStart: false }))).rejects.toThrow(
      "autoStart is disabled",
    );
    expect(mocks.execFileSync).not.toHaveBeenCalled();
  });

  it("starts and stops a new Docker-backed runtime when native binaries are unavailable", async () => {
    const rootDir = await makeTempDir();
    mockHardenedRunningDockerContainer(rootDir);
    mocks.dbScripts.push(
      { queryOne: new Error("ECONNREFUSED") },
      { queryOne: { data_directory: "/var/lib/postgresql/data" } },
      { queryOne: { present: 1 } },
    );
    mocks.dockerStates.push("", "running");

    const handle = await ensureBundledPostgresRuntime(buildConfig(rootDir));

    expect(handle?.strategy).toBe("docker");
    expect(mocks.execFileSync).toHaveBeenCalledWith(
      "docker",
      expect.arrayContaining(["run", "--detach", "--publish", "127.0.0.1:45432:5432"]),
      expect.any(Object),
    );

    await handle?.stop();
    expect(mocks.execFile).toHaveBeenCalledWith(
      "docker",
      ["stop", "--time", "300", buildBundledDockerContainerName(rootDir)],
      expect.objectContaining({ timeout: 310_000 }),
      expect.any(Function),
    );
  });

  it("starts an existing stopped Docker container and reports shutdown failures", async () => {
    const rootDir = await makeTempDir();
    mockHardenedRunningDockerContainer(rootDir);
    mocks.dbScripts.push(
      { queryOne: new Error("ECONNREFUSED") },
      { queryOne: { data_directory: "/var/lib/postgresql/data" } },
      { queryOne: { present: 1 } },
    );
    mocks.dockerStates.push("exited", "running");
    mocks.execFileSync.mockImplementation((command: string, args: string[]) => {
      if (command === "docker" && args[0] === "info") {
        return "";
      }
      if (command === "docker" && args[0] === "ps") {
        return args.includes("--all") ? (mocks.dockerStates.shift() ?? "") : mocks.dockerRunningNames.join("\n");
      }
      if (command === "docker" && args[0] === "inspect" && args.includes("{{json .Mounts}}")) {
        const containerName = args.at(-1) ?? "";
        const source = mocks.dockerMountSources.get(containerName);
        return JSON.stringify(source ? [{ Destination: "/var/lib/postgresql/data", Source: source }] : []);
      }
      if (command === "docker" && args[0] === "inspect") {
        return JSON.stringify([
          {
            State: { Running: false },
            Config: { Env: ["POSTGRES_HOST_AUTH_METHOD=scram-sha-256"] },
            HostConfig: {
              PortBindings: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "45432" }] },
            },
            NetworkSettings: { Ports: {} },
          },
        ]);
      }
      if (command === "docker" && args[0] === "stop") {
        throw new Error("already stopped");
      }
      return "";
    });

    const handle = await ensureBundledPostgresRuntime(buildConfig(rootDir));

    expect(handle?.strategy).toBe("docker");
    expect(mocks.execFileSync).toHaveBeenCalledWith("docker", expect.arrayContaining(["start"]), expect.any(Object));
    await expect(handle?.stop()).rejects.toThrow("docker shutdown failed");
  });

  it("fails once with an operator repair command for an unsafe stopped container", async () => {
    const rootDir = await makeTempDir();
    const containerName = buildBundledDockerContainerName(rootDir);
    mocks.dbScripts.push({ queryOne: new Error("ECONNREFUSED") });
    mocks.dockerStates.push("exited");
    mocks.execFileSync.mockImplementation((command: string, args: string[]) => {
      if (command === "docker" && args[0] === "info") {
        return "";
      }
      if (command === "docker" && args[0] === "ps") {
        return args.includes("--all") ? (mocks.dockerStates.shift() ?? "") : "";
      }
      if (command === "docker" && args[0] === "inspect") {
        return JSON.stringify([
          {
            State: { Running: false },
            Config: { Env: ["POSTGRES_PASSWORD=secret"] },
            HostConfig: {
              PortBindings: { "5432/tcp": [{ HostIp: "0.0.0.0", HostPort: "45432" }] },
            },
            NetworkSettings: { Ports: {} },
          },
        ]);
      }
      return "";
    });

    const action = ensureBundledPostgresRuntime(buildConfig(rootDir));

    await expect(action).rejects.toBeInstanceOf(NonRetryableStartupError);
    await expect(action).rejects.toThrow(`Run: docker rm ${containerName}`);
    await expect(action).rejects.toThrow("GoatCitadel will not remove or recreate an existing container automatically");
    expect(mocks.execFileSync).not.toHaveBeenCalledWith("docker", expect.arrayContaining(["rm"]), expect.anything());
  });

  it("fails clearly when neither native binaries nor Docker are available", async () => {
    const rootDir = await makeTempDir();
    mocks.dbScripts.push({ queryOne: new Error("ECONNREFUSED") });
    mocks.execFileSync.mockImplementation((command: string, args: string[]) => {
      if (command === "docker" && args[0] === "info") {
        throw new Error("docker unavailable");
      }
      return "";
    });

    const action = ensureBundledPostgresRuntime(buildConfig(rootDir));

    await expect(action).rejects.toThrow("no managed runtime backend is available");
    // Neither backend can appear without operator action, so the dev supervisor
    // must stop instead of burning its restart budget on a retry loop.
    await expect(action).rejects.toBeInstanceOf(NonRetryableStartupError);
    // Docker is the default backend, not a prerequisite. Operators without it
    // must be told about every escape hatch, not just binDir.
    await expect(action).rejects.toThrow("bundledPostgres.binDir");
    await expect(action).rejects.toThrow('postgres.mode to "managed"');
    await expect(action).rejects.toThrow('driver to "sqlite"');
  });

  it("names a skipped PostgreSQL 15 install when no backend is available", async () => {
    const rootDir = await makeTempDir();
    const bin15 = await writeFakePostgresInstall(path.join(await makeTempDir(), "15", "bin"));
    process.env.PATH = bin15;
    mocks.dbScripts.push({ queryOne: new Error("ECONNREFUSED") });
    mocks.execFileSync.mockImplementation((command: string, args: string[]) => {
      if (command === "docker" && args[0] === "info") {
        throw new Error("docker unavailable");
      }
      return "";
    });

    const action = ensureBundledPostgresRuntime(buildConfig(rootDir));

    await expect(action).rejects.toThrow(`GoatCitadel needs PostgreSQL 16 or newer. Found PostgreSQL 15 at ${bin15}`);
    await expect(action).rejects.toBeInstanceOf(NonRetryableStartupError);
    await expect(action).rejects.toThrow("no managed runtime backend is available");
  });

  it("names a skipped PostgreSQL 15 install in the native-tools-unavailable refusal", async () => {
    const rootDir = await makeTempDir();
    const bin15 = await writeFakePostgresInstall(path.join(await makeTempDir(), "15", "bin"));
    process.env.PATH = bin15;

    const message = __bundledPostgresRuntimeInternals.buildNativeCommandsUnavailableMessage(
      buildConfig(rootDir, { binDir: "auto" }),
    );

    // The refusal also lists any real old install on the host, so assert only the synthetic one (PATH entries come first).
    const firstLine = message.split("\n")[0] ?? "";
    expect(firstLine.startsWith("GoatCitadel needs PostgreSQL 16 or newer. Found ")).toBe(true);
    expect(firstLine).toContain(`PostgreSQL 15 at ${bin15}`);
    expect(message).toContain("Bundled Postgres native backend is required but unavailable.");
  });

  it("fails fast with a plain reason when another program holds the port (U-FR-015)", async () => {
    const rootDir = await makeTempDir();
    mocks.dbScripts.push({ queryOne: new Error("ECONNREFUSED") });
    mocks.tcpPortAcceptsConnections.mockResolvedValue(true);

    const action = ensureBundledPostgresRuntime(buildConfig(rootDir));

    await expect(action).rejects.toBeInstanceOf(NonRetryableStartupError);
    await expect(action).rejects.toThrow("GOATCITADEL_BUNDLED_POSTGRES_PORT");
    await expect(action).rejects.toSatisfy(
      (error) =>
        readOperatorSummary(error) ===
        __bundledPostgresRuntimeInternals.bundledPostgresOperatorSummary("port_held", 45432),
    );
    // Detect and report only: nothing was started, stopped or freed.
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it("does not call the port held when this root's named container is running but its mount path differs", async () => {
    const rootDir = await makeTempDir();
    // The name lookup says running; the mount lookup finds nothing (another path form).
    mocks.dockerStates.push("running", "running");
    mocks.dbScripts.push({ queryOne: new Error("ECONNREFUSED") });
    mocks.tcpPortAcceptsConnections.mockResolvedValue(true);

    const action = ensureBundledPostgresRuntime(buildConfig(rootDir, { startTimeoutMs: 50 }));

    // Whatever the start then does, it is not refused as another program holding the port.
    await action.catch(() => undefined);
    await expect(action).rejects.not.toSatisfy((error) => readOperatorSummary(error)?.includes("another program"));
  });

  it("does not call the port held while this root's named container is still starting or just stopped", async () => {
    const rootDir = await makeTempDir();
    mocks.dockerStates.push("exited", "exited");
    mocks.dbScripts.push({ queryOne: new Error("ECONNREFUSED") });
    mocks.tcpPortAcceptsConnections.mockResolvedValue(true);

    const action = ensureBundledPostgresRuntime(buildConfig(rootDir, { startTimeoutMs: 50 }));

    await action.catch(() => undefined);
    await expect(action).rejects.not.toSatisfy((error) => readOperatorSummary(error)?.includes("another program"));
  });

  it("does not call the port held when a postmaster.pid is left in this install's data directory", async () => {
    const rootDir = await makeTempDir();
    const dataDir = path.resolve(rootDir, "data", "postgres");
    await fs.mkdir(dataDir, { recursive: true });
    // A pid that is not alive (for example one that lived inside a container).
    await fs.writeFile(path.join(dataDir, "postmaster.pid"), "2147483646\n", "utf8");
    mocks.dbScripts.push({ queryOne: new Error("ECONNREFUSED") });
    mocks.tcpPortAcceptsConnections.mockResolvedValue(true);

    const action = ensureBundledPostgresRuntime(buildConfig(rootDir, { startTimeoutMs: 50 }));

    await action.catch(() => undefined);
    await expect(action).rejects.not.toSatisfy((error) => readOperatorSummary(error)?.includes("another program"));
  });

  it("still calls the port held for a foreign holder when no container of this root's name exists", async () => {
    const rootDir = await makeTempDir();
    mocks.dockerRunningNames.push("goatcitadel-postgres-someone-else");
    mocks.dbScripts.push({ queryOne: new Error("ECONNREFUSED") });
    mocks.tcpPortAcceptsConnections.mockResolvedValue(true);

    const action = ensureBundledPostgresRuntime(buildConfig(rootDir));

    await expect(action).rejects.toSatisfy((error) => readOperatorSummary(error)?.includes("another program"));
  });

  it("auto-discovers a local PostgreSQL install for a fresh data directory instead of using Docker", async () => {
    const rootDir = await makeTempDir();
    await putFakePostgresInstallOnPath();
    mocks.dbScripts.push(
      { queryOne: new Error("ECONNREFUSED") },
      { queryOne: { data_directory: path.resolve(rootDir, "data", "postgres") } },
      { queryOne: { present: 1 } },
    );

    const handle = await ensureBundledPostgresRuntime(buildConfig(rootDir, { binDir: "auto" }));

    expect(handle?.strategy).toBe("native");
    expect(mocks.execFileSync).not.toHaveBeenCalledWith("docker", expect.arrayContaining(["run"]), expect.anything());
  });

  it("restarts an auto-discovered native-owned cluster natively instead of falling through to Docker", async () => {
    const rootDir = await makeTempDir();
    await putFakePostgresInstallOnPath();
    const dataDir = path.resolve(rootDir, "data", "postgres");
    mocks.dbScripts.push(
      { queryOne: new Error("ECONNREFUSED") },
      { queryOne: { data_directory: dataDir } },
      { queryOne: { present: 1 } },
    );

    const firstHandle = await ensureBundledPostgresRuntime(buildConfig(rootDir, { binDir: "auto" }));

    expect(firstHandle?.strategy).toBe("native");
    await expect(fs.readFile(path.join(dataDir, ".goatcitadel-native-bundled-postgres"), "utf8")).resolves.toContain(
      "backend=native",
    );

    await fs.writeFile(path.join(dataDir, "PG_VERSION"), "16", "utf8");
    mocks.execFileSync.mockClear();
    mocks.spawn.mockClear();
    mocks.dbScripts.push(
      { queryOne: new Error("ECONNREFUSED") },
      { queryOne: { data_directory: dataDir } },
      { queryOne: { present: 1 } },
    );

    const secondHandle = await ensureBundledPostgresRuntime(buildConfig(rootDir, { binDir: "auto" }));

    expect(secondHandle?.strategy).toBe("native");
    expect(mocks.spawn).toHaveBeenCalledWith(
      expect.stringContaining(nativeExecutableName("pg_ctl")),
      [
        "-D",
        dataDir,
        "-l",
        path.join(rootDir, "data", "logs", "goatcitadel-postgres.log"),
        "start",
        "-W",
        "-o",
        "-h 127.0.0.1 -p 45432",
      ],
      { detached: process.platform === "win32", stdio: "ignore", windowsHide: true },
    );
    expect(mocks.execFileSync).not.toHaveBeenCalledWith("docker", expect.arrayContaining(["run"]), expect.anything());
  });

  it("stops an auto-started native runtime when readiness fails before returning the handle", async () => {
    const rootDir = await makeTempDir();
    await putFakePostgresInstallOnPath();
    mocks.dbScripts.push({ queryOne: new Error("ECONNREFUSED") }, { queryOne: new Error("still not ready") });

    const action = ensureBundledPostgresRuntime(buildConfig(rootDir, { binDir: "auto", startTimeoutMs: 1 }));

    await expect(action).rejects.toThrow("Bundled Postgres did not become reachable");
    expect(mocks.execFile).toHaveBeenCalledWith(
      expect.stringContaining(nativeExecutableName("pg_ctl")),
      expect.arrayContaining(["stop"]),
      expect.anything(),
      expect.any(Function),
    );
    expect(mocks.execFileSync).not.toHaveBeenCalledWith("docker", expect.arrayContaining(["run"]), expect.anything());
  });

  it("initialises an auto-discovered cluster with password auth rather than trust", async () => {
    const rootDir = await makeTempDir();
    await putFakePostgresInstallOnPath();
    mocks.dbScripts.push(
      { queryOne: new Error("ECONNREFUSED") },
      { queryOne: { data_directory: path.resolve(rootDir, "data", "postgres") } },
      { queryOne: { present: 1 } },
    );

    await ensureBundledPostgresRuntime(buildConfig(rootDir, { binDir: "auto" }));

    const initdbArgs = mocks.execFileSync.mock.calls.find(([command]) => String(command).includes("initdb"))?.[1] as
      | string[]
      | undefined;
    expect(initdbArgs).toEqual(expect.arrayContaining(["-A", "scram-sha-256"]));
    expect(initdbArgs).not.toEqual(expect.arrayContaining(["trust"]));
    // The generated superuser password must actually be handed to initdb,
    // otherwise scram-sha-256 leaves the cluster unusable.
    expect(initdbArgs).toEqual(expect.arrayContaining(["--pwfile"]));
  });

  it("leaves an already-initialised (Docker-created) cluster to Docker instead of adopting it natively", async () => {
    const rootDir = await makeTempDir();
    await putFakePostgresInstallOnPath();
    // A cluster initialised by postgres:16-alpine cannot be started by a native
    // host binary, so auto-discovery must stand down and let Docker keep it.
    const dataDir = path.resolve(rootDir, "data", "postgres");
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(path.join(dataDir, "PG_VERSION"), "16", "utf8");
    mockHardenedRunningDockerContainer(rootDir);
    mocks.dbScripts.push(
      { queryOne: new Error("ECONNREFUSED") },
      { queryOne: { data_directory: "/var/lib/postgresql/data" } },
      { queryOne: { present: 1 } },
    );
    mocks.dockerStates.push("", "running");

    const handle = await ensureBundledPostgresRuntime(buildConfig(rootDir, { binDir: "auto" }));

    expect(handle?.strategy).toBe("docker");
    expect(mocks.execFileSync).not.toHaveBeenCalledWith(
      expect.stringContaining("initdb"),
      expect.anything(),
      expect.anything(),
    );
  });

  it("keeps an explicit binDir fail-closed instead of silently falling back to Docker", async () => {
    const rootDir = await makeTempDir();
    const binDir = await writeFakePostgresInstall(path.join(await makeTempDir(), "bin"));
    mocks.dbScripts.push({ queryOne: new Error("ECONNREFUSED") }, { queryOne: new Error("ECONNREFUSED") });
    mocks.spawn.mockImplementation(() => mockPgCtlExit(1));

    await expect(ensureBundledPostgresRuntime(buildConfig(rootDir, { binDir }))).rejects.toThrow();
    expect(mocks.execFileSync).not.toHaveBeenCalledWith("docker", expect.arrayContaining(["run"]), expect.anything());
  });

  it("fails closed when an explicit binDir does not contain server commands", async () => {
    const rootDir = await makeTempDir();
    const binDir = path.join(rootDir, "missing-pg-bin");
    mocks.dbScripts.push({ queryOne: new Error("ECONNREFUSED") });

    const action = ensureBundledPostgresRuntime(buildConfig(rootDir, { binDir }));

    await expect(action).rejects.toBeInstanceOf(NonRetryableStartupError);
    await expect(action).rejects.toThrow("native backend is required but unavailable");
    await expect(action).rejects.toThrow(binDir);
    expect(mocks.execFileSync).not.toHaveBeenCalledWith("docker", expect.arrayContaining(["run"]), expect.anything());
  });

  it("accepts native pg_ctl startup failures when the fallback probe reaches the expected data directory", async () => {
    const rootDir = await makeTempDir();
    const binDir = path.join(rootDir, "pg-bin");
    await fs.mkdir(binDir, { recursive: true });
    const extension = process.platform === "win32" ? ".exe" : "";
    const initdb = path.join(binDir, `initdb${extension}`);
    const pgCtl = path.join(binDir, `pg_ctl${extension}`);
    await fs.writeFile(initdb, "", "utf8");
    await fs.writeFile(pgCtl, "", "utf8");

    mocks.spawn.mockImplementation(() => mockPgCtlExit(1));
    mocks.execFileSync.mockImplementation((command: string, args: string[]) => {
      if (command === pgCtl && args.includes("stop")) {
        throw new Error("already stopped");
      }
      return "";
    });
    mocks.dbScripts.push(
      { queryOne: new Error("ECONNREFUSED") },
      { queryOne: { data_directory: path.resolve(rootDir, "data", "postgres") } },
      { queryOne: { data_directory: path.resolve(rootDir, "data", "postgres") } },
      { queryOne: { present: 1 } },
    );

    const handle = await ensureBundledPostgresRuntime(buildConfig(rootDir, { binDir: "pg-bin" }));

    expect(handle?.strategy).toBe("native");
    expect(mocks.execFileSync).toHaveBeenCalledWith(
      initdb,
      [
        "-D",
        path.resolve(rootDir, "data", "postgres"),
        "-U",
        "postgres",
        "-A",
        "scram-sha-256",
        "--pwfile",
        path.resolve(rootDir, "data/secrets/postgres-bundled-password"),
        "--encoding",
        "UTF8",
      ],
      expect.any(Object),
    );

    await expect(handle?.stop()).rejects.toThrow("native shutdown failed");
    expect(mocks.execFile).toHaveBeenCalledWith(
      pgCtl,
      ["-D", path.resolve(rootDir, "data", "postgres"), "-w", "-t", "300", "stop", "-m", "fast"],
      expect.objectContaining({ timeout: 310_000 }),
      expect.any(Function),
    );
  });

  it("treats Docker inspect failures as a missing container", async () => {
    const rootDir = await makeTempDir();
    mockHardenedRunningDockerContainer(rootDir);
    mocks.dbScripts.push(
      { queryOne: new Error("ECONNREFUSED") },
      { queryOne: { data_directory: "/var/lib/postgresql/data" } },
      { queryOne: { present: 1 } },
    );
    let dockerPsCalls = 0;
    mocks.execFileSync.mockImplementation((command: string, args: string[]) => {
      if (command === "docker" && args[0] === "info") {
        return "";
      }
      if (command === "docker" && args[0] === "ps") {
        dockerPsCalls += 1;
        if (args.includes("--all") && dockerPsCalls === 1) {
          throw new Error("docker ps failed");
        }
        return args.includes("--all") ? "" : mocks.dockerRunningNames.join("\n");
      }
      if (command === "docker" && args[0] === "inspect" && args.includes("{{json .Mounts}}")) {
        const containerName = args.at(-1) ?? "";
        const source = mocks.dockerMountSources.get(containerName);
        return JSON.stringify(source ? [{ Destination: "/var/lib/postgresql/data", Source: source }] : []);
      }
      return "";
    });

    const handle = await ensureBundledPostgresRuntime(buildConfig(rootDir));

    expect(handle?.strategy).toBe("docker");
    expect(mocks.execFileSync).toHaveBeenCalledWith(
      "docker",
      expect.arrayContaining(["run", "--detach"]),
      expect.any(Object),
    );
  });

  it("fails closed instead of falling back to Docker when configured native startup fails", async () => {
    const rootDir = await makeTempDir();
    const binDir = path.join(rootDir, "pg-bin");
    await fs.mkdir(binDir, { recursive: true });
    const extension = process.platform === "win32" ? ".exe" : "";
    const initdb = path.join(binDir, `initdb${extension}`);
    const pgCtl = path.join(binDir, `pg_ctl${extension}`);
    await fs.writeFile(initdb, "", "utf8");
    await fs.writeFile(pgCtl, "", "utf8");
    mocks.spawn.mockImplementation(() => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("error", new Error("pg_ctl native start failed")));
      return child;
    });
    mocks.dbScripts.push(
      { queryOne: new Error("ECONNREFUSED") },
      { queryOne: new Error("still refused after native failure") },
      { queryOne: { data_directory: "/var/lib/postgresql/data" } },
      { queryOne: { present: 1 } },
    );

    await expect(ensureBundledPostgresRuntime(buildConfig(rootDir, { binDir: "pg-bin" }))).rejects.toThrow(
      /pg_ctl native start failed/,
    );
    expect(mocks.execFileSync).not.toHaveBeenCalledWith(
      "docker",
      expect.arrayContaining(["run", "--detach"]),
      expect.any(Object),
    );
  });

  it("rethrows native startup failures when the fallback probe cannot reach the expected runtime", async () => {
    const rootDir = await makeTempDir();
    const binDir = path.join(rootDir, "pg-bin");
    await fs.mkdir(binDir, { recursive: true });
    const extension = process.platform === "win32" ? ".exe" : "";
    const initdb = path.join(binDir, `initdb${extension}`);
    const pgCtl = path.join(binDir, `pg_ctl${extension}`);
    await fs.writeFile(initdb, "", "utf8");
    await fs.writeFile(pgCtl, "", "utf8");
    mocks.spawn.mockImplementation(() => mockPgCtlExit(1));
    mocks.dbScripts.push({ queryOne: new Error("ECONNREFUSED") }, { queryOne: new Error("still refused") });
    await fs.mkdir(path.join(rootDir, "data", "logs"), { recursive: true });
    await fs.writeFile(
      path.join(rootDir, "data", "logs", "goatcitadel-postgres.log"),
      'older line\ncould not bind IPv4 address "127.0.0.1": Permission denied\n',
      "utf8",
    );

    const action = ensureBundledPostgresRuntime(buildConfig(rootDir, { binDir: "pg-bin" }));
    await expect(action).rejects.toThrow("Native bundled Postgres failed to start on 127.0.0.1:45432");
    await expect(action).rejects.toThrow("pg_ctl start exited with code 1");
    await expect(action).rejects.toThrow("could not bind IPv4 address");
    await expect(action).rejects.toThrow("GOATCITADEL_BUNDLED_POSTGRES_PORT");
    // No postmaster runs from this data directory, so there is nothing to stop.
    expect(pgCtlStopCalls()).toHaveLength(0);
  });
});

describe("bundled postgres startup that fails after launching a server", () => {
  it("stops nothing when the Docker container never started", async () => {
    const rootDir = await makeTempDir();
    mocks.dbScripts.push({ queryOne: new Error("ECONNREFUSED") });
    mocks.dockerStates.push("");
    failCommand((command, args) => command === "docker" && args[0] === "run", new Error("docker run failed"));

    const failure = await ensureBundledPostgresRuntime(buildConfig(rootDir)).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe("docker run failed");
    expect(isBundledPostgresLeftRunningError(failure)).toBe(false);
    expect(dockerStopCalls()).toHaveLength(0);
  });

  it("stops a new Docker container that never becomes ready", async () => {
    const rootDir = await makeTempDir();
    mockHardenedRunningDockerContainer(rootDir);
    mocks.dbScripts.push({ queryOne: new Error("ECONNREFUSED") }, { queryOne: new Error("still starting") });
    mocks.dockerStates.push("", "running");

    const failure = await ensureBundledPostgresRuntime(buildConfig(rootDir, { startTimeoutMs: 1 })).catch(
      (error: unknown) => error,
    );

    expect((failure as Error).message).toContain("Bundled Postgres did not become reachable");
    expect(isBundledPostgresLeftRunningError(failure)).toBe(false);
    expect(dockerStopCalls()).toEqual([
      [
        "docker",
        ["stop", "--time", "300", buildBundledDockerContainerName(rootDir)],
        expect.anything(),
        expect.any(Function),
      ],
    ]);
  });

  it("stops a new Docker container when the app database cannot be created", async () => {
    const rootDir = await makeTempDir();
    mockHardenedRunningDockerContainer(rootDir);
    mocks.dbScripts.push(
      { queryOne: new Error("ECONNREFUSED") },
      { queryOne: { data_directory: "/var/lib/postgresql/data" } },
      { queryOne: undefined, query: new Error("permission denied to create database") },
    );
    mocks.dockerStates.push("", "running");

    const failure = await ensureBundledPostgresRuntime(buildConfig(rootDir)).catch((error: unknown) => error);

    expect((failure as Error).message).toBe("permission denied to create database");
    expect(isBundledPostgresLeftRunningError(failure)).toBe(false);
    expect(dockerStopCalls()).toHaveLength(1);
  });

  it("restarts a stopped Docker container and stops it again when it never becomes ready", async () => {
    const rootDir = await makeTempDir();
    mockHardenedRunningDockerContainer(rootDir);
    mocks.dbScripts.push({ queryOne: new Error("ECONNREFUSED") }, { queryOne: new Error("still starting") });
    mocks.dockerStates.push("exited", "running");

    const failure = await ensureBundledPostgresRuntime(buildConfig(rootDir, { startTimeoutMs: 1 })).catch(
      (error: unknown) => error,
    );

    expect((failure as Error).message).toContain("Bundled Postgres did not become reachable");
    expect(mocks.execFileSync).toHaveBeenCalledWith("docker", expect.arrayContaining(["start"]), expect.any(Object));
    expect(dockerStopCalls()).toHaveLength(1);
  });

  it("leaves an already running Docker container alone when startup fails", async () => {
    const rootDir = await makeTempDir();
    mockHardenedRunningDockerContainer(rootDir);
    mocks.dbScripts.push({ queryOne: new Error("ECONNREFUSED") }, { queryOne: new Error("still starting") });
    mocks.dockerStates.push("running", "running");

    const failure = await ensureBundledPostgresRuntime(buildConfig(rootDir, { startTimeoutMs: 1 })).catch(
      (error: unknown) => error,
    );

    expect((failure as Error).message).toContain("Bundled Postgres did not become reachable");
    expect(isBundledPostgresLeftRunningError(failure)).toBe(false);
    expect(dockerStopCalls()).toHaveLength(0);
  });

  it("stops a new Docker container when its password file cannot be removed", async () => {
    const rootDir = await makeTempDir();
    mockHardenedRunningDockerContainer(rootDir);
    mocks.dbScripts.push({ queryOne: new Error("ECONNREFUSED") });
    mocks.dockerStates.push("");
    const realRm = fs.rm;
    const envDirs: string[] = [];
    const rm = vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
      if (path.basename(String(target)).startsWith("goatcitadel-bundled-postgres-env-")) {
        envDirs.push(String(target));
        throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      }
      return realRm(target, options);
    });

    try {
      const failure = await ensureBundledPostgresRuntime(buildConfig(rootDir)).catch((error: unknown) => error);

      expect((failure as Error).message).toContain("EBUSY");
      expect(isBundledPostgresLeftRunningError(failure)).toBe(false);
      expect(envDirs).toHaveLength(1);
      expect(dockerStopCalls()).toHaveLength(1);
    } finally {
      rm.mockRestore();
      await Promise.all(envDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
    }
  });

  it("says PostgreSQL may still be running when a new Docker container cannot be stopped", async () => {
    const rootDir = await makeTempDir();
    mockHardenedRunningDockerContainer(rootDir);
    mocks.dbScripts.push({ queryOne: new Error("ECONNREFUSED") }, { queryOne: new Error("still starting") });
    mocks.dockerStates.push("", "running");
    failCommand(
      (command, args) => command === "docker" && args[0] === "stop",
      new Error("Cannot connect to the Docker daemon"),
    );

    const failure = await ensureBundledPostgresRuntime(buildConfig(rootDir, { startTimeoutMs: 1 })).catch(
      (error: unknown) => error,
    );

    expect(isBundledPostgresLeftRunningError(failure)).toBe(true);
    const error = failure as Error;
    expect(error.message).toContain("Bundled Postgres did not become reachable");
    expect(error.message).toContain("may still be running");
    expect(error.message).toContain("docker shutdown failed");
    expect(error.message).toContain("Cannot connect to the Docker daemon");
    expect((error.cause as Error).message).toContain("Bundled Postgres did not become reachable");
    expect(readOperatorSummary(error)).toBe(readOperatorSummary(error.cause));
    expect(readOperatorSummary(error)).toBeTruthy();
    expect(dockerStopCalls()).toHaveLength(1);
  });

  it("says PostgreSQL may still be running when a native server it started cannot be stopped", async () => {
    const rootDir = await makeTempDir();
    await putFakePostgresInstallOnPath();
    mocks.dbScripts.push({ queryOne: new Error("ECONNREFUSED") }, { queryOne: new Error("still not ready") });
    failCommand(
      (command, args) => command.includes("pg_ctl") && args.includes("stop"),
      new Error("pg_ctl: could not send stop signal"),
    );

    const failure = await ensureBundledPostgresRuntime(
      buildConfig(rootDir, { binDir: "auto", startTimeoutMs: 1 }),
    ).catch((error: unknown) => error);

    expect(isBundledPostgresLeftRunningError(failure)).toBe(true);
    expect((failure as Error).message).toContain("Bundled Postgres did not become reachable");
    expect((failure as Error).message).toContain("native shutdown failed");
    expect(pgCtlStopCalls()).toHaveLength(1);
    // A native server may still hold the port, so Docker is not tried.
    expect(mocks.execFileSync).not.toHaveBeenCalledWith("docker", expect.arrayContaining(["run"]), expect.anything());
  });

  it("does not fall back to Docker after a native server it started cannot be stopped, even without the native marker", async () => {
    const rootDir = await makeTempDir();
    await putFakePostgresInstallOnPath();
    const marker = path.resolve(rootDir, "data", "postgres", ".goatcitadel-native-bundled-postgres");
    mocks.dbScripts.push({ queryOne: new Error("ECONNREFUSED") }, { queryOne: new Error("still not ready") });
    failCommand((command, args) => {
      if (!command.includes("pg_ctl") || !args.includes("stop")) {
        return false;
      }
      // Without the marker, only the error can say a native server may still be running.
      rmSync(marker, { force: true });
      return true;
    }, new Error("pg_ctl: could not send stop signal"));

    const failure = await ensureBundledPostgresRuntime(
      buildConfig(rootDir, { binDir: "auto", startTimeoutMs: 1 }),
    ).catch((error: unknown) => error);

    expect(isBundledPostgresLeftRunningError(failure)).toBe(true);
    expect(mocks.execFileSync).not.toHaveBeenCalledWith("docker", expect.arrayContaining(["run"]), expect.anything());
  });

  it("stops a native server it started when the native backend marker cannot be written", async () => {
    const rootDir = await makeTempDir();
    await writeFakePostgresInstall(path.join(rootDir, "pg-bin"));
    const dataDir = await writeInitializedCluster(rootDir);
    // A directory where the marker file belongs makes writing it fail after pg_ctl started the server.
    await fs.mkdir(path.join(dataDir, ".goatcitadel-native-bundled-postgres"));
    mocks.dbScripts.push({ queryOne: new Error("ECONNREFUSED") });

    const failure = await ensureBundledPostgresRuntime(buildConfig(rootDir, { binDir: "pg-bin" })).catch(
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(Error);
    expect(isBundledPostgresLeftRunningError(failure)).toBe(false);
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(pgCtlStopCalls()).toEqual([
      [
        expect.stringContaining(nativeExecutableName("pg_ctl")),
        ["-D", dataDir, "-w", "-t", "300", "stop", "-m", "fast"],
        expect.anything(),
        expect.any(Function),
      ],
    ]);
  });

  it("stops a postmaster that a failed pg_ctl start left running", async () => {
    const rootDir = await makeTempDir();
    await writeFakePostgresInstall(path.join(rootDir, "pg-bin"));
    const dataDir = await writeInitializedCluster(rootDir);
    mocks.spawn.mockImplementation(() => {
      // The launcher fails after the postmaster it started wrote its lock file.
      writeFileSync(path.join(dataDir, "postmaster.pid"), `${process.pid}\n${dataDir}\n`, "utf8");
      return mockPgCtlExit(1);
    });
    mocks.dbScripts.push({ queryOne: new Error("ECONNREFUSED") }, { queryOne: new Error("still refused") });

    const failure = await ensureBundledPostgresRuntime(buildConfig(rootDir, { binDir: "pg-bin" })).catch(
      (error: unknown) => error,
    );

    expect((failure as Error).message).toContain("Native bundled Postgres failed to start");
    expect(isBundledPostgresLeftRunningError(failure)).toBe(false);
    expect(pgCtlStopCalls()).toHaveLength(1);
  });

  it("says PostgreSQL may still be running when a postmaster left by a failed pg_ctl start cannot be stopped", async () => {
    const rootDir = await makeTempDir();
    await writeFakePostgresInstall(path.join(rootDir, "pg-bin"));
    const dataDir = await writeInitializedCluster(rootDir);
    mocks.spawn.mockImplementation(() => {
      writeFileSync(path.join(dataDir, "postmaster.pid"), `${process.pid}\n${dataDir}\n`, "utf8");
      return mockPgCtlExit(1);
    });
    mocks.dbScripts.push({ queryOne: new Error("ECONNREFUSED") }, { queryOne: new Error("still refused") });
    failCommand(
      (command, args) => command.includes("pg_ctl") && args.includes("stop"),
      new Error("pg_ctl: server does not shut down"),
    );

    const failure = await ensureBundledPostgresRuntime(buildConfig(rootDir, { binDir: "pg-bin" })).catch(
      (error: unknown) => error,
    );

    expect(isBundledPostgresLeftRunningError(failure)).toBe(true);
    expect((failure as Error).message).toContain("Native bundled Postgres failed to start");
    expect((failure as Error).message).toContain("server does not shut down");
  });
});

describe.skipIf(process.platform !== "win32")("running installed Windows PostgreSQL recovery", () => {
  let closeRecovery: ReturnType<typeof startInstalledNativePostgresRecovery>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    mocks.probeBundledPostgresTcpPort.mockReset();
    mocks.probeBundledPostgresTcpPort.mockResolvedValue("refused");
    mocks.resolveGatewayPostgresConnectionOptions.mockReturnValue({ host: "127.0.0.1", port: 45432 });
  });

  afterEach(async () => {
    try {
      await closeRecovery?.();
    } finally {
      closeRecovery = undefined;
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it("restarts the same initialized cluster once and closes its recovery timer", async () => {
    const { config, dataDir, logFile, pgCtl, pidFile } = await prepareRecoveryFixture();
    closeRecovery = startInstalledNativePostgresRecovery(config, () => true);
    await runRecoveryCheck(0);
    expect(mocks.spawn).not.toHaveBeenCalled();

    await fs.unlink(pidFile);
    await runRecoveryCheck();
    expect(mocks.spawn).not.toHaveBeenCalled();
    await runRecoveryCheck();

    expect(mocks.spawn).toHaveBeenCalledExactlyOnceWith(
      pgCtl,
      ["-D", dataDir, "-l", logFile, "start", "-w", "-t", "7", "-o", "-h 127.0.0.1 -p 45432"],
      { detached: true, stdio: "ignore", windowsHide: true },
    );
    await runRecoveryCheck();
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(mocks.clients).toHaveLength(0);

    await closeRecovery?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("requires a refused port, an unchanged cluster identifier and open runtime admission", async () => {
    const { config, pidFile, readControl } = await prepareRecoveryFixture();
    let accepting = true;
    closeRecovery = startInstalledNativePostgresRecovery(config, () => accepting);
    await runRecoveryCheck(0);
    await fs.unlink(pidFile);
    await runRecoveryCheck();

    mocks.probeBundledPostgresTcpPort.mockResolvedValue("accepting");
    await runRecoveryCheck();
    mocks.probeBundledPostgresTcpPort.mockResolvedValue("unknown");
    await runRecoveryCheck();
    mocks.probeBundledPostgresTcpPort.mockResolvedValue("refused");
    readControl.mockReturnValue("Database system identifier: 101\n");
    await runRecoveryCheck();
    readControl.mockReturnValue("Database system identifier: 100\n");
    accepting = false;
    await runRecoveryCheck();

    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("bounds launch failures to three attempts while the same outage continues", async () => {
    const { config, pidFile } = await prepareRecoveryFixture();
    mocks.spawn.mockImplementation(() => mockPgCtlExit(1));
    closeRecovery = startInstalledNativePostgresRecovery(config, () => true);
    await runRecoveryCheck(0);
    await fs.unlink(pidFile);
    await runRecoveryCheck();
    await runRecoveryCheck();
    expect(mocks.spawn).toHaveBeenCalledTimes(1);

    // Each step also waits for that real filesystem check to complete.
    for (let index = 0; index < 31; index += 1) await runRecoveryCheck();
    expect(mocks.spawn).toHaveBeenCalledTimes(3);
  });

  it("never arms for an external connection, missing native marker or disabled autostart", async () => {
    const { config, dataDir, rootDir, pgCtl } = await prepareRecoveryFixture();
    mocks.resolveGatewayPostgresConnectionOptions.mockReturnValue({
      connectionString: "postgresql://external/example",
    });
    expect(startInstalledNativePostgresRecovery(config, () => true)).toBeUndefined();
    mocks.resolveGatewayPostgresConnectionOptions.mockReturnValue({ host: "127.0.0.1", port: 45432 });
    const disabled = buildConfig(rootDir, { autoStart: false, binDir: path.dirname(pgCtl) });
    expect(startInstalledNativePostgresRecovery(disabled, () => true)).toBeUndefined();
    await fs.unlink(path.join(dataDir, ".goatcitadel-native-bundled-postgres"));
    expect(startInstalledNativePostgresRecovery(config, () => true)).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});

async function runRecoveryCheck(delayMs = 3_000): Promise<void> {
  await vi.advanceTimersByTimeAsync(delayMs);
  // The timer schedules again only after its asynchronous filesystem work ends.
  for (let index = 0; index < 200 && vi.getTimerCount() === 0; index += 1) await delay(5);
  expect(vi.getTimerCount()).toBe(1);
}

async function prepareRecoveryFixture() {
  const installRoot = await fs.realpath(await makeTempDir());
  const rootDir = path.join(installRoot, "runtime-root");
  const dataDir = path.join(rootDir, "data", "postgres");
  const logFile = path.join(rootDir, "data", "logs", "goatcitadel-postgres.log");
  const binDir = await writeFakePostgresInstall(path.join(installRoot, "Postgres bin"));
  const pgCtl = path.join(binDir, "pg_ctl.exe");
  const pidFile = path.join(dataDir, "postmaster.pid");
  await fs.mkdir(path.join(dataDir, "global"), { recursive: true });
  await fs.mkdir(path.dirname(logFile), { recursive: true });
  await Promise.all([
    fs.writeFile(path.join(dataDir, ".goatcitadel-native-bundled-postgres"), "native\n"),
    fs.writeFile(path.join(dataDir, "global", "pg_control"), "control data"),
    fs.writeFile(path.join(dataDir, "postmaster.opts"), `${path.join(binDir, "postgres.exe")} "-D" "${dataDir}"\n`),
    fs.writeFile(pidFile, `${process.pid}\n${dataDir}\n123\n45432\n`),
  ]);
  const readControl = vi.fn(() => "Database system identifier: 100\n");
  mocks.execFileSync.mockImplementation((command: string) =>
    command.endsWith("pg_controldata.exe") ? readControl() : "",
  );
  vi.stubEnv("GOATCITADEL_APP_DIR", path.join(installRoot, "app"));
  vi.stubEnv("GOATCITADEL_MANAGED_SERVICE", "gateway");
  vi.stubEnv("GOATCITADEL_WINDOWS_MANAGED_POSTGRES_RECOVERY", "1");
  return { config: buildConfig(rootDir, { binDir }), rootDir, dataDir, logFile, pgCtl, pidFile, readControl };
}

describe("native postgres discovery", () => {
  it("derives Windows install roots from the environment", () => {
    const roots = __bundledPostgresRuntimeInternals.nativePostgresInstallRoots("win32", {
      ProgramFiles: "C:\\Program Files",
    });

    expect(roots).toContain(path.join("C:\\Program Files", "PostgreSQL"));
  });

  it("covers the standard Linux and macOS install locations", () => {
    expect(__bundledPostgresRuntimeInternals.nativePostgresInstallRoots("linux", {})).toContain("/usr/lib/postgresql");
    expect(__bundledPostgresRuntimeInternals.nativePostgresInstallRoots("darwin", {})).toContain("/opt/homebrew/opt");
  });

  it("prefers the highest major version among discovered installs", async () => {
    const root = await makeTempDir();
    await writeFakePostgresInstall(path.join(root, "14", "bin"));
    await writeFakePostgresInstall(path.join(root, "16", "bin"));

    const found = __bundledPostgresRuntimeInternals.highestVersionedNativePostgresCommands([root], process.platform);

    expect(found?.initdb.startsWith(path.join(root, "16"))).toBe(true);
  });

  it("ignores client-only installs that ship initdb without pg_ctl", async () => {
    const root = await makeTempDir();
    const bin = path.join(root, "16", "bin");
    await fs.mkdir(bin, { recursive: true });
    await fs.writeFile(path.join(bin, nativeExecutableName("initdb")), "", "utf8");

    expect(
      __bundledPostgresRuntimeInternals.highestVersionedNativePostgresCommands([root], process.platform),
    ).toBeUndefined();
  });

  it("parses the major version from every mainstream install directory name", () => {
    const { parseNativePostgresMajor } = __bundledPostgresRuntimeInternals;

    expect(parseNativePostgresMajor("16")).toBe(16);
    expect(parseNativePostgresMajor("pgsql-16")).toBe(16);
    expect(parseNativePostgresMajor("postgresql@16")).toBe(16);
    expect(parseNativePostgresMajor("local")).toBe(0);
  });
});

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gc-bundled-pg-runtime-"));
  tempDirs.push(dir);
  return dir;
}

function mockPgCtlExit(code: number): EventEmitter {
  const child = new EventEmitter();
  queueMicrotask(() => child.emit("exit", code, null));
  return child;
}

function nativeExecutableName(base: string): string {
  return process.platform === "win32" ? `${base}.exe` : base;
}

async function writeFakePostgresInstall(binDir: string): Promise<string> {
  await fs.mkdir(binDir, { recursive: true });
  await fs.writeFile(path.join(binDir, nativeExecutableName("initdb")), "", "utf8");
  await fs.writeFile(path.join(binDir, nativeExecutableName("pg_ctl")), "", "utf8");
  return binDir;
}

/**
 * Replace PATH wholesale with a directory holding a stub install. Discovery
 * reads the real filesystem, so a PostgreSQL package installed on the host
 * (or CI image) would otherwise make these assertions non-deterministic.
 */
async function putFakePostgresInstallOnPath(): Promise<string> {
  const binDir = await writeFakePostgresInstall(path.join(await makeTempDir(), "bin"));
  process.env.PATH = binDir;
  return binDir;
}

async function writeInitializedCluster(rootDir: string): Promise<string> {
  const dataDir = path.resolve(rootDir, "data", "postgres");
  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(path.join(dataDir, "PG_VERSION"), "16", "utf8");
  return dataDir;
}

/** Makes one command fail while every other command keeps the current mock behaviour. */
function failCommand(matches: (command: string, args: string[]) => boolean, error: Error): void {
  const current = mocks.execFileSync.getMockImplementation();
  mocks.execFileSync.mockImplementation((command: string, args: string[], options: unknown) => {
    if (matches(command, args)) {
      throw error;
    }
    return current?.(command, args, options);
  });
}

function dockerStopCalls(): unknown[][] {
  return mocks.execFile.mock.calls.filter(
    ([command, args]) => command === "docker" && (args as string[])[0] === "stop",
  );
}

function pgCtlStopCalls(): unknown[][] {
  return mocks.execFile.mock.calls.filter(
    ([command, args]) => String(command).includes("pg_ctl") && (args as string[]).includes("stop"),
  );
}

function mockHardenedRunningDockerContainer(rootDir: string): void {
  const containerName = buildBundledDockerContainerName(rootDir);
  mocks.dockerRunningNames.push(containerName);
  mocks.dockerMountSources.set(containerName, path.resolve(rootDir, "data", "postgres"));
}

function buildConfig(
  rootDir: string,
  options: {
    autoStart?: boolean;
    binDir?: string;
    startTimeoutMs?: number;
    stopTimeoutMs?: number;
  } = {},
) {
  return {
    rootDir,
    assistant: {
      dataDir: "data",
      database: {
        name: "goat-db",
        bundledPostgres: {
          enabled: true,
          autoStart: options.autoStart ?? true,
          binDir: options.binDir,
          dataDir: "data/postgres",
          port: 45432,
          startTimeoutMs: options.startTimeoutMs ?? 10_000,
          stopTimeoutMs: options.stopTimeoutMs ?? 300_000,
        },
      },
    },
  } as never;
}
