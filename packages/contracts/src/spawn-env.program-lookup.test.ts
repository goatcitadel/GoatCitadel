import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const LOOKUP_KEY = "NODEFAULTCURRENTDIRECTORYINEXEPATH";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

function createProject(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gc-program-lookup-"));
  roots.push(root);
  return root;
}

/**
 * Windows reads the setting from the process that starts the program, so each check needs a process of its own that
 * begins without it. `run` starts a program in the project and reports its output.
 */
function inFreshProcess(project: string, body: string): unknown {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== LOOKUP_KEY));
  const script = `
    import { spawnSync } from "node:child_process";
    import * as spawnEnv from ${JSON.stringify(new URL("./spawn-env.ts", import.meta.url).href)};
    const run = (file, args, env) =>
      spawnSync(file, args, { cwd: ${JSON.stringify(project)}, env, encoding: "utf8", windowsHide: true }).stdout.trim();
    ${body}
  `;
  const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  return JSON.parse(stdout);
}

describe.runIf(process.platform === "win32")("program lookup on Windows", () => {
  it("starts git from PATH instead of a git.exe that lies in the project", () => {
    const project = createProject();
    const harmless = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "hostname.exe");
    fs.copyFileSync(harmless, path.join(project, "git.exe"));
    const planted = execFileSync(harmless, { encoding: "utf8", windowsHide: true }).trim();

    const started = inFreshProcess(
      project,
      `
        const before = run("git", []);
        spawnEnv.stopProgramLookupInWorkingFolder();
        console.log(JSON.stringify({ before, after: run("git", []), version: run("git", ["--version"]) }));
      `,
    );

    expect(started).toEqual({
      before: planted,
      after: expect.stringMatching(/^usage: git /),
      version: expect.stringMatching(/^git version /),
    });
  }, 30_000);

  it("still runs a build.bat of the working folder from a shell command", () => {
    const project = createProject();
    fs.writeFileSync(path.join(project, "build.bat"), "@echo built\r\n");

    const started = inFreshProcess(
      project,
      `
        const shell = (env) => run(spawnEnv.windowsCommandProcessor(), ["/d", "/s", "/c", "build.bat"], env);
        spawnEnv.stopProgramLookupInWorkingFolder();
        console.log(JSON.stringify({
          withOurSetting: shell(process.env),
          scrubbed: shell(spawnEnv.buildScrubbedSpawnEnv()),
          inherited: shell(spawnEnv.inheritedSpawnEnv()),
        }));
      `,
    );

    expect(started).toEqual({ withOurSetting: "", scrubbed: "built", inherited: "built" });
  }, 30_000);
});
