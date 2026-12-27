import type { Dirent } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";

/** Reading and searching look at this much of one note, so one huge file can't fill the Gateway's memory. */
export const MAX_NOTE_BYTES = 2 * 1024 * 1024;
const NOTE_END_BYTES = 64 * 1024;
const MAX_CHECKED_FOLDERS = 5_000;
/** The longest name of one file or folder that Windows, macOS and Linux accept. */
const MAX_NAME_LENGTH = 255;
/** Like "a+", but a note that is gone by now is not made anew. */
const ADD_TO_EXISTING = fs.constants.O_RDWR | fs.constants.O_APPEND;

/** A vault as its settings name it. No folders listed means the whole vault. */
export interface ObsidianVaultLocation {
  readonly vaultPath: string;
  readonly folders: readonly string[];
}

/** The real paths behind those settings: a link never reaches outside them. */
export interface OpenObsidianVault {
  readonly root: string;
  readonly allowedRoots: readonly string[];
}

export interface ObsidianNoteText {
  readonly notePath: string;
  readonly text: string;
  /** True when the note is longer than was asked for and `text` holds only its start. */
  readonly truncated: boolean;
  readonly modifiedAt: string;
}

interface LocatedNote {
  readonly realPath: string;
  readonly notePath: string;
  readonly exists: boolean;
}

export interface ObsidianVaultCheck {
  /** What is wrong with the vault folder or a listed folder, in words for the person who typed it. */
  readonly problem?: string;
  /** False when the vault folder itself can't be opened. */
  readonly isReachable: boolean;
  readonly hasNotes: boolean;
}

export async function checkObsidianVault(location: ObsidianVaultLocation): Promise<ObsidianVaultCheck> {
  const { vaultPath, folders } = location;
  const wrong = (problem: string, isReachable = false) => ({ problem, isReachable, hasNotes: false });
  if (!vaultPath) return wrong("Enter the folder of your Obsidian vault.");
  if (!isFullPath(vaultPath)) {
    return wrong("Enter the full path of your vault folder, for example D:\\Notes or /srv/notes.");
  }
  let root: string;
  try {
    root = await fs.realpath(vaultPath);
    if (!(await fs.stat(root)).isDirectory()) {
      return wrong(`“${vaultPath}” is a file. Enter the folder that holds your notes.`);
    }
    await fs.readdir(root);
  } catch (error) {
    return wrong(
      isMissing(error)
        ? `GoatCitadel can't find “${vaultPath}”. Check the path on the computer GoatCitadel runs on.`
        : `GoatCitadel can't read “${vaultPath}”. Check that you gave it permission to open this folder.`,
    );
  }
  for (const folder of folders) {
    const problem = await describeListedFolder(root, folder);
    if (problem) return wrong(problem, true);
  }
  const firstNotes = await walkObsidianNotes(
    { root, allowedRoots: [root] },
    { maxFolders: MAX_CHECKED_FOLDERS },
  ).next();
  if (!firstNotes.done) return { isReachable: true, hasNotes: true };
  // A vault Obsidian has just made holds only its settings folder.
  if (await isFolder(path.join(root, ".obsidian"))) return { isReachable: true, hasNotes: false };
  return wrong(
    `GoatCitadel found no notes (.md files) in “${vaultPath}”. Choose the folder you open in Obsidian.`,
    true,
  );
}

async function describeListedFolder(root: string, folder: string): Promise<string | undefined> {
  const segments = splitPath(folder);
  if (path.isAbsolute(folder) || segments.includes("..")) {
    return `“${folder}” is outside this vault. List only folders inside it, such as Projects/Garden.`;
  }
  if (segments.some(isHidden)) return `“${folder}” is a hidden folder, which GoatCitadel leaves out.`;
  let real: string;
  try {
    real = await fs.realpath(path.join(root, ...segments));
  } catch {
    return `This vault has no folder “${folder}”. Check its name.`;
  }
  if (!isInside(root, real) || toVaultPath(root, real).split("/").some(isHidden)) {
    return `“${folder}” is a link that leads out of this vault. List only folders inside it.`;
  }
  return (await isFolder(real)) ? undefined : `“${folder}” is a file. List only folders.`;
}

