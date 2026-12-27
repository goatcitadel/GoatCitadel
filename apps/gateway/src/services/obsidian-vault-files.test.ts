import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appendToObsidianNote,
  checkObsidianVault,
  findObsidianNote,
  openObsidianVault,
  readObsidianNote,
  walkObsidianNotes,
} from "./obsidian-vault-files.js";
import { linkFolder, lockFileOnWindows, readText, TempVaults, writeNotes } from "./obsidian-vault-test-fixtures.js";

const vaults = new TempVaults();
const onWindows = process.platform === "win32";

afterEach(() => vaults.removeAll());

async function open(vaultPath: string, folders: string[] = []) {
  return openObsidianVault({ vaultPath, folders });
}

async function listNotes(vaultPath: string, folders: string[] = []): Promise<string[]> {
  const vault = await open(vaultPath, folders);
  const notes: string[] = [];
  for await (const files of walkObsidianNotes(vault)) {
    notes.push(...files.map((file) => path.relative(vault.root, file).replaceAll("\\", "/")));
  }
  return notes.sort();
}

describe("checking the vault folder", () => {
  it("accepts a folder with notes, and one without notes that Obsidian made", async () => {
    const vault = await vaults.create({ "Projects/Garden plan.md": "Beans" });
    await expect(checkObsidianVault({ vaultPath: vault, folders: [] })).resolves.toMatchObject({
      isReachable: true,
      hasNotes: true,
    });
    await expect(checkObsidianVault({ vaultPath: vault, folders: ["Projects"] })).resolves.toMatchObject({
      isReachable: true,
      hasNotes: true,
    });

    const fresh = await vaults.create({ ".obsidian/app.json": "{}" });
    await expect(checkObsidianVault({ vaultPath: fresh, folders: [] })).resolves.toMatchObject({
      isReachable: true,
      hasNotes: false,
    });
  });

  it("says plainly what is wrong with the folder", async () => {
    const vault = await vaults.create({ "Garden.md": "Beans", "Empty/list.txt": "no note" });
    const problem = async (vaultPath: string, folders: string[] = []) =>
      (await checkObsidianVault({ vaultPath, folders })).problem;

    await expect(problem("")).resolves.toBe("Enter the folder of your Obsidian vault.");
    await expect(problem("Notes")).resolves.toContain("Enter the full path of your vault folder");
    await expect(problem(path.join(vault, "Missing"))).resolves.toBe(
      `GoatCitadel can't find “${path.join(vault, "Missing")}”. Check the path on the computer GoatCitadel runs on.`,
    );
    await expect(problem(path.join(vault, "Garden.md"))).resolves.toBe(
      `“${path.join(vault, "Garden.md")}” is a file. Enter the folder that holds your notes.`,
    );
    await expect(problem(path.join(vault, "Empty"))).resolves.toBe(
      `GoatCitadel found no notes (.md files) in “${path.join(vault, "Empty")}”. Choose the folder you open in Obsidian.`,
    );
  });

  it("says which allowed folder is missing, outside the vault, hidden or a file", async () => {
    const outside = await vaults.create({ "Secret.md": "outside" });
    const vault = await vaults.create({ "Garden.md": "Beans", ".obsidian/app.json": "{}" });
    await linkFolder(outside, path.join(vault, "Linked"));
    const problem = async (folder: string) =>
      (await checkObsidianVault({ vaultPath: vault, folders: [folder] })).problem;

    await expect(problem("Projects")).resolves.toBe("This vault has no folder “Projects”. Check its name.");
    await expect(problem("../Other")).resolves.toBe(
      "“../Other” is outside this vault. List only folders inside it, such as Projects/Garden.",
    );
    await expect(problem("Linked")).resolves.toBe(
      "“Linked” is a link that leads out of this vault. List only folders inside it.",
    );
    await expect(problem(".obsidian")).resolves.toBe("“.obsidian” is a hidden folder, which GoatCitadel leaves out.");
    await expect(problem("Garden.md")).resolves.toBe("“Garden.md” is a file. List only folders.");
  });

  it.runIf(onWindows)("asks for the drive when a Windows path has none", async () => {
    for (const vaultPath of ["\\Notes", "/Notes", "D:Notes"]) {
      const check = await checkObsidianVault({ vaultPath, folders: [] });
      expect(check.problem, vaultPath).toContain("Enter the full path of your vault folder");
    }
  });
});

