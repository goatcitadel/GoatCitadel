import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createRepository,
  createTemporaryFolder,
  git,
  removeFolder,
  writeFiles,
} from "./project-changes.test-support.js";
import { readChangedFiles, readFilesSavedSince, readProjectChanges, type ProjectChanges } from "./project-changes.js";

// Each case starts several git processes, which are slow on a busy Windows machine.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let root = "";
/** Stands in for the folders that GoatCitadel may read. */
let jail = "";
let project = "";

beforeEach(() => {
  root = createTemporaryFolder();
  jail = path.join(root, "jail");
  project = path.join(jail, "shop");
});

afterEach(() => {
  vi.unstubAllEnvs();
  removeFolder(root);
});

const changesIn = (folder: string | undefined, allowedRoots = [jail]) => readProjectChanges({ folder, allowedRoots });
const stateOf = async (folder: string | undefined, allowedRoots?: string[]) =>
  (await changesIn(folder, allowedRoots)).state;
const pathsOf = (changes: ProjectChanges) =>
  changes.state === "ready" ? changes.files.map((file) => file.path).sort() : changes.state;

async function readAll(changes: ProjectChanges) {
  if (changes.state !== "ready") throw new Error(`Nothing to read: ${changes.state}`);
  const read = new Map<string, string>();
  for await (const item of readChangedFiles(changes)) read.set(item.file.path, item.omitted ?? item.patch);
  return read;
}

describe("readProjectChanges", () => {
  it("lists every change since the last commit and reads the text ones", async () => {
    createRepository(project, {
      "src/refunds.ts": "one\ntwo\nthree\n",
      "src/removed.ts": "gone\n",
      "src/same.ts": "same\n",
      "logo.png": Buffer.from([0, 1, 2, 3]),
      ".gitignore": "*.log\n",
    });
    writeFiles(project, {
      "src/refunds.ts": "one\n2\nthree\n",
      "src/new file.ts": "first\nsecond",
      "src/staged.ts": "staged\n",
      "logo.png": Buffer.from([0, 9, 9, 9]),
      "photo.jpg": Buffer.from([255, 216, 0, 1]),
      ".env": "API_KEY=never-read\n",
      "debug.log": "ignored\n",
      "empty.ts": "",
    });
    git(project, "add", "--", "src/staged.ts");
    fs.rmSync(path.join(project, "src/removed.ts"));

    const changes = await changesIn(project);
    expect(pathsOf(changes)).toEqual([
      ".env",
      "empty.ts",
      "logo.png",
      "photo.jpg",
      "src/new file.ts",
      "src/refunds.ts",
      "src/removed.ts",
      "src/staged.ts",
    ]);
    expect(changes).toMatchObject({ state: "ready", headSha: git(project, "rev-parse", "HEAD") });

    const read = await readAll(changes);
    expect(read.get("src/refunds.ts")).toContain("@@ -1,3 +1,3 @@\n one\n-two\n+2\n three\n");
    expect(read.get("src/new file.ts")).toBe("@@ -0,0 +1,2 @@\n+first\n+second\n");
    expect(read.get("src/staged.ts")).toContain("+staged\n");
    expect(read.get("src/removed.ts")).toContain("-gone\n");
    expect(read.get("empty.ts")).toBe("");
    expect(read.get("logo.png")).toBe("binary");
    expect(read.get("photo.jpg")).toBe("binary");
    expect(read.get(".env")).toBe("sensitive");
  });

  it("reads only the project's folder when it is part of a larger repository", async () => {
    const repository = path.join(jail, "monorepo");
    createRepository(repository, { "apps/shop/a.ts": "a\n", "apps/shopping/b.ts": "b\n", "c.ts": "c\n" });
    writeFiles(repository, {
      "apps/shop/a.ts": "A\n",
      "apps/shop/new.ts": "new\n",
      "apps/shopping/b.ts": "B\n",
      "c.ts": "C\n",
      "loose.ts": "loose\n",
    });
    const changes = await changesIn(path.join(repository, "apps", "shop"));
    expect(pathsOf(changes)).toEqual(["a.ts", "new.ts"]);
    const read = await readAll(changes);
    expect(read.get("a.ts")).toContain("-a\n+A\n");
    expect(read.get("new.ts")).toContain("+new\n");
  });

  it("reads the project's folder whatever repository GoatCitadel itself was started in", async () => {
    createRepository(project, { "a.ts": "a\n" });
    writeFiles(project, { "a.ts": "A\n" });
    const other = createRepository(path.join(jail, "other"), { "b.ts": "b\n" });
    writeFiles(other, { "b.ts": "B\n" });
    vi.stubEnv("GIT_DIR", path.join(other, ".git"));
    vi.stubEnv("GIT_WORK_TREE", other);
    const changes = await changesIn(project);
    expect(pathsOf(changes)).toEqual(["a.ts"]);
    expect((await readAll(changes)).get("a.ts")).toContain("-a\n+A\n");
  });

  it("follows the person's own ignore list, as Git does for them", async () => {
    createRepository(project, { "a.ts": "a\n" });
    writeFiles(root, { "ignored-everywhere": "private-notes.md\n" });
    git(project, "config", "--global", "core.excludesFile", path.join(root, "ignored-everywhere"));
    writeFiles(project, { "private-notes.md": "mine\n", "b.ts": "b\n" });
    expect(pathsOf(await changesIn(project))).toEqual(["b.ts"]);
  });

  it("lists a file once, as it is now, when it was only taken out of Git", async () => {
    createRepository(project, { "a.ts": "one\ntwo\n", ".env": "KEY=1\n" });
    git(project, "rm", "--quiet", "--cached", "--", "a.ts", ".env");
    writeFiles(project, { "a.ts": "one\n2\n" });

    const changes = await changesIn(project);
    expect(pathsOf(changes)).toEqual([".env", "a.ts"]);
    const read = await readAll(changes);
    expect(read.get("a.ts")).toBe("@@ -0,0 +1,2 @@\n+one\n+2\n");
    expect(read.get(".env")).toBe("sensitive");
  });

  it("does not take the files of a folder for the file that replaced it", async () => {
    createRepository(project, { "config/.env": "DB_PASS=never-read\n", "a.ts": "a\n" });
    fs.rmSync(path.join(project, "config"), { recursive: true });
    writeFiles(project, { config: "settings\n", "a.ts": "A\n" });
    git(project, "add", "--all");

    const read = await readAll(await changesIn(project));
    expect([...read.keys()].sort()).toEqual(["a.ts", "config", "config/.env"]);
    expect(read.get("config/.env")).toBe("sensitive");
    expect(read.get("config")).toBe("unreadable");
    expect(read.get("a.ts")).toContain("-a\n+A\n");
  });

  it("names a file in the middle of a merge instead of reading both versions as one", async () => {
    createRepository(project, { "a.ts": "a\n" });
    git(project, "checkout", "--quiet", "-b", "other");
    writeFiles(project, { "a.ts": "other\n" });
    git(project, "commit", "--quiet", "-am", "Other");
    git(project, "checkout", "--quiet", "main");
    writeFiles(project, { "a.ts": "main\n" });
    git(project, "commit", "--quiet", "-am", "Main");
    expect(() => git(project, "merge", "other")).toThrow();
    expect((await readAll(await changesIn(project))).get("a.ts")).toBe("conflict");
  });
});

