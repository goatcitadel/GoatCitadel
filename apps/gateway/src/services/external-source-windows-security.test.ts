import childProcess, { execFile } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createWindowsArtifactSecurity,
  createWindowsScratchSecurity,
  ExternalSourceWindowsSecurityError,
  NodeExternalSourceWindowsSecurity,
  type ExternalSourceWindowsSecurityProtocol,
} from "./external-source-windows-security.js";
import { NodeSkillHubWindowsSecurity } from "./skill-hub-windows-security.js";

const execFileAsync = promisify(execFile);
const temporaryRoots: string[] = [];
const temporaryWorkspaceMarkers: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
  await Promise.all(temporaryWorkspaceMarkers.splice(0).map((marker) => fs.rm(marker, { force: true })));
});

describe.runIf(process.platform === "win32")("owner-only Windows permissions", () => {
  it.each([
    ["External Source", NodeExternalSourceWindowsSecurity],
    ["Skill Hub", NodeSkillHubWindowsSecurity],
  ] as const)("%s protects already-owned files and directories without WRITE_OWNER", async (_name, Security) => {
    const security = new Security();
    const root = await temporaryRoot();
    for (const kind of ["directory", "file"] as const) {
      const target = path.join(root, kind);
      if (kind === "directory") await fs.mkdir(target);
      else await fs.writeFile(target, "fixture");
      const owner = await security.applyOwnerOnlyAcl(target, kind, freshSignal());
      // The owner may replace the ACL but may not reassign ownership, even to itself.
      await runIcacls([target, "/deny", "*S-1-1-0:(WO)", "/q", "/l"]);
      await expect(security.applyOwnerOnlyAcl(target, kind, freshSignal())).resolves.toEqual(owner);
      expect(await readSavedDacl(target)).toEqual({
        ...owner,
        inheritanceFlags: kind === "directory" ? ["CI", "OI"] : [],
      });
    }
  });
});