describe("listing notes", () => {
  it("covers the whole vault by default and leaves out dot folders, dot files and other files", async () => {
    const vault = await vaults.create({
      "Inbox.md": "",
      "Projects/Garden plan.md": "",
      "Projects/Deep/er/Compost.MD": "",
      "Projects/photo.png": "",
      ".obsidian/plugins/note.md": "",
      ".trash/Old.md": "",
      "Projects/.hidden/Note.md": "",
      ".dot.md": "",
      "Café ☕/Crème brûlée 🍮.md": "",
    });

    await expect(listNotes(vault)).resolves.toEqual([
      "Café ☕/Crème brûlée 🍮.md",
      "Inbox.md",
      "Projects/Deep/er/Compost.MD",
      "Projects/Garden plan.md",
    ]);
    await expect(listNotes(vault, ["Projects/Deep", "Projects"])).resolves.toEqual([
      "Projects/Deep/er/Compost.MD",
      "Projects/Garden plan.md",
    ]);
  });

  it("never follows a link, whether it leads out of the vault or back into it", async () => {
    const outside = await vaults.create({ "Secret.md": "outside" });
    const vault = await vaults.create({ "Projects/Garden.md": "", "Private/Diary.md": "" });
    await linkFolder(outside, path.join(vault, "Projects", "Outside"));
    await linkFolder(path.join(vault, "Private"), path.join(vault, "Projects", "Back"));
    await linkFolder(outside, path.join(vault, "LinkedRoot"));

    await expect(listNotes(vault)).resolves.toEqual(["Private/Diary.md", "Projects/Garden.md"]);
    await expect(listNotes(vault, ["Projects"])).resolves.toEqual(["Projects/Garden.md"]);
    await expect(listNotes(vault, ["LinkedRoot"])).resolves.toEqual([]);
  });

  it("stops when it is cancelled", async () => {
    const vault = await open(await vaults.create({ "A/1.md": "", "B/2.md": "", "C/3.md": "" }));
    const controller = new AbortController();
    const walk = async () => {
      for await (const _files of walkObsidianNotes(vault, { signal: controller.signal })) {
        controller.abort(new Error("stopped"));
      }
    };
    await expect(walk()).rejects.toThrow("stopped");
  });
});

describe("reading a note", () => {
  it("reads names with spaces, accents and emoji, and reports the name as it is on disk", async () => {
    const vault = await open(await vaults.create({ "Café ☕/Crème brûlée 🍮.md": "\uFEFFSugar\r\nCream" }));
    const note = await readObsidianNote(vault, "Café ☕\\Crème brûlée 🍮.md");
    expect(note).toMatchObject({ notePath: "Café ☕/Crème brûlée 🍮.md", text: "Sugar\r\nCream", truncated: false });
    expect(Date.parse(note.modifiedAt)).toBeGreaterThan(0);
  });

  it("refuses everything outside the folders it may use", async () => {
    const outside = await vaults.create({ "Secret.md": "outside" });
    const root = await vaults.create({
      "Projects/Garden.md": "Beans",
      "Private/Diary.md": "secret",
      ".trash/Old.md": "old",
      "Projects/list.txt": "text",
    });
    await linkFolder(outside, path.join(root, "Projects", "Outside"));
    await linkFolder(path.join(root, "Private"), path.join(root, "Projects", "Back"));
    await linkFolder(path.join(root, ".trash"), path.join(root, "Projects", "Bin"));
    const vault = await open(root, ["Projects"]);
    const whole = await open(root);

    await expect(readObsidianNote(vault, "Private/Diary.md")).rejects.toThrow(
      "“Private/Diary.md” is outside the folders GoatCitadel may use in this vault.",
    );
    await expect(readObsidianNote(vault, "Projects/Back/Diary.md")).rejects.toThrow(
      "“Projects/Back/Diary.md” is behind a link that leads out of the folders GoatCitadel may use.",
    );
    await expect(readObsidianNote(whole, "Projects/Outside/Secret.md")).rejects.toThrow("behind a link");
    await expect(readObsidianNote(whole, ".trash/Old.md")).rejects.toThrow(
      "“.trash/Old.md” is in a hidden folder, which GoatCitadel leaves out.",
    );
    await expect(readObsidianNote(whole, "Projects/Bin/Old.md")).rejects.toThrow("hidden folder");
    await expect(readObsidianNote(whole, "../Projects/Garden.md")).rejects.toThrow("A note's path can't contain “..”.");
    await expect(readObsidianNote(whole, "Projects/list.txt")).rejects.toThrow(
      "GoatCitadel only opens notes, which end in .md.",
    );
    await expect(readObsidianNote(whole, "Projects/Beans.md")).rejects.toThrow(
      "There is no note “Projects/Beans.md” in this vault.",
    );
  });

  it.runIf(onWindows)("refuses the hidden folder's short name and a hidden stream of another file", async () => {
    const root = await vaults.create({ ".obsidian/app.md": "settings", "Garden.md": "Beans" });
    const vault = await open(root);
    await expect(readObsidianNote(vault, "Garden.md:secret.md")).rejects.toThrow("can't be used as a name");
    await expect(readObsidianNote(vault, "OBSIDI~1/app.md")).rejects.toThrow(/hidden folder|There is no note/);
  });

  it("reads the start of a very long note and says so", async () => {
    const vault = await open(await vaults.create({ "Long.md": "é".repeat(1_500_000) }));
    const note = await readObsidianNote(vault, "Long.md");
    expect(note.truncated).toBe(true);
    expect(note.text).toBe("é".repeat(1024 * 1024));
  });

  it.runIf(onWindows)("says another program is using a locked note", async () => {
    const root = await vaults.create({ "Garden.md": "Beans" });
    const release = await lockFileOnWindows(path.join(root, "Garden.md"));
    try {
      await expect(readObsidianNote(await open(root), "Garden.md")).rejects.toThrow(
        "“Garden.md” can't be opened right now. Another program may be using it. Try again in a moment.",
      );
    } finally {
      await release();
    }
  });
});