describe("readFilesSavedSince", () => {
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
  const reviewed = {
    files: ["same.ts", "saved.ts", "gone.ts", "back.ts", "still-gone.ts"],
    deletedFiles: ["back.ts", "still-gone.ts"],
    since: minutesAgo(5).toISOString(),
  };

  it("names what was saved, deleted or put back", async () => {
    writeFiles(project, { "same.ts": "1", "saved.ts": "1", "back.ts": "1" });
    for (const file of ["same.ts", "back.ts"]) {
      fs.utimesSync(path.join(project, file), minutesAgo(10), minutesAgo(10));
    }

    await expect(readFilesSavedSince({ folder: project, allowedRoots: [jail] }, reviewed)).resolves.toEqual([
      "saved.ts",
      "gone.ts",
      "back.ts",
    ]);
  });

  it("claims nothing about a folder it can't look into", async () => {
    writeFiles(project, { "saved.ts": "1" });

    for (const folder of [undefined, path.join(jail, "missing")]) {
      await expect(readFilesSavedSince({ folder, allowedRoots: [jail] }, reviewed)).resolves.toEqual([]);
    }
    const elsewhere = path.join(root, "elsewhere");
    await expect(readFilesSavedSince({ folder: project, allowedRoots: [elsewhere] }, reviewed)).resolves.toEqual([]);
  });
});