/** Resolves the vault and its listed folders to real paths. A listed folder that a link leads out gives no access. */
export async function openObsidianVault(location: ObsidianVaultLocation): Promise<OpenObsidianVault> {
  if (!location.vaultPath) throw new Error("No Obsidian vault is set up.");
  let root: string;
  try {
    root = await fs.realpath(location.vaultPath);
  } catch (error) {
    throw new Error(
      `GoatCitadel can't open the vault folder “${location.vaultPath}”. Check that its drive is connected.`,
      { cause: error },
    );
  }
  if (location.folders.length === 0) return { root, allowedRoots: [root] };
  const allowedRoots: string[] = [];
  for (const folder of location.folders) {
    const segments = splitPath(folder);
    if (path.isAbsolute(folder) || segments.includes("..")) continue;
    // A listed folder that isn't there yet still counts, so a first note can make it.
    const resolved = await resolveRealPath(path.join(root, ...segments)).catch(() => undefined);
    if (!resolved || !isInside(root, resolved.realPath)) continue;
    if (!toVaultPath(root, resolved.realPath).split("/").some(isHidden)) allowedRoots.push(resolved.realPath);
  }
  return { root, allowedRoots };
}

/**
 * Every note GoatCitadel may use, one folder at a time, as full paths. Dot folders are left out and links are not
 * followed: a link's target inside the allowed folders is listed where it really is.
 */
export async function* walkObsidianNotes(
  vault: OpenObsidianVault,
  options: { signal?: AbortSignal; maxFolders?: number; onUnreadableFolder?: () => void } = {},
): AsyncGenerator<string[], undefined> {
  const folders = [...vault.allowedRoots];
  const seen = new Set<string>();
  for (let index = 0; index < folders.length && index < (options.maxFolders ?? Infinity); index += 1) {
    options.signal?.throwIfAborted();
    const folder = folders[index]!;
    if (seen.has(folder)) continue;
    seen.add(folder);
    let entries: Dirent[];
    try {
      entries = await fs.readdir(folder, { withFileTypes: true });
    } catch (error) {
      if (!isMissing(error)) options.onUnreadableFolder?.();
      continue;
    }
    const notes: string[] = [];
    for (const entry of entries) {
      if (isHidden(entry.name)) continue;
      const fullPath = path.join(folder, entry.name);
      // Windows can report a cloud drive's own files as links here; lstat tells them from real links.
      const kind = entry.isSymbolicLink() ? await fs.lstat(fullPath).catch(() => undefined) : entry;
      if (kind?.isDirectory()) folders.push(fullPath);
      else if (kind?.isFile() && isNoteName(entry.name)) notes.push(fullPath);
    }
    if (notes.length > 0) yield notes;
  }
}

/**
 * The note a person means by a path or just a name: the exact path first, then the only note whose path ends in it,
 * whatever its case and accents. A name nothing matches comes back as given, for a note that doesn't exist yet.
 */
export async function findObsidianNote(
  vault: OpenObsidianVault,
  requested: string,
  signal?: AbortSignal,
): Promise<{ notePath: string; exists: boolean }> {
  const { notePath, exists, outside } = await placeNote(vault, requested);
  if (exists && !outside) return { notePath, exists };
  const wanted = `/${foldNoteText(notePath.normalize("NFC"))}`;
  const found: string[] = [];
  for await (const files of walkObsidianNotes(vault, { signal })) {
    for (const file of files) {
      const candidate = toVaultPath(vault.root, file);
      if (`/${foldNoteText(candidate.normalize("NFC"))}`.endsWith(wanted)) found.push(candidate);
    }
  }
  if (found.length > 1) {
    const named = found.sort().map((candidate) => `“${candidate}”`);
    const shown = named.length > 5 ? [...named.slice(0, 5), `${named.length - 5} more`] : named;
    throw new Error(
      `This vault has ${found.length} notes called “${notePath.slice(0, -3)}”: ${listInWords(shown)}. Say which one you mean.`,
    );
  }
  if (found[0]) return { notePath: found[0], exists: true };
  if (outside) throw outside;
  return { notePath, exists: false };
}

export async function readObsidianNote(
  vault: OpenObsidianVault,
  requested: string,
  maxBytes = MAX_NOTE_BYTES,
): Promise<ObsidianNoteText> {
  const { realPath, notePath, exists } = await locateNote(vault, requested);
  if (!exists) throw noteNotFound(notePath);
  try {
    return { notePath, ...(await readNoteFile(realPath, maxBytes)) };
  } catch (error) {
    throw describeNoteError(notePath, error);
  }
}