describe("a note the computer won't open", () => {
  it("is named by its place in the vault, never by the computer's own error", async () => {
    const root = await vaults.create({ "Garden.md": "Beans" });
    await linkFolder(path.join(root, "There"), path.join(root, "Here"));
    await linkFolder(path.join(root, "Here"), path.join(root, "There"));
    const vault = await open(root);
    const cannotOpen = "“Here/Plan.md” can't be opened. Check that GoatCitadel has permission to open it.";
    await expect(readObsidianNote(vault, "Here/Plan.md")).rejects.toThrow(cannotOpen);
    await expect(findObsidianNote(vault, "Here/Plan.md")).rejects.toThrow(cannotOpen);
    await expect(appendToObsidianNote(vault, "Here/Plan.md", "Peas")).rejects.toThrow(cannotOpen);
    // A listed folder that can't be opened gives no access to anything.
    await expect(readObsidianNote(await open(root, ["Here"]), "Garden.md")).rejects.toThrow(
      "“Garden.md” is outside the folders GoatCitadel may use in this vault.",
    );
  });
});

describe("finding a note by the name a person gave", () => {
  it("prefers the exact path, then the only note with that name, and asks when several match", async () => {
    const vault = await open(
      await vaults.create({
        "Garden.md": "root",
        "Work/Garden.md": "work",
        "Projects/Compost Heap.md": "heap",
        "Home/Diary.md": "",
        "Work/Diary.md": "",
        "Café/Crème.md": "",
      }),
    );
    await expect(findObsidianNote(vault, "Garden.md")).resolves.toEqual({ notePath: "Garden.md", exists: true });
    await expect(findObsidianNote(vault, "compost heap.md")).resolves.toEqual({
      notePath: "Projects/Compost Heap.md",
      exists: true,
    });
    await expect(findObsidianNote(vault, "creme.md")).resolves.toEqual({ notePath: "Café/Crème.md", exists: true });
    await expect(findObsidianNote(vault, "Diary.md")).rejects.toThrow(
      "This vault has 2 notes called “Diary”: “Home/Diary.md” and “Work/Diary.md”. Say which one you mean.",
    );
    await expect(findObsidianNote(vault, "Ideas/New.md")).resolves.toEqual({ notePath: "Ideas/New.md", exists: false });
  });

  it("takes a name in other accents for the note itself, not for a link, as macOS opens it", async () => {
    const root = await vaults.create({ "Caf\u00e9.md": "", "Projects/Caf\u00e9.md": "" });
    const vault = await open(root, ["Projects"]);
    // macOS opens a name in any case and accent form, and answers with the name that is on the disk.
    const realpath = vi.spyOn(fs, "realpath").mockResolvedValueOnce(path.join(root, "Caf\u00e9.md"));
    try {
      await expect(findObsidianNote(vault, "cafe\u0301.md")).resolves.toEqual({
        notePath: "Projects/Caf\u00e9.md",
        exists: true,
      });
      expect(realpath).toHaveBeenCalledWith(path.join(root, "cafe\u0301.md"));
    } finally {
      realpath.mockRestore();
    }
  });

  it("looks only in the folders it may use, and names them when the note isn't there", async () => {
    const root = await vaults.create({ "Projects/Garden.md": "Beans", "Journal/May.md": "", "Private/Diary.md": "" });
    const vault = await open(root, ["Projects", "Journal"]);
    await expect(findObsidianNote(vault, "garden.md")).resolves.toEqual({
      notePath: "Projects/Garden.md",
      exists: true,
    });
    for (const [asked, named] of [
      ["Diary.md", "Diary.md"],
      ["private/diary.md", "[Pp]rivate/[Dd]iary.md"],
      ["New.md", "New.md"],
    ]) {
      await expect(findObsidianNote(vault, asked!)).rejects.toThrow(
        new RegExp(
          `^“${named}” is outside the folders GoatCitadel may use in this vault. It may use “Projects” and “Journal”.$`,
          "u",
        ),
      );
    }
  });
});

