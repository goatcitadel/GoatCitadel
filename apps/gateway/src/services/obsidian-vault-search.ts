import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  foldNoteText,
  MAX_NOTE_BYTES,
  readNoteFile,
  toVaultPath,
  walkObsidianNotes,
  type OpenObsidianVault,
} from "./obsidian-vault-files.js";

const NOTES_AT_ONCE = 16;
const EXCERPT_CHARS = 240;
const EXCERPT_LEAD_CHARS = 80;

export interface ObsidianNoteMatch {
  notePath: string;
  title: string;
  /** The folder in the vault, empty for a note at its top. */
  folder: string;
  excerpt: string;
  modifiedAt: string;
  score: number;
}

export interface ObsidianSearchResult {
  /** Best first. */
  matches: ObsidianNoteMatch[];
  totalMatches: number;
  notesSearched: number;
  /** What it could not look at, in plain words. Empty when every note was searched from start to end. */
  missed: string[];
}

/**
 * Finds the notes that have every word somewhere in their name, folder or text. Accents and case don't matter.
 * It reads the notes themselves on every search, a few at a time, so there is no index that could be out of date.
 */
export async function searchObsidianNotes(
  vault: OpenObsidianVault,
  query: string,
  options: { limit: number; signal?: AbortSignal },
): Promise<ObsidianSearchResult> {
  const words = readSearchWords(query);
  if (words.length === 0) throw new Error("Say which words to look for.");
  const matches: ObsidianNoteMatch[] = [];
  let notesSearched = 0;
  let closedNotes = 0;
  let closedFolders = 0;
  let longNotes = 0;

  const look = async (files: string[]) => {
    options.signal?.throwIfAborted();
    const notes = await Promise.all(
      files.map(async (file) => ({
        file,
        note: await readNoteFile(file, MAX_NOTE_BYTES).catch((error: NodeJS.ErrnoException) => error),
      })),
    );
    for (const { file, note } of notes) {
      // A very long note takes a while to look through, so other work gets its turn before each one.
      await nextTurn();
      if (note instanceof Error) {
        // A note that was moved or deleted since the folder was listed isn't missing from the search.
        if (note.code !== "ENOENT") closedNotes += 1;
        continue;
      }
      notesSearched += 1;
      if (note.truncated) longNotes += 1;
      const match = matchNote(toVaultPath(vault.root, file), note.text, words);
      if (match) matches.push({ ...match, modifiedAt: note.modifiedAt });
    }
  };

  const waiting: string[] = [];
  const walk = walkObsidianNotes(vault, { signal: options.signal, onUnreadableFolder: () => (closedFolders += 1) });
  for await (const files of walk) {
    waiting.push(...files);
    while (waiting.length >= NOTES_AT_ONCE) await look(waiting.splice(0, NOTES_AT_ONCE));
  }
  await look(waiting);

  matches.sort(
    (a, b) =>
      b.score - a.score || b.modifiedAt.localeCompare(a.modifiedAt) || a.notePath.localeCompare(b.notePath, "en"),
  );
  return {
    matches: matches.slice(0, options.limit),
    totalMatches: matches.length,
    notesSearched,
    missed: describeMissed(closedNotes, closedFolders, longNotes),
  };
}

function describeMissed(closedNotes: number, closedFolders: number, longNotes: number): string[] {
  const missed: string[] = [];
  if (closedNotes === 1) missed.push("1 note couldn't be opened. Another program may be using it.");
  if (closedNotes > 1) missed.push(`${closedNotes} notes couldn't be opened. Another program may be using them.`);
  if (closedFolders > 0) missed.push(`${closedFolders} folder${closedFolders === 1 ? "" : "s"} couldn't be opened.`);
  if (longNotes > 0) {
    missed.push(
      `Only the first ${MAX_NOTE_BYTES / 1024 / 1024} MB of ${longNotes} very long note${longNotes === 1 ? "" : "s"} was searched.`,
    );
  }
  return missed;
}

/** The words of a question, without the punctuation around them. "release-plan" is two words, "2026-12-25" is one. */
function readSearchWords(query: string): string[] {
  const words = foldNoteText(query.normalize("NFC"))
    .split(/\s+/u)
    .flatMap((word) => word.split(/(?<=\p{L})[-_/](?=\p{L})/u))
    .map((word) => word.replace(/^[^\p{L}\p{N}\p{S}#@]+|[^\p{L}\p{N}\p{S}#]+$/gu, ""));
  return [...new Set(words.filter(Boolean))];
}

function matchNote(
  notePath: string,
  rawText: string,
  words: string[],
): Omit<ObsidianNoteMatch, "modifiedAt"> | undefined {
  const text = rawText.normalize("NFC");
  const foldedText = foldNoteText(text);
  const foldedPath = foldNoteText(notePath.normalize("NFC"));
  if (!words.every((word) => foldedPath.includes(word) || foldedText.includes(word))) return undefined;
  const title = path.posix.basename(notePath).slice(0, -3);
  const foldedTitle = foldNoteText(title.normalize("NFC"));
  const headings = [...foldedText.matchAll(/^ {0,3}#{1,6}[ \t]+(.+)$/gmu)].map((heading) => heading[1]).join("\n");
  const phrase = words.join(" ");
  const score =
    words.reduce((total, word) => total + (foldedTitle.includes(word) ? 100 : headings.includes(word) ? 10 : 1), 0) +
    (foldedTitle === phrase ? 60 : foldedTitle.includes(phrase) ? 50 : foldedText.includes(phrase) ? 0.5 : 0);
  return {
    notePath,
    title,
    folder: notePath.includes("/") ? path.posix.dirname(notePath) : "",
    excerpt: readExcerpt(text, foldedText, words),
    score,
  };
}

/** A few lines around the line that has the most of the words, or the note's first words when only its name matched. */
function readExcerpt(text: string, foldedText: string, words: string[]): string {
  let best = { count: 0, at: 0 };
  for (let start = 0; start < foldedText.length; ) {
    const lineEnd = foldedText.indexOf("\n", start);
    const end = lineEnd < 0 ? foldedText.length : lineEnd;
    const places = words.map((word) => foldedText.slice(start, end).indexOf(word)).filter((place) => place >= 0);
    if (places.length > best.count) best = { count: places.length, at: start + Math.min(...places) };
    if (best.count === words.length) break;
    start = end + 1;
  }
  const settings = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/u.exec(text)?.[0].length ?? 0;
  const from = best.count > 0 ? wordStart(text, best.at - EXCERPT_LEAD_CHARS) : settings;
  const cut = text.slice(from, from + EXCERPT_CHARS);
  const isCut = from + EXCERPT_CHARS < text.length;
  // Only a cut-off word goes. In text without spaces the rest of the line can hold what was found.
  const shown = (isCut ? cut.replace(/\s+\S{0,30}$/u, "") : cut).replace(/\s+/gu, " ").trim();
  if (!shown) return "";
  return `${best.count > 0 && from > 0 ? "…" : ""}${shown}${isCut ? "…" : ""}`;
}

/** The first place at or after `from` where a word starts, unless that is far off, as in text without spaces. */
function wordStart(text: string, from: number): number {
  if (from <= 0) return 0;
  const space = text.slice(from, from + 30).search(/\s/u);
  return space < 0 ? from : from + space + 1;
}
