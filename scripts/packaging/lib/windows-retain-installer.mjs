import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const BUILD = /^\d+\.\d+\.\d+(?:[-.][0-9a-z.-]+)?-[a-f0-9]{40}$/iu;
const DIGEST = /^[a-f0-9]{64}$/u;
const INSTALLER = "installer.exe";
const EVIDENCE = "evidence.json";
const RELEASE_FILES = ["release-certificate.json", "release-certificate.sigstore.json"];
const RELEASE_DIRECTORY = "release-evidence";

async function statIfPresent(file) {
  try {
    return await lstat(file);
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

async function requireFile(file) {
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size === 0) {
    throw new Error("Expected a nonempty regular installer or evidence file.");
  }
  return info;
}

async function readEvidence(file, maxBytes = 2 * 1024 * 1024) {
  const info = await requireFile(file);
  if (info.size > maxBytes) throw new Error("Install evidence exceeds its size limit.");
  return JSON.parse(await readFile(file, "utf8"));
}

async function fileDigest(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function openStore(installRoot) {
  let directory = installRoot;
  if (!(await lstat(directory)).isDirectory()) throw new Error("The install root is not a regular directory.");
  for (const part of ["runtime", "updates", "installed"]) {
    directory = path.join(directory, part);
    if (!(await statIfPresent(directory))) {
      try {
        await mkdir(directory);
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
      }
    }
    if (!(await lstat(directory)).isDirectory()) {
      throw new Error("The retained installer directory is not a regular directory.");
    }
  }
  return directory;
}

async function readOwnedEntry(directory, build) {
  if (!BUILD.test(build) || !(await lstat(directory)).isDirectory()) return undefined;
  const files = await readdir(directory, { withFileTypes: true });
  if (
    files.some((file) =>
      file.name === RELEASE_DIRECTORY
        ? !file.isDirectory()
        : !file.isFile() || ![INSTALLER, EVIDENCE].includes(file.name),
    )
  )
    return undefined;
  if (!files.some((file) => file.name === INSTALLER) || !files.some((file) => file.name === EVIDENCE)) return undefined;
  const evidence = await readEvidence(path.join(directory, EVIDENCE));
  if (
    evidence.schemaVersion !== 1 ||
    evidence.build !== build ||
    !DIGEST.test(evidence.installerSha256) ||
    !Number.isFinite(Date.parse(evidence.installedAt))
  ) {
    return undefined;
  }
  const detachedRoot = path.join(directory, RELEASE_DIRECTORY);
  const hasDetached = files.some(({ name }) => name === RELEASE_DIRECTORY);
  const sidecars = hasDetached ? await readdir(detachedRoot, { withFileTypes: true }) : [];
  if (sidecars.some((file) => !file.isFile() || !RELEASE_FILES.includes(file.name))) return undefined;
  return { evidence, hasDetached, sidecars };
}

async function prunePreviousInstallers(store, currentBuild) {
  const entries = [];
  for (const item of await readdir(store, { withFileTypes: true })) {
    if (!item.isDirectory() || item.name === currentBuild || !BUILD.test(item.name)) continue;
    const directory = path.join(store, item.name);
    let entry;
    try {
      entry = await readOwnedEntry(directory, item.name);
    } catch {
      // A damaged or foreign directory is not owned by this retention pass.
      continue;
    }
    if (entry) entries.push({ directory, ...entry });
  }
  entries.sort((left, right) => Date.parse(right.evidence.installedAt) - Date.parse(left.evidence.installedAt));
  for (const entry of entries.slice(2)) {
    // Delete only the files belonging to this exact owned entry.
    const current = await readOwnedEntry(entry.directory, entry.evidence.build);
    if (!current || current.evidence.installerSha256 !== entry.evidence.installerSha256) continue;
    if (current.hasDetached) {
      const detachedRoot = path.join(entry.directory, RELEASE_DIRECTORY);
      for (const file of current.sidecars) await unlink(path.join(detachedRoot, file.name));
      await rmdir(detachedRoot);
    }
    await unlink(path.join(entry.directory, INSTALLER));
    await unlink(path.join(entry.directory, EVIDENCE));
    await rmdir(entry.directory);
  }
}

export async function retainWindowsInstaller({ installRoot, installer, installedAt = new Date().toISOString() }) {
  if (!path.isAbsolute(installRoot) || !path.isAbsolute(installer) || !Number.isFinite(Date.parse(installedAt))) {
    throw new Error("Retention requires absolute paths and an installed timestamp.");
  }
  const appRoot = path.join(installRoot, "app");
  if (!(await lstat(appRoot)).isDirectory()) throw new Error("The installed app path is not a regular directory.");
  const manifest = await readEvidence(path.join(appRoot, "release-manifest.json"), 16 * 1024 * 1024);
  const build = [manifest.version, manifest.sourceCommit].join("-");
  if (!BUILD.test(build) || !["windows-x64", "windows-arm64"].includes(manifest.target)) {
    throw new Error("The installed Windows build identity is incomplete.");
  }
  const source = await requireFile(installer);
  const sha256 = await fileDigest(installer);
  const store = await openStore(installRoot);
  const destination = path.join(store, build);
  if (await statIfPresent(destination)) {
    const existing = await readOwnedEntry(destination, build);
    if (
      existing?.evidence.installerSha256 !== sha256 ||
      (await fileDigest(path.join(destination, INSTALLER))) !== sha256
    ) {
      throw new Error("Existing retained installer does not match the committed installer.");
    }
  } else {
    const stage = await mkdtemp(path.join(store, ".install-"));
    try {
      const copy = path.join(stage, INSTALLER);
      await copyFile(installer, copy);
      if ((await fileDigest(copy)) !== sha256) throw new Error("The installer changed during retention.");
      const detachedEvidence = {};
      const detachedRoot = path.join(appRoot, RELEASE_DIRECTORY);
      const detachedInfo = await statIfPresent(detachedRoot);
      if (detachedInfo && !detachedInfo.isDirectory())
        throw new Error("The release evidence directory is not regular.");
      for (const name of RELEASE_FILES) {
        const file = path.join(detachedRoot, name);
        if (!(await statIfPresent(file))) continue;
        const info = await requireFile(file);
        if (info.size > 2 * 1024 * 1024) throw new Error("Detached release evidence exceeds its size limit.");
        const output = path.join(stage, RELEASE_DIRECTORY);
        await mkdir(output, { recursive: true });
        const copy = path.join(output, name);
        await copyFile(file, copy);
        detachedEvidence[name] = await fileDigest(copy);
      }
      await writeFile(
        path.join(stage, EVIDENCE),
        JSON.stringify({
          schemaVersion: 1,
          // This helper is extracted and run on its own by Setup.
          rollbackProtocol: 2,
          build,
          version: manifest.version,
          sourceCommit: manifest.sourceCommit,
          target: manifest.target,
          installedAt,
          installerSha256: sha256,
          installerSizeBytes: source.size,
          detachedEvidence,
        }),
        { flag: "wx" },
      );
      await rename(stage, destination);
    } finally {
      // Only this call owns the path returned by mkdtemp.
      await rm(stage, { recursive: true, force: true });
    }
  }
  await prunePreviousInstallers(store, build);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [installRoot, installer] = process.argv.slice(2);
  try {
    if (!installRoot || !installer) throw new Error("Missing the install root or Setup executable path.");
    await retainWindowsInstaller({ installRoot, installer });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