describe("adding to a note", () => {
  const cases: Array<[name: string, before: string, after: string]> = [
    ["no line break at the end", "Beans", "Beans\n\nPeas\nCorn\n"],
    ["one line break at the end", "Beans\n", "Beans\n\nPeas\nCorn\n"],
    ["a blank line at the end", "Beans\n\n", "Beans\n\nPeas\nCorn\n"],
    ["a blank line with spaces at the end", "Beans\n  \n", "Beans\n  \nPeas\nCorn\n"],
    ["Windows line breaks", "Beans\r\nMaize\r\n", "Beans\r\nMaize\r\n\r\nPeas\r\nCorn\r\n"],
    ["Windows line breaks and none at the end", "Beans\r\nMaize", "Beans\r\nMaize\r\n\r\nPeas\r\nCorn\r\n"],
    ["a last line that holds only a tab", "Beans\n\n\t", "Beans\n\n\t\nPeas\nCorn\n"],
    ["nothing in it", "", "Peas\nCorn\n"],
    ["nothing but a tab", "\t", "\t\nPeas\nCorn\n"],
    ["only a byte order mark", "\uFEFF", "\uFEFFPeas\nCorn\n"],
  ];

  it.each(cases)("keeps the note as it is and leaves one blank line: %s", async (_name, before, after) => {
    const root = await vaults.create({ "Garden.md": before });
    const result = await appendToObsidianNote(await open(root), "Garden.md", "\n\nPeas\r\nCorn \n\n");
    expect(result).toEqual({ notePath: "Garden.md", created: false });
    await expect(readText(root, "Garden.md")).resolves.toBe(after);
  });

  it("finds the line breaks of a note whose last line is very long", async () => {
    const before = `Beans\r\n${"x".repeat(200_000)}`;
    const root = await vaults.create({ "Garden.md": before });
    await appendToObsidianNote(await open(root), "Garden.md", "Peas");
    await expect(readText(root, "Garden.md")).resolves.toBe(`${before}\r\n\r\nPeas\r\n`);
  });

  it("makes a new note, with its folders, without a blank line at the top", async () => {
    const root = await vaults.create({ "Garden.md": "" });
    const result = await appendToObsidianNote(await open(root), "Ideas/Next year/Peas 🫛.md", "Sow in March");
    expect(result).toEqual({ notePath: "Ideas/Next year/Peas 🫛.md", created: true });
    await expect(readText(root, "Ideas/Next year/Peas 🫛.md")).resolves.toBe("Sow in March\n");
  });

  it("keeps both texts when two writes arrive at once", async () => {
    const root = await vaults.create({ "Garden.md": "Beans" });
    const vault = await open(root);
    const lines = Array.from({ length: 20 }, (_, index) => `Row ${index}`);
    await Promise.all(lines.map((line) => appendToObsidianNote(vault, "Garden.md", line)));
    const text = await readText(root, "Garden.md");
    expect(text.split("\n\n").map((part) => part.trimEnd())).toEqual(["Beans", ...lines]);
    expect(text).not.toContain("\n\n\n");
  });

  it("makes nothing outside the vault, not even a folder", async () => {
    const outside = await vaults.create({ "Secret.md": "outside" });
    const root = await vaults.create({ "Projects/Garden.md": "Beans" });
    await linkFolder(outside, path.join(root, "Projects", "Outside"));
    const vault = await open(root);

    await expect(appendToObsidianNote(vault, "Projects/Outside/New/Note.md", "leak")).rejects.toThrow("behind a link");
    await expect(appendToObsidianNote(vault, "Projects/Outside/Secret.md", "leak")).rejects.toThrow("behind a link");
    expect(await fs.readdir(outside)).toEqual(["Secret.md"]);
    await expect(readText(outside, "Secret.md")).resolves.toBe("outside");
  });

  it("refuses a link whose target is gone instead of making the target", async () => {
    const outside = await vaults.create({ "Gone/Note.md": "" });
    const root = await vaults.create({ "Garden.md": "Beans" });
    await linkFolder(path.join(outside, "Gone"), path.join(root, "Linked"));
    await fs.rm(path.join(outside, "Gone"), { recursive: true });
    await expect(appendToObsidianNote(await open(root), "Linked/Note.md", "leak")).rejects.toThrow("behind a link");
    expect(await fs.readdir(outside)).toEqual([]);
  });

  it("only makes notes with names every computer accepts", async () => {
    const root = await vaults.create({ "Garden.md": "Beans" });
    const vault = await open(root);
    for (const name of ["What?.md", "a<b.md", "NUL.md", "Ideas./Peas.md", "Ideas /Peas.md"]) {
      await expect(appendToObsidianNote(vault, name, "text"), name).rejects.toThrow("can't be used as a name");
    }
    const tooLong = `Ideas/${"Peas ".repeat(60)}.md`;
    await expect(findObsidianNote(vault, tooLong)).rejects.toThrow("is too long a name for a note or folder.");
    await expect(appendToObsidianNote(vault, tooLong, "text")).rejects.toThrow("is too long a name");
    expect(await fs.readdir(root)).toEqual(["Garden.md"]);
  });

  it("takes away what it made when it is stopped before writing, unless it holds something by then", async () => {
    const root = await vaults.create({ "Ideas/Old.md": "Beans", "Ideas/Empty.md": "" });
    const vault = await open(root);
    const addAndStop = (note: string, meanwhile?: () => Promise<void>) =>
      appendToObsidianNote(vault, note, "Peas", {
        beforeWrite: async () => {
          await meanwhile?.();
          throw new Error("stopped");
        },
      });

    for (const note of ["Ideas/New/Deep/Peas.md", "Ideas/Peas.md", "Ideas/Old.md", "Ideas/Empty.md"]) {
      await expect(addAndStop(note), note).rejects.toThrow("stopped");
    }
    expect((await fs.readdir(path.join(root, "Ideas"))).sort()).toEqual(["Empty.md", "Old.md"]);
    await expect(readText(root, "Ideas/Old.md")).resolves.toBe("Beans");

    const typed = () => writeNotes(root, { "Ideas/New/Peas.md": "typed in Obsidian" });
    await expect(addAndStop("Ideas/New/Peas.md", typed)).rejects.toThrow("stopped");
    await expect(readText(root, "Ideas/New/Peas.md")).resolves.toBe("typed in Obsidian");
    const beside = () => writeNotes(root, { "Ideas/Next/Corn.md": "made in Obsidian" });
    await expect(addAndStop("Ideas/Next/Peas.md", beside)).rejects.toThrow("stopped");
    expect(await fs.readdir(path.join(root, "Ideas", "Next"))).toEqual(["Corn.md"]);
  });

  it.runIf(onWindows)("adds nothing to a locked note, and lets a later try add it", async () => {
    const root = await vaults.create({ "Garden.md": "Beans" });
    const vault = await open(root);
    const started: string[] = [];
    const add = () =>
      appendToObsidianNote(vault, "Garden.md", "Peas", { beforeWrite: () => void started.push("write") });
    const release = await lockFileOnWindows(path.join(root, "Garden.md"));
    try {
      await expect(add()).rejects.toThrow("“Garden.md” can't be opened right now.");
      expect(started).toEqual([]);
    } finally {
      await release();
    }
    await add();
    expect(started).toEqual(["write"]);
    await expect(readText(root, "Garden.md")).resolves.toBe("Beans\n\nPeas\n");
  });

  it("doesn't make a note anew that is gone by the time it is opened", async () => {
    const root = await vaults.create({ "Garden.md": "Beans" });
    const vault = await open(root);
    const openFile = fs.open;
    const opening = vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      await fs.unlink(path.join(root, "Garden.md"));
      return openFile(...args);
    });
    try {
      await expect(appendToObsidianNote(vault, "Garden.md", "Peas")).rejects.toThrow("There is no note “Garden.md”");
      await expect(listNotes(root)).resolves.toEqual([]);
    } finally {
      opening.mockRestore();
    }
  });

  it("refuses to add nothing", async () => {
    const root = await vaults.create({ "Garden.md": "Beans" });
    await expect(appendToObsidianNote(await open(root), "Garden.md", " \r\n ")).rejects.toThrow(
      "There is no text to add.",
    );
    await expect(readText(root, "Garden.md")).resolves.toBe("Beans");
  });
});