describe("NodeExternalSourceWindowsSecurity", () => {
  it("uses a narrow protocol and detects the complete Windows reparse attribute", async () => {
    const protocol = new RecordingProtocol();
    const security = new NodeExternalSourceWindowsSecurity(protocol);
    const absolutePath = path.resolve("fixture &; $(never-executed)");

    protocol.response = "1024";
    await expect(security.inspectReparsePoint(absolutePath, freshSignal())).resolves.toBe(true);
    protocol.response = "32";
    await expect(security.inspectReparsePoint(absolutePath, freshSignal())).resolves.toBe(false);
    expect(protocol.requests).toEqual([
      ["attributes", absolutePath, "file"],
      ["attributes", absolutePath, "file"],
    ]);
  });

  it("fails closed on command errors and malformed or adversarial responses", async () => {
    const protocol = new RecordingProtocol();
    const security = new NodeExternalSourceWindowsSecurity(protocol);
    const absolutePath = path.resolve("fixture");

    for (const response of ["-1", "1024\n1|OK|0", "9007199254740992", "not-a-number"]) {
      protocol.response = response;
      await expectCode(security.inspectReparsePoint(absolutePath, freshSignal()), "invalid_response");
    }
    protocol.error = new Error("synthetic runner failure containing a secret path");
    await expectCode(security.inspectReparsePoint(absolutePath, freshSignal()), "command_failed");
  });

  it("requires a verified owner SID and honors cancellation", async () => {
    const protocol = new RecordingProtocol();
    const security = new NodeExternalSourceWindowsSecurity(protocol);
    const absolutePath = path.resolve("fixture");

    protocol.response = "S-1-5-21-1-2-3-1001";
    await expect(security.applyOwnerOnlyAcl(absolutePath, "file", freshSignal())).resolves.toEqual({
      ownerSid: protocol.response,
    });
    protocol.response = "BUILTIN\\Users";
    await expectCode(security.applyOwnerOnlyAcl(absolutePath, "file", freshSignal()), "invalid_response");

    const controller = new AbortController();
    controller.abort();
    await expectCode(security.inspectReparsePoint(absolutePath, controller.signal), "cancelled");
  });

  it("applies and independently proves an exact owner-only ACL on Windows", async () => {
    if (process.platform !== "win32") return;
    const root = await temporaryRoot();
    const markerName = `gc-acl-marker-${crypto.randomUUID()}`;
    const markerPath = path.join(process.cwd(), markerName);
    temporaryWorkspaceMarkers.push(markerPath);
    const directory = path.join(root, `strange &; $(New-Item ${markerName}) directory`);
    const file = path.join(directory, "artifact [x] '$safe'.bin");
    await fs.mkdir(directory);
    await fs.writeFile(file, "immutable fixture");
    await runIcacls([directory, "/grant", "*S-1-1-0:(OI)(CI)F", "/q", "/l"]);
    await runIcacls([file, "/grant", "*S-1-1-0:F", "/q", "/l"]);

    const security = new NodeExternalSourceWindowsSecurity();
    const directoryResult = await security.applyOwnerOnlyAcl(directory, "directory", freshSignal());
    const fileResult = await security.applyOwnerOnlyAcl(file, "file", freshSignal());

    expect(fileResult.ownerSid).toBe(directoryResult.ownerSid);
    expect(await readSavedDacl(directory)).toEqual({
      ownerSid: directoryResult.ownerSid,
      inheritanceFlags: ["CI", "OI"],
    });
    expect(await readSavedDacl(file)).toEqual({
      ownerSid: directoryResult.ownerSid,
      inheritanceFlags: [],
    });
    await expect(fs.stat(markerPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.runIf(process.platform === "win32")(
    "protects an empty profile scratch file and rejects replaceable parents",
    async () => {
      const security = createWindowsScratchSecurity();
      const home = os.userInfo().homedir;
      const owner = await security.verifyPrivateParent(home, freshSignal());
      const parent = await fs.mkdtemp(path.join(home, ".gc-windows-security-fixture-"));
      const file = path.join(parent, "passfile-fixture");
      try {
        await expect(security.applyOwnerOnlyAcl(parent, "directory", freshSignal())).resolves.toEqual(owner);
        await runIcacls([parent, "/grant", "*S-1-1-0:RX", "/q", "/l"]);
        await expect(security.verifyPrivateParent(parent, freshSignal())).resolves.toEqual(owner);

        const handle = await fs.open(file, "wx", 0o600);
        try {
          await expect(security.applyOwnerOnlyAcl(file, "file", freshSignal())).resolves.toEqual(owner);
          expect((await handle.stat()).size).toBe(0);
          expect(await readSavedDacl(file)).toEqual({ ...owner, inheritanceFlags: [] });
          await handle.writeFile("synthetic fixture");
        } finally {
          await handle.close();
        }
        await expect(fs.readFile(file, "utf8")).resolves.toBe("synthetic fixture");

        await runIcacls([parent, "/grant:r", "*S-1-1-0:(DC)", "/q", "/l"]);
        await expectCode(security.verifyPrivateParent(parent, freshSignal()), "command_failed");
      } finally {
        try {
          await fs.rm(file, { force: true });
        } finally {
          await fs.rmdir(parent);
        }
      }
    },
  );

  it("refuses to retain a helper for a cancelled publication", () => {
    const publication = createWindowsArtifactSecurity();
    expect(() => publication.retain(AbortSignal.abort())).toThrow(ExternalSourceWindowsSecurityError);
  });

  it.runIf(process.platform === "win32")(
    "retains the helper between reads until the last publication finishes or aborts",
    async () => {
      const root = await temporaryRoot();
      const publication = createWindowsArtifactSecurity();
      const first = new AbortController();
      const second = new AbortController();
      const starts = vi.spyOn(childProcess, "spawn");
      syncBuiltinESMExports();
      try {
        using one = publication.retain(first.signal);
        using two = publication.retain(second.signal);
        await expect(publication.security.inspectReparsePoint(root, first.signal)).resolves.toBe(false);
        const helper = starts.mock.results[0]?.value;
        expect(starts.mock.calls.length).toBe(1);
        first.abort();
        one[Symbol.dispose]();
        await delay(250);
        expect(helper.killed).toBe(false);
        await expect(publication.security.inspectReparsePoint(root, second.signal)).resolves.toBe(false);
        expect(starts.mock.calls.length).toBe(1);
        two[Symbol.dispose]();
        await vi.waitFor(() => expect(helper.killed).toBe(true), { timeout: 5_000 });
      } finally {
        first.abort();
        second.abort();
        starts.mockRestore();
        syncBuiltinESMExports();
      }
    },
    30_000,
  );

  it("cancels one in-flight request without cancelling another", async () => {
    if (process.platform !== "win32") return;
    const root = await temporaryRoot();
    const file = path.join(root, "worker-cancellation-fixture.txt");
    await fs.writeFile(file, "fixture");
    const security = new NodeExternalSourceWindowsSecurity();
    const controller = new AbortController();

    const cancelled = security.inspectReparsePoint(file, controller.signal);
    const concurrent = security.inspectReparsePoint(file, freshSignal());
    controller.abort();
    await Promise.all([expectCode(cancelled, "cancelled"), expect(concurrent).resolves.toBe(false)]);

    await expect(security.inspectReparsePoint(file, freshSignal())).resolves.toBe(false);
  });
});

class RecordingProtocol implements ExternalSourceWindowsSecurityProtocol {
  public response = "0";
  public error: Error | undefined;
  public readonly requests: Array<[string, string, string]> = [];

  public async request(
    operation: "acl" | "attributes" | "private-parent",
    absolutePath: string,
    kind: "directory" | "file",
  ): Promise<string> {
    this.requests.push([operation, absolutePath, kind]);
    if (this.error) throw this.error;
    return this.response;
  }
}

async function temporaryRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gc-windows-security-"));
  temporaryRoots.push(root);
  return root;
}

async function runIcacls(args: readonly string[]): Promise<void> {
  await execFileAsync("icacls.exe", [...args], {
    shell: false,
    windowsHide: true,
  });
}

async function readSavedDacl(absolutePath: string): Promise<{
  ownerSid: string;
  inheritanceFlags: string[];
}> {
  const aclFile = path.join(os.tmpdir(), `gc-acl-${crypto.randomUUID()}.txt`);
  temporaryRoots.push(aclFile);
  await runIcacls([absolutePath, "/save", aclFile, "/q", "/l"]);
  const saved = await fs.readFile(aclFile, "utf16le");
  const descriptorOffset = saved.indexOf("D:");
  expect(descriptorOffset).toBeGreaterThanOrEqual(0);
  const descriptor = saved.slice(descriptorOffset).trim();
  expect(descriptor).toMatch(/^D:P/u);
  expect(descriptor).not.toContain("S-1-1-0");
  expect(descriptor).not.toContain("S-1-5-32-545");
  const accessEntries = descriptor.match(/\([^()]+\)/gu) ?? [];
  expect(accessEntries).toHaveLength(1);
  const fields = accessEntries[0]?.slice(1, -1).split(";") ?? [];
  expect(fields[0]).toBe("A");
  expect(fields[2]).toBe("FA");
  expect(fields[3]).toBe("");
  expect(fields[4]).toBe("");
  expect(fields[5]).toMatch(/^S-\d+(?:-\d+)+$/u);
  const flags = fields[1]?.match(/.{2}/gu)?.sort() ?? [];
  expect(flags.every((flag) => flag === "CI" || flag === "OI")).toBe(true);
  return { ownerSid: fields[5] ?? "", inheritanceFlags: flags };
}

function freshSignal(): AbortSignal {
  return new AbortController().signal;
}

async function expectCode(promise: Promise<unknown>, code: ExternalSourceWindowsSecurityError["code"]): Promise<void> {
  try {
    await promise;
    throw new Error(`Expected Windows security error ${code}.`);
  } catch (error) {
    expect(error).toBeInstanceOf(ExternalSourceWindowsSecurityError);
    expect((error as ExternalSourceWindowsSecurityError).code).toBe(code);
    expect((error as Error).message).not.toMatch(/secret path|fixture/u);
  }
}