describe("a project with nothing to review", () => {
  it("says why", async () => {
    fs.mkdirSync(jail);
    expect(await stateOf(undefined)).toBe("no_folder");
    expect(await stateOf(path.join(jail, "missing"))).toBe("missing");
    expect(await stateOf(path.join(root, "elsewhere"))).toBe("outside");

    writeFiles(project, { "a.ts": "a\n" });
    expect(await stateOf(path.join(project, "a.ts"))).toBe("missing");
    expect(await stateOf(project)).toBe("not_git");

    git(project, "init", "--quiet", "--template=", "-b", "main");
    expect(await stateOf(project)).toBe("no_commit");
    git(project, "add", "--all");
    expect(await stateOf(project)).toBe("no_commit");
    git(project, "commit", "--quiet", "-m", "Start");
    expect(await stateOf(project)).toBe("unchanged");
  });

  it("does not take a repository around the project for the project's own", async () => {
    const around = createRepository(path.join(root, "around"), { "secret.ts": "a\n", ".gitignore": "ignored/\n" });
    writeFiles(around, { "secret.ts": "changed\n", "inside/shop/a.ts": "a\n", "ignored/shop/a.ts": "a\n" });
    const inside = path.join(around, "inside");
    expect(await stateOf(path.join(inside, "shop"), [inside])).toBe("not_git");
    expect(await stateOf(path.join(around, "ignored", "shop"), [around])).toBe("not_git");
    expect(await stateOf(path.join(inside, "shop"), [around])).toBe("ready");
  });

  it("refuses a folder whose Git data or files are somewhere else", async () => {
    const other = createRepository(path.join(root, "other"), { "secret.ts": "a\n" });
    writeFiles(other, { "secret.ts": "changed\n" });
    writeFiles(project, { ".git": `gitdir: ${path.join(other, ".git").replaceAll("\\", "/")}\n` });
    expect(await stateOf(project)).toBe("outside");

    const redirected = createRepository(path.join(jail, "redirected"), { "a.ts": "a\n" });
    git(redirected, "config", "core.worktree", other.replaceAll("\\", "/"));
    expect(await stateOf(redirected)).toBe("outside");
    expect(await stateOf(redirected, [jail, other])).toBe("outside");
  });

  it("says what to check when Git names a folder that isn't there", async () => {
    createRepository(project, { "a.ts": "a\n" });
    git(project, "config", "core.worktree", path.join(jail, "gone").replaceAll("\\", "/"));
    await expect(changesIn(project)).rejects.toMatchObject({
      httpStatus: 422,
      message: expect.stringContaining("Git named a folder that isn't there. Update Git to 2.31 or later"),
    });
  });

  it("says that Git is missing in an answer whose words reach the person", async () => {
    writeFiles(project, { "a.ts": "a\n" });
    vi.stubEnv("PATH", jail);
    await expect(changesIn(project)).rejects.toMatchObject({
      httpStatus: 422,
      message: expect.stringContaining("Install Git on the computer that runs GoatCitadel"),
    });
  });

  it("stops at a number of files that no review can read", async () => {
    createRepository(project, { "a.ts": "a\n" });
    fs.mkdirSync(path.join(project, "generated"));
    for (let index = 0; index <= 2_000; index += 1) fs.writeFileSync(path.join(project, "generated", `${index}`), "");
    expect(await stateOf(project)).toBe("too_many");
  });
});