/** Reads a note's start, up to `maxBytes`. The path must come from `walkObsidianNotes` or `locateNote`. */
export async function readNoteFile(realPath: string, maxBytes: number): Promise<Omit<ObsidianNoteText, "notePath">> {
  const handle = await fs.open(realPath, "r");
  try {
    const { size, mtime } = await handle.stat();
    const bytes = await readBytes(handle, 0, Math.min(size, maxBytes));
    // Decoding as a stream leaves out a character the size limit cut in half, and a byte order mark.
    const text = new TextDecoder().decode(bytes, { stream: true });
    return { text, truncated: size > maxBytes, modifiedAt: mtime.toISOString() };
  } finally {
    await handle.close();
  }
}

/**
 * Adds text after one blank line and never rewrites what is there, so Obsidian can have the note open. The note and
 * its folders are made when they don't exist. `beforeWrite` runs once the note is open and nothing has been added: an
 * error it throws stops the write and leaves the vault as it was.
 */
export async function appendToObsidianNote(
  vault: OpenObsidianVault,
  requested: string,
  text: string,
  options: { mustExist?: boolean; beforeWrite?: () => void | Promise<void> } = {},
): Promise<{ notePath: string; created: boolean }> {
  const lines = cleanAddedText(text).split("\n");
  return inWriteOrder(async () => {
    const note = await locateNote(vault, requested);
    if (options.mustExist && !note.exists) {
      throw new Error(
        `The note “${note.notePath.slice(0, -3)}” was renamed, moved or deleted after this was asked, so nothing was added. Ask again and say which note to use.`,
      );
    }
    const { handle, undo } = await openToAdd(note);
    let isStopped = true;
    try {
      const { lineBreak, gap } = await readNoteEnd(handle);
      await options.beforeWrite?.();
      isStopped = false;
      await handle.appendFile(`${gap}${lines.join(lineBreak)}${lineBreak}`, "utf8");
    } finally {
      await handle.close();
      if (isStopped) await undo();
    }
    return { notePath: note.notePath, created: !note.exists };
  });
}

/** Opens a note to add to. One that doesn't exist is made with its folders, and `undo` takes away what was made. */
async function openToAdd({
  realPath,
  notePath,
  exists,
}: LocatedNote): Promise<{ handle: FileHandle; undo: () => Promise<void> }> {
  let firstNewFolder: string | undefined;
  const undo = async () => {
    if (!exists) await removeEmptyNote(realPath, firstNewFolder);
  };
  try {
    if (!exists) firstNewFolder = await fs.mkdir(path.dirname(realPath), { recursive: true });
    return { handle: await fs.open(realPath, exists ? ADD_TO_EXISTING : "a+"), undo };
  } catch (error) {
    await undo();
    throw describeNoteError(notePath, error);
  }
}

/** Takes away a note and folders that were just made, unless somebody has put something in them since. */
async function removeEmptyNote(realPath: string, firstNewFolder: string | undefined): Promise<void> {
  const size = await fs.stat(realPath).then(
    (info) => info.size,
    () => undefined,
  );
  if (size || (size === 0 && !(await isRemoved(fs.unlink(realPath)))) || !firstNewFolder) return;
  // On Windows mkdir names the folder it made in the long form, \\?\D:\Notes, so both are compared in that form.
  const outermost = path.toNamespacedPath(firstNewFolder);
  let folder = path.toNamespacedPath(path.dirname(realPath));
  while (isInside(outermost, folder) && (await isRemoved(fs.rmdir(folder)))) folder = path.dirname(folder);
}

/** False for what can't be removed, such as a folder that isn't empty. It stays, which does no harm. */
async function isRemoved(removal: Promise<void>): Promise<boolean> {
  return removal.then(
    () => true,
    () => false,
  );
}

/** The text as it will stand in the note: no blank lines around it, one kind of line break. */
export function cleanAddedText(text: string): string {
  const cleaned = text
    .replace(/\r\n?/gu, "\n")
    .replace(/^(?:[ \t]*\n)+/u, "")
    .trimEnd();
  if (!cleaned.trim()) throw new Error("There is no text to add.");
  return cleaned;
}

