import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Git for building a fixture, without the GIT_ variables of the shell that started the tests. */
export function fixtureGit(cwd: string, ...args: string[]): string {
  const settings = [
    "user.name=Git Fixture",
    "user.email=git-fixture@example.invalid",
    "commit.gpgsign=false",
    "core.autocrlf=false",
    "protocol.file.allow=always",
  ].flatMap((setting) => ["-c", setting]);
  return execFileSync("git", [...settings, ...args], {
    cwd,
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** A repository with one commit that holds these files. */
export function createFixtureRepository(folder: string, files: Readonly<Record<string, string>>): string {
  fs.mkdirSync(folder, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
    fs.writeFileSync(path.join(folder, file), content);
  }
  fixtureGit(folder, "init", "-q", "-b", "main");
  fixtureGit(folder, "add", "-A");
  fixtureGit(folder, "commit", "-q", "-m", "first");
  return folder;
}

/**
 * Commands that a repository names in its own Git settings, which somebody else can have written. Each one that Git
 * runs leaves its name in a folder, so a test can say which of them ran.
 */
export class PlantedGitCommands {
  private readonly folder: string;

  public constructor(private readonly root: string) {
    this.folder = path.join(root, "commands-that-ran");
    fs.mkdirSync(this.folder);
  }

  public ran(): string[] {
    return fs.readdirSync(this.folder).sort();
  }

  /** A filter for `file` and commands that show its changes. */
  public plant(repository: string, owner: string, file: string): void {
    const attributes = path.resolve(repository, fixtureGit(repository, "rev-parse", "--git-path", "info/attributes"));
    fs.mkdirSync(path.dirname(attributes), { recursive: true });
    fs.appendFileSync(attributes, `${file} filter=planted diff=planted\n`);
    fixtureGit(repository, "config", "filter.planted.clean", `sh -c '${this.leaveName(`${owner} filter`)}; cat'`);
    fixtureGit(repository, "config", "diff.planted.command", `sh -c '${this.leaveName(`${owner} diff driver`)}'`);
    fixtureGit(repository, "config", "diff.external", `sh -c '${this.leaveName(`${owner} external diff`)}'`);
    // Shows a submodule's changes by starting Git there.
    fixtureGit(repository, "config", "diff.submodule", "diff");
    // Git reads a file through its filter again once the time on it changed.
    fs.utimesSync(path.join(repository, file), new Date(), new Date(Date.now() + 60_000));
  }

  /** A partial clone that lacks `revision` and names a command as the place to fetch it from. */
  public plantFetch(repository: string, revision: string): void {
    const object = fixtureGit(repository, "rev-parse", revision);
    const objects = path.resolve(repository, fixtureGit(repository, "rev-parse", "--git-path", "objects"));
    fs.rmSync(path.join(objects, object.slice(0, 2), object.slice(2)));
    for (const [setting, value] of [
      ["core.repositoryFormatVersion", "1"],
      ["extensions.partialClone", "origin"],
      ["remote.origin.promisor", "true"],
      ["protocol.ext.allow", "always"],
      ["remote.origin.url", `ext::sh -c ${this.leaveName("fetch").replaceAll(" ", "% ")}`],
    ] as const) {
      fixtureGit(repository, "config", setting, value);
    }
  }

  /** Adds the submodule `library` to a project, with commands of its own, and returns its folder. */
  public plantSubmodule(project: string, options: { newerCommit?: boolean } = {}): string {
    const source = createFixtureRepository(path.join(this.root, "library-source"), { "note.txt": "one\n" });
    fixtureGit(project, "submodule", "add", "-q", source, "library");
    fixtureGit(project, "commit", "-q", "-m", "add library");
    const library = path.join(project, "library");
    if (options.newerCommit) {
      fs.writeFileSync(path.join(library, "note.txt"), "two\n");
      fixtureGit(library, "commit", "-q", "-am", "newer library");
    }
    this.plant(library, "library", "note.txt");
    return library;
  }

  private leaveName(name: string): string {
    return `echo ran > "${path.join(this.folder, name).replaceAll("\\", "/")}"`;
  }
}