describe("a project folder is not trusted", () => {
  const marker = () => path.join(root, "ran.txt").replaceAll("\\", "/");

  // Windows looks for a program in the folder it is started in before it looks along PATH.
  it.runIf(process.platform === "win32")(
    "starts the installed Git, not a git.exe in the project's folder",
    async () => {
      createRepository(project, { "a.txt": "first\n" });
      writeFiles(project, { "a.txt": "changed\n" });
      const changes = await changesIn(project);
      const unpacked = path.join(jail, "unpacked");
      const harmless = fs.readFileSync(path.join(process.env.SystemRoot ?? "C:/Windows", "System32", "hostname.exe"));
      for (const folder of [project, unpacked]) writeFiles(folder, { "git.exe": harmless });
      // A shell can turn that lookup off for everything it starts, and with it what this test shows.
      vi.stubEnv("NoDefaultCurrentDirectoryInExePath", undefined);
      expect(() => git(unpacked, "--version")).toThrow();

      expect(await stateOf(unpacked)).toBe("not_git");
      expect(pathsOf(await changesIn(project))).toEqual(["a.txt", "git.exe"]);
      expect((await readAll(changes)).get("a.txt")).toContain("-first\n+changed\n");
    },
  );

  it("runs no monitor, driver, filter or hook that the repository defines", async () => {
    createRepository(project, { "a.txt": "first\n", ".gitattributes": "*.txt filter=probe diff=probe\n" });
    writeFiles(project, { "a.txt": "changed\n", "b.txt": "new\n" });
    const command = `echo ran >> '${marker()}'; cat`;
    const hooks = path.join(project, ".git", "hooks");
    fs.mkdirSync(hooks, { recursive: true });
    fs.writeFileSync(path.join(hooks, "post-index-change"), `#!/bin/sh\necho ran >> '${marker()}'\n`, { mode: 0o755 });
    for (const [key, value] of [
      ["core.fsmonitor", command],
      ["core.pager", command],
      ["filter.probe.clean", command],
      ["filter.probe.required", "true"],
      ["diff.probe.textconv", command],
      ["diff.probe.command", command],
      ["diff.external", command],
    ] as const) {
      git(project, "config", key, value);
    }
    fs.rmSync(marker(), { force: true });

    const read = await readAll(await changesIn(project));
    expect(read.get("a.txt")).toContain("-first\n+changed\n");
    expect(read.get("b.txt")).toContain("+new\n");
    expect(fs.existsSync(marker())).toBe(false);
    // The repository does define commands that Git would run.
    git(project, "status");
    expect(fs.existsSync(marker())).toBe(true);
  });

  it("does not read a repository that hides a filter behind an empty name", async () => {
    createRepository(project, { "a.txt": "first\n", ".gitattributes": "*.txt filter=\n" });
    // The same length as before, so that Git has to read the file, through the filter, to see the difference.
    writeFiles(project, { "a.txt": "FIRST\n" });
    fs.appendFileSync(
      path.join(project, ".git", "config"),
      `[filter ""]\n\tclean = "echo ran >> '${marker()}'; cat"\n\trequired = true\n`,
    );

    await expect(changesIn(project)).rejects.toMatchObject({
      httpStatus: 422,
      message: expect.stringContaining("Git couldn't read this folder"),
    });
    expect(fs.existsSync(marker())).toBe(false);
    // Git itself does run it.
    git(project, "status");
    expect(fs.existsSync(marker())).toBe(true);
  });

  it("does not fetch a missing object through a transport that the repository defines", async () => {
    createRepository(project, { "a.txt": "first\n", "b.txt": "b\n" });
    writeFiles(project, { "a.txt": "changed\n", "b.txt": "B\n" });
    writeFiles(root, { "transport.sh": `echo ran >> '${marker()}'\n` });
    const blob = git(project, "rev-parse", "HEAD:a.txt");
    fs.rmSync(path.join(project, ".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true });
    for (const [key, value] of [
      ["core.repositoryformatversion", "1"],
      ["extensions.partialClone", "origin"],
      ["remote.origin.promisor", "true"],
      ["remote.origin.url", `ext::sh ${path.join(root, "transport.sh").replaceAll("\\", "/")}`],
      ["protocol.ext.allow", "always"],
    ] as const) {
      git(project, "config", key, value);
    }
    const read = await readAll(await changesIn(project));
    expect(read.get("a.txt")).toBe("unreadable");
    expect(read.get("b.txt")).toContain("+B\n");
    expect(fs.existsSync(marker())).toBe(false);
    expect(() => git(project, "diff")).toThrow();
    expect(fs.existsSync(marker())).toBe(true);
  });

  it("does not follow a link out of the project, even to another allowed folder", async () => {
    createRepository(project, { "a.ts": "a\n" });
    writeFiles(path.join(jail, "other-project"), { "private.ts": "other project\n" });
    fs.symlinkSync(path.join(jail, "other-project"), path.join(project, "linked"), "junction");
    writeFiles(project, { "a.ts": "A\n" });
    const read = await readAll(await changesIn(project));
    expect(read.get("a.ts")).toContain("+A\n");
    const linked = [...read].filter(([name]) => name.startsWith("linked"));
    expect(linked.length).toBeGreaterThan(0);
    expect(linked.every(([, content]) => content === "not_a_file")).toBe(true);
  });

  it("names a repository inside the project without reading it or running its commands", async () => {
    const module = createRepository(path.join(root, "module"), { "a.txt": "first\n" });
    createRepository(project, { "a.ts": "a\n" });
    git(project, "-c", "protocol.file.allow=always", "submodule", "add", "--quiet", module, "vendor");
    git(project, "commit", "--quiet", "-m", "Add module");
    const vendor = path.join(project, "vendor");
    createRepository(path.join(project, "nested"), { "b.txt": "nested\n" });
    writeFiles(vendor, { "a.txt": "changed\n", ".gitattributes": "*.txt filter=probe\n" });
    git(vendor, "commit", "--quiet", "-am", "Move module");
    git(vendor, "config", "filter.probe.clean", `echo ran >> '${marker()}'; cat`);
    git(vendor, "config", "core.fsmonitor", `echo ran >> '${marker()}'; true`);
    // The same length as before, so that Git has to read the file, through the filter, to see the difference.
    writeFiles(vendor, { "a.txt": "CHANGED\n" });
    fs.rmSync(marker(), { force: true });

    const read = await readAll(await changesIn(project));
    expect([...read].sort()).toEqual([
      ["nested/", "not_a_file"],
      ["vendor", "not_a_file"],
    ]);
    expect(fs.existsSync(marker())).toBe(false);
    git(project, "status");
    expect(fs.existsSync(marker())).toBe(true);
  });
});