/** Lower case without accents, and never another length, so a position in it is the same position in the text. */
export function foldNoteText(text: string): string {
  const lower = text.toLowerCase();
  const sameLength =
    lower.length === text.length
      ? lower
      : Array.from(text, (letter) => letter.toLowerCase().slice(0, letter.length).padEnd(letter.length)).join("");
  return sameLength.replace(/[\u00c0-\u024f\u0370-\u03ff\u1e00-\u1fff]/gu, (letter) =>
    letter.normalize("NFD").charAt(0),
  );
}

export function listInWords(items: readonly string[]): string {
  return new Intl.ListFormat("en-GB").format(items);
}

export function toVaultPath(root: string, fullPath: string): string {
  return path.relative(root, fullPath).replaceAll("\\", "/");
}

async function locateNote(vault: OpenObsidianVault, requested: string): Promise<LocatedNote> {
  const { outside, ...note } = await placeNote(vault, requested);
  if (outside) throw outside;
  return note;
}

/** Where a path leads. `outside` is the refusal for a note that none of the folders GoatCitadel may use holds. */
async function placeNote(vault: OpenObsidianVault, requested: string): Promise<LocatedNote & { outside?: Error }> {
  const segments = splitPath(requested);
  const asked = segments.join("/");
  if (segments.length === 0) throw new Error("Say which note, such as Projects/Garden.md.");
  if (segments.includes("..")) throw new Error("A note's path can't contain “..”.");
  if (!isNoteName(asked)) throw new Error("GoatCitadel only opens notes, which end in .md.");
  // On Windows these names reach something else than a file of that name, such as a hidden stream or a device.
  if (process.platform === "win32") segments.forEach(assertUsableName);
  if (segments.some(isHidden)) throw hiddenNote(asked);
  const fullPath = path.join(vault.root, ...segments);
  const resolved = await resolveRealPath(fullPath).catch((error: unknown) => {
    throw describeNoteError(asked, error);
  });
  const behindLink = new Error(
    `“${asked}” is behind a link that leads out of the folders GoatCitadel may use. Nothing was opened.`,
  );
  if (!resolved || !isInside(vault.root, resolved.realPath)) throw behindLink;
  const notePath = toVaultPath(vault.root, resolved.realPath);
  if (notePath.split("/").some(isHidden)) throw hiddenNote(asked);
  const isAllowed = vault.allowedRoots.some((allowed) => isInside(allowed, resolved.realPath));
  // macOS opens a name in any case and accent form and answers with the one on the disk. That is no link.
  const fold = (value: string) => value.normalize("NFC").toLowerCase();
  if (!isAllowed && path.relative(fold(fullPath), fold(resolved.realPath)) !== "") throw behindLink;
  if (!isNoteName(notePath)) throw new Error("GoatCitadel only opens notes, which end in .md.");
  resolved.missing.forEach(assertUsableName);
  return {
    realPath: resolved.realPath,
    notePath,
    exists: resolved.missing.length === 0,
    ...(isAllowed ? {} : { outside: noteOutsideFolders(vault, asked) }),
  };
}

function noteOutsideFolders(vault: OpenObsidianVault, asked: string): Error {
  const allowed = vault.allowedRoots.map((folder) => `“${toVaultPath(vault.root, folder)}”`);
  return new Error(
    `“${asked}” is outside the folders GoatCitadel may use in this vault.${allowed.length > 0 ? ` It may use ${listInWords(allowed)}.` : ""}`,
  );
}

/**
 * The real path of `target`, with the part that doesn't exist yet at the end. Undefined for a link whose target is
 * gone: it has no real path, and writing through it would make the target.
 */
