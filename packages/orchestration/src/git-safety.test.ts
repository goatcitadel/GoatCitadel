import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gitSafety, gitSafetySync, listSubmodulesWithChanges, type GitSafety } from "./git-safety.js";

// Real Git in throwaway repositories. Each command that a repository's own settings name leaves its name in a folder,
// so a test can say which of them Git ran.

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));

function git(cwd: string, ...args: string[]): string {
  const settings = [
    "user.name=Git Safety Fixture",
    "user.email=git-safety@example.invalid",
    "commit.gpgsign=false",
    "core.autocrlf=false",
    "protocol.file.allow=always",
  ].flatMap((setting) => ["-c", setting]);
  return execFileSync("git", [...settings, ...args], {
    cwd,
    env: cleanEnv,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function createRepository(root: string, name: string): string {
  const repository = path.join(root, name);
  fs.mkdirSync(repository, { recursive: true });
  git(repository, "init", "-q", "-b", "main");
  git(repository, "config", "core.autocrlf", "false");
  fs.writeFileSync(path.join(repository, ".gitattributes"), "*.txt filter=own diff=own\n");
  fs.writeFileSync(path.join(repository, "note.txt"), "one\n");
  git(repository, "add", "-A");
  git(repository, "commit", "-q", "-m", "first");
  return repository;
}

class CommandsThatRan {
  private readonly folder: string;

  public constructor(private readonly root: string) {
    this.folder = path.join(root, "commands-that-ran");
    fs.mkdirSync(this.folder);
  }

  public list(): string[] {
    return fs.readdirSync(this.folder).sort();
  }

  public leaveName(name: string): string {
    return `echo ran > "${path.join(this.folder, name).replaceAll("\\", "/")}"`;
  }

  /** Everything in a repository's own settings that one of the checked commands could start. */
  public plant(repository: string, owner: string): void {
    const plant = (setting: string, name: string, rest = "") =>
      git(repository, "config", setting, `sh -c '${this.leaveName(`${owner} ${name}`)}${rest}'`);
    plant("filter.own.clean", "clean filter", "; cat");
    plant("filter.own.smudge", "smudge filter", "; cat");
    plant("diff.own.command", "diff driver");
    plant("diff.own.textconv", "text converter");
    plant("diff.external", "external diff");
    plant("core.fsmonitor", "file monitor");
    git(repository, "config", "diff.submodule", "diff");
    git(repository, "config", "submodule.recurse", "true");
    const programs = path.join(this.root, `${owner}-programs`).replaceAll("\\", "/");
    fs.mkdirSync(programs);
    const writeProgram = (file: string, name: string) =>
      fs.writeFileSync(`${programs}/${file}`, `#!/bin/sh\n${this.leaveName(`${owner} ${name}`)}\n`, { mode: 0o755 });
    writeProgram("post-index-change", "hook");
    writeProgram("check-signature", "signature program");
    git(repository, "config", "core.hooksPath", programs);
    git(repository, "config", "gpg.program", `${programs}/check-signature`);
    git(repository, "config", "log.showSignature", "true");
    git(repository, "config", "format.pretty", "%G? %s");
    // Git reads a file through its filter again once the time on it changed.
    fs.utimesSync(path.join(repository, "note.txt"), new Date(), new Date(Date.now() + 60_000));
  }
}

function createRoot(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc-git-safety-")));
  roots.push(root);
  return root;
}

/** A project with the submodule `library`, which has a newer commit checked out than the project recorded. */
function createProjectWithSubmodule(): { project: string; library: string; ran: CommandsThatRan } {
  const root = createRoot();
  const source = createRepository(root, "library-source");
  const project = createRepository(root, "project");
  git(project, "submodule", "add", "-q", source, "library");
  git(project, "commit", "-q", "-m", "add library");
  const library = path.join(project, "library");
  fs.writeFileSync(path.join(library, "note.txt"), "two\n");
  git(library, "commit", "-q", "-am", "second");
  return { project, library, ran: new CommandsThatRan(root) };
}

/** Makes `entry` in HEAD a submodule entry, for a signed commit that lies in the project itself. */
function commitEntryForSignedCommit(project: string): void {
  fs.writeFileSync(path.join(project, "note.txt"), "signed\n");
  git(project, "commit", "-q", "-am", "signed");
  const [headers, ...message] = git(project, "cat-file", "commit", "HEAD").split("\n\n");
  const signature = "gpgsig -----BEGIN PGP SIGNATURE-----\n \n iQ\n -----END PGP SIGNATURE-----";
  const file = path.join(path.dirname(project), "signed-commit");
  fs.writeFileSync(file, `${headers}\n${signature}\n\n${message.join("\n\n")}\n`);
  const signed = git(project, "hash-object", "-t", "commit", "-w", file);
  git(project, "update-index", "--add", "--cacheinfo", `160000,${signed},entry`);
  git(project, "commit", "-q", "-m", "add entry");
}

function run(safety: GitSafety, command: string[]): string {
  return execFileSync("git", safety.args(command), {
    env: safety.env,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

describe.each([
  ["gitSafety", gitSafety],
  ["gitSafetySync", async (location: string[], env: NodeJS.ProcessEnv) => gitSafetySync(location, env)],
])("%s", (_name, readSafety) => {
  it("runs no command from the settings of a project or its submodule", async () => {
    const { project, library, ran } = createProjectWithSubmodule();
    fs.writeFileSync(path.join(project, "note.txt"), "changed\n");
    ran.plant(project, "project");
    ran.plant(library, "library");
    // Nor can the project hide the submodule's newer commit.
    git(project, "config", "submodule.library.ignore", "all");
    const safety = await readSafety(["-C", project], cleanEnv);

    expect(run(safety, ["status", "--porcelain"]).split("\n").filter(Boolean)).toEqual([" M library", " M note.txt"]);
    const diff = run(safety, ["diff", "HEAD"]);
    expect(diff).toContain("+changed");
    expect(diff).toContain("+Subproject commit ");
    run(safety, ["restore", "--source=HEAD", "--staged", "--worktree", "--", "note.txt", "library"]);
    expect(fs.readFileSync(path.join(project, "note.txt"), "utf8")).toBe("one\n");

    expect(ran.list()).toEqual([]);
  }, 60_000);

  it("fetches nothing for a project that names a command as its remote", async () => {
    const root = createRoot();
    const project = createRepository(root, "project");
    const ran = new CommandsThatRan(root);
    const missing = git(project, "rev-parse", "HEAD:note.txt");
    fs.rmSync(path.join(project, ".git", "objects", missing.slice(0, 2), missing.slice(2)), { force: true });
    for (const [setting, value] of [
      ["core.repositoryFormatVersion", "1"],
      ["extensions.partialClone", "origin"],
      ["remote.origin.promisor", "true"],
      ["protocol.ext.allow", "always"],
      ["remote.origin.url", `ext::sh -c ${ran.leaveName("fetch").replaceAll(" ", "% ")}`],
    ] as const) {
      git(project, "config", setting, value);
    }
    // The caller's own environment can't open it again.
    const safety = await readSafety(["-C", project], { ...cleanEnv, GIT_ALLOW_PROTOCOL: "ext:file" });

    expect(() => run(safety, ["cat-file", "-e", missing])).toThrow();

    expect(ran.list()).toEqual([]);
  }, 60_000);

  it("refuses a repository whose filter has an empty name", async () => {
    const root = createRoot();
    const project = createRepository(root, "project");
    const ran = new CommandsThatRan(root);
    git(project, "config", "filter..clean", `sh -c '${ran.leaveName("nameless filter")}; cat'`);

    await expect(readSafety(["-C", project], cleanEnv)).rejects.toThrow("Unsupported Git filter name");

    expect(ran.list()).toEqual([]);
  }, 60_000);
});

describe("the arguments for one command", () => {
  it("run nothing from the project's settings in any form that is in use", async () => {
    const { project, library, ran } = createProjectWithSubmodule();
    commitEntryForSignedCommit(project);
    git(project, "branch", "other");
    const change = () => fs.writeFileSync(path.join(project, "note.txt"), "changed\n");
    change();
    fs.writeFileSync(path.join(project, "..", "change.patch"), `${git(project, "diff", "-R", "note.txt")}\n`);
    ran.plant(project, "project");
    ran.plant(library, "library");
    const safety = await gitSafety(["-C", project], cleanEnv);

    for (const command of [
      ["add", "--", "note.txt"],
      ["apply", "../change.patch"],
      ["cat-file", "-e", "HEAD"],
      ["checkout", "HEAD", "--", "."],
      ["checkout", "other"],
      ["config", "--get", "core.hooksPath"],
      ["init", "--quiet"],
      ["ls-files", "--stage"],
      ["ls-tree", "HEAD"],
      ["reset", "--hard"],
      ["rev-list", "--count", "HEAD"],
      ["rev-parse", "HEAD"],
      ["show", "HEAD:note.txt"],
      ["show", "HEAD:entry"],
      ["symbolic-ref", "HEAD"],
      ["worktree", "add", "--no-checkout", "--detach", "../worktree"],
      ["worktree", "prune"],
    ]) {
      change();
      run(safety, command);
      expect({ command, ran: ran.list() }).toEqual({ command, ran: [] });
    }
    expect(run(safety, ["show", "HEAD:note.txt"])).toBe("signed\n");
  }, 60_000);

  it("are refused for a command that wasn't checked, wherever its name stands", async () => {
    const safety = await gitSafety(["-C", createRepository(createRoot(), "project")], cleanEnv);

    expect(() => safety.args(["log", "-1"])).toThrow("git log");
    expect(() => safety.args(["--namespace", "status", "commit"])).toThrow();
    expect(() => safety.args(["--version"])).toThrow();
  }, 60_000);
});

describe("listSubmodulesWithChanges", () => {
  it("names each submodule that holds uncommitted work and runs none of its commands", async () => {
    const root = createRoot();
    const source = createRepository(root, "source");
    const project = createRepository(root, "project");
    git(project, "submodule", "add", "-q", source, "edited");
    // Git records a repository inside another one as a submodule too.
    for (const folder of ["clean", "nested", "nested/deepest", "empty"]) git(project, "clone", "-q", source, folder);
    git(path.join(project, "nested"), "add", "deepest");
    git(path.join(project, "nested"), "commit", "-q", "-m", "add deepest");
    git(project, "add", "-A");
    git(project, "commit", "-q", "-m", "add submodules");
    fs.rmSync(path.join(project, "empty"), { recursive: true });
    fs.mkdirSync(path.join(project, "empty"));
    const ran = new CommandsThatRan(root);
    for (const name of ["edited", "clean", "nested"]) ran.plant(path.join(project, name), name);
    ran.plant(path.join(project, "nested", "deepest"), "deepest");
    fs.writeFileSync(path.join(project, "edited", "new.md"), "not committed\n");
    fs.writeFileSync(path.join(project, "nested", "deepest", "note.txt"), "not committed\n");

    const safety = await gitSafety(["-C", project], cleanEnv);

    expect(run(safety, ["status", "--porcelain"])).toBe("");
    // Options of Git itself in front of the command's name don't hide the command.
    expect(run(safety, ["--no-optional-locks", "-c", "core.quotePath=false", "status", "--porcelain"])).toBe("");
    await expect(listSubmodulesWithChanges(safety)).resolves.toEqual(["edited", "nested"]);
    // Like `git status`, it answers for the whole project when Git works in one of its folders.
    fs.mkdirSync(path.join(project, "docs"));
    const inFolder = await gitSafety(["-C", path.join(project, "docs")], cleanEnv);
    await expect(listSubmodulesWithChanges(inFolder)).resolves.toEqual(["edited", "nested"]);
    expect(ran.list()).toEqual([]);
  }, 60_000);

  it("counts a submodule that can't be read as changed", async () => {
    const root = createRoot();
    const source = createRepository(root, "source");
    const project = createRepository(root, "project");
    for (const name of ["broken", "clean", "refused"]) git(project, "submodule", "add", "-q", source, name);
    git(project, "commit", "-q", "-m", "add submodules");
    // Git hides this file on Windows, and a hidden file can't be overwritten there.
    fs.rmSync(path.join(project, "broken", ".git"));
    fs.writeFileSync(path.join(project, "broken", ".git"), "gitdir: ../nowhere\n");
    git(path.join(project, "refused"), "config", "filter..clean", "cat");

    const safety = await gitSafety(["-C", project], cleanEnv);

    await expect(listSubmodulesWithChanges(safety)).resolves.toEqual(["broken", "refused"]);
  }, 60_000);

  it("doesn't follow a link in the place of a submodule, which could lead in circles", async () => {
    const { project, library } = createProjectWithSubmodule();
    fs.rmSync(library, { recursive: true });
    fs.symlinkSync(project, library, "junction");

    const safety = await gitSafety(["-C", project], cleanEnv);

    await expect(listSubmodulesWithChanges(safety)).resolves.toEqual([]);
  }, 60_000);
});