async function resolveRealPath(target: string): Promise<{ realPath: string; missing: string[] } | undefined> {
  try {
    return { realPath: await fs.realpath(target), missing: [] };
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  const isLink = await fs.lstat(target).then(
    (info) => info.isSymbolicLink(),
    () => false,
  );
  const parent = path.dirname(target);
  if (isLink || parent === target) return undefined;
  const resolved = await resolveRealPath(parent);
  const name = path.basename(target);
  return resolved && { realPath: path.join(resolved.realPath, name), missing: [...resolved.missing, name] };
}

/** How the note ends: the line break it uses, and what is missing for one blank line before the next text. */
async function readNoteEnd(handle: FileHandle): Promise<{ lineBreak: string; gap: string }> {
  const { size } = await handle.stat();
  // Bytes as single characters: line breaks and spaces are never part of a longer UTF-8 character.
  const end = (await readBytes(handle, Math.max(0, size - NOTE_END_BYTES), NOTE_END_BYTES)).toString("latin1");
  const sample = end.includes("\n") ? end : (await readBytes(handle, 0, NOTE_END_BYTES)).toString("latin1");
  const lineBreak = sample[sample.lastIndexOf("\n") - 1] === "\r" ? "\r\n" : "\n";
  let length = end.length;
  let breaks = 0;
  while (length > 0 && " \t\r\n".includes(end[length - 1]!)) {
    length -= 1;
    if (end[length] === "\n") breaks += 1;
  }
  const isEmpty = length === 0 || (length === size && end.slice(0, length) === "\u00ef\u00bb\u00bf");
  // Text after a tab or spaces would read as code or as part of a list, so it never goes on such a line.
  const unfinishedLine = /[ \t]$/u.test(end) ? 1 : 0;
  return { lineBreak, gap: lineBreak.repeat(Math.max(unfinishedLine, isEmpty ? 0 : 2 - breaks)) };
}

async function readBytes(handle: FileHandle, start: number, length: number): Promise<Buffer> {
  const { size } = await handle.stat();
  const buffer = Buffer.alloc(Math.max(0, Math.min(length, size - start)));
  let read = 0;
  while (read < buffer.length) {
    const { bytesRead } = await handle.read(buffer, read, buffer.length - read, start + read);
    if (bytesRead === 0) break;
    read += bytesRead;
  }
  return buffer.subarray(0, read);
}

let lastWrite: Promise<unknown> = Promise.resolve();

/** One write at a time, in the order they came: each one reads how its note ends before it adds to it. */
function inWriteOrder<T>(write: () => Promise<T>): Promise<T> {
  const current = lastWrite.then(write);
  lastWrite = current.catch(() => undefined);
  return current;
}

function describeNoteError(notePath: string, error: unknown): Error {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (isMissing(error)) return noteNotFound(notePath);
  if (code === "ENAMETOOLONG") return nameTooLong(notePath);
  if (code === "EBUSY") {
    return new Error(
      `“${notePath}” can't be opened right now. Another program may be using it. Try again in a moment.`,
      { cause: error },
    );
  }
  return new Error(`“${notePath}” can't be opened. Check that GoatCitadel has permission to open it.`, {
    cause: error,
  });
}

function noteNotFound(notePath: string): Error {
  return new Error(`There is no note “${notePath}” in this vault.`);
}

function hiddenNote(notePath: string): Error {
  return new Error(`“${notePath}” is in a hidden folder, which GoatCitadel leaves out.`);
}

function nameTooLong(name: string): Error {
  return new Error(`“${name.slice(0, 40)}…” is too long a name for a note or folder.`);
}

function assertUsableName(name: string): void {
  if (name.length > MAX_NAME_LENGTH) throw nameTooLong(name);
  if (/[<>:"|?*\p{Cc}]|[. ]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu.test(name)) {
    throw new Error(
      `“${name}” can't be used as a name for a note or folder. Leave out < > : " | ? * and a dot or space at the end.`,
    );
  }
}

export function splitPath(value: string): string[] {
  return value
    .trim()
    .split(/[\\/]+/u)
    .filter((segment) => segment !== "" && segment !== ".");
}

function isFullPath(value: string): boolean {
  // On Windows "\Notes" depends on the current drive, so only a drive or a network share makes a path full.
  return path.isAbsolute(value) && (process.platform !== "win32" || path.parse(value).root.length > 1);
}

export function isInside(folder: string, target: string): boolean {
  const relative = path.relative(folder, target);
  return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..";
}

function isHidden(name: string): boolean {
  return name.startsWith(".");
}

function isNoteName(name: string): boolean {
  return name.toLowerCase().endsWith(".md");
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function isFolder(target: string): Promise<boolean> {
  return fs.stat(target).then(
    (info) => info.isDirectory(),
    () => false,
  );
}
