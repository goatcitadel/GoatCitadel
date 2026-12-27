import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openObsidianVault } from "./obsidian-vault-files.js";
import { searchObsidianNotes } from "./obsidian-vault-search.js";
import { linkFolder, lockFileOnWindows, TempVaults, writeNotes } from "./obsidian-vault-test-fixtures.js";

const vaults = new TempVaults();

afterEach(() => vaults.removeAll());

async function search(
  vaultPath: string,
  query: string,
  options: { limit?: number; signal?: AbortSignal; folders?: string[] } = {},
) {
  const vault = await openObsidianVault({ vaultPath, folders: options.folders ?? [] });
  return searchObsidianNotes(vault, query, { limit: options.limit ?? 20, signal: options.signal });
}

describe("searching notes", () => {
  it("finds notes that have every word, in any order and case, across name, folder and text", async () => {
    const vault = await vaults.create({
      "Projects/Garden plan.md": "Beds and paths.\n\nDrip IRRIGATION for the beans.",
      "Projects/Beans.md": "Only beans here.",
      "Garden/Pond.md": "The pump also does the irrigation.",
      "Work/Release.md": "Irrigation is not mentioned with plants.",
    });
    const found = await search(vault, "irrigation, garden?");
    expect(found.matches.map((match) => match.notePath).sort()).toEqual(["Garden/Pond.md", "Projects/Garden plan.md"]);
    expect(found).toMatchObject({ totalMatches: 2, notesSearched: 4, missed: [] });
    expect((await search(vault, "garden irrigation dragons")).matches).toEqual([]);
  });

  it("puts names before headings before text, then the newest first", async () => {
    const vault = await vaults.create({
      "Body old.md": "All about compost.",
      "Body new.md": "More about compost.",
      "Heading.md": "# Notes\n\n## Compost bins\n\nWood.",
      "Compost.md": "Worms.",
    });
    await fs.utimes(path.join(vault, "Body old.md"), new Date("2024-01-02"), new Date("2024-01-02"));
    await fs.utimes(path.join(vault, "Body new.md"), new Date("2025-03-04"), new Date("2025-03-04"));
    const { matches } = await search(vault, "compost");
    expect(matches.map((match) => match.title)).toEqual(["Compost", "Heading", "Body new", "Body old"]);
    expect(matches[2]).toMatchObject({ folder: "", modifiedAt: "2025-03-04T00:00:00.000Z" });
    const scores = matches.map((match) => match.score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    expect(scores[0]).toBeGreaterThan(scores[1]!);
    expect(scores[1]).toBeGreaterThan(scores[2]!);
  });

  it("puts a note named after the whole question before one that only shares its words", async () => {
    const vault = await vaults.create({
      "2026-12-25.md": "Snow.",
      "12 plans for 25 days in 2026.md": "",
      "Release plan.md": "",
      "Plan of the release party.md": "",
    });
    expect((await search(vault, "2026-12-25")).matches.map((match) => match.title)).toEqual(["2026-12-25"]);
    expect((await search(vault, "release-plan")).matches[0]?.title).toBe("Release plan");
  });

  it("ignores accents, and finds names written the way macOS stores them, and emoji", async () => {
    const vault = await vaults.create({
      ["Cafe\u0301 ☕/Cre\u0300me bru\u0302le\u0301e 🍮.md"]: "Zucker und Süße",
      "Öl.md": "Olivenöl",
    });
    for (const query of ["creme brulee", "CRÈME brûlée", "🍮", "cafe susse", "süße"]) {
      const { matches } = await search(vault, query);
      expect(
        matches.map((match) => match.title.normalize("NFC")),
        query,
      ).toEqual(query === "cafe susse" ? [] : ["Crème brûlée 🍮"]);
    }
    expect((await search(vault, "ol")).matches[0]?.title).toBe("Öl");
  });

  it("shows a short excerpt around the match, in the note's own spelling", async () => {
    const before = "Filler words. ".repeat(40);
    const vault = await vaults.create({
      "Diary.md": `---\ntags: [home]\n---\n${before}Today the İstanbul café had\nno Crème left. ${before}`,
      "Garden.md": "---\ntags: [plants]\n---\n\n# Beds\n\nBeans by the wall.",
      "Empty.md": "",
    });
    const excerpt = async (query: string) => (await search(vault, query)).matches[0]?.excerpt;

    const middle = await excerpt("cafe creme");
    expect(middle).toMatch(/^….*İstanbul café had no Crème left\..*…$/u);
    expect(middle!.length).toBeLessThanOrEqual(262);
    // Only the name matched, so the note's first words show instead of its settings block.
    await expect(excerpt("garden")).resolves.toBe("# Beds Beans by the wall.");
    await expect(excerpt("empty")).resolves.toBe("");
  });

  it("shows the word it found in text that is written without spaces", async () => {
    const vault = await vaults.create({ "会议.md": `# 会议记录\n\n${"天".repeat(60)}预算${"地".repeat(240)}` });
    expect((await search(vault, "预算")).matches[0]?.excerpt).toContain("预算");
  });

  it("keeps the excerpt in place after letters that grow in lower case", async () => {
    const vault = await vaults.create({ "Trip.md": `${"İ".repeat(300)} the harbour at dawn` });
    expect((await search(vault, "harbour")).matches[0]?.excerpt).toContain("the harbour at dawn");
  });

  it("returns the best matches and says how many there were", async () => {
    const vault = await vaults.create(
      Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`Note ${index}.md`, "beans"])),
    );
    const found = await search(vault, "beans", { limit: 5 });
    expect(found.matches).toHaveLength(5);
    expect(found.totalMatches).toBe(12);
  });

  it("stays inside the allowed folders and out of links and hidden folders", async () => {
    const outside = await vaults.create({ "Secret.md": "beans" });
    const vault = await vaults.create({
      "Projects/Garden.md": "beans",
      "Private/Diary.md": "beans",
      ".trash/Old.md": "beans",
    });
    await linkFolder(outside, path.join(vault, "Projects", "Outside"));
    const paths = async (folders?: string[]) =>
      (await search(vault, "beans", { folders })).matches.map((match) => match.notePath).sort();
    await expect(paths()).resolves.toEqual(["Private/Diary.md", "Projects/Garden.md"]);
    await expect(paths(["Projects"])).resolves.toEqual(["Projects/Garden.md"]);
  });

  it("says which part of the vault it could not look at", async () => {
    const vault = await vaults.create({
      "Garden.md": "beans",
      "Long.md": `${"x".repeat(2 * 1024 * 1024)} beans`,
    });
    const found = await search(vault, "beans");
    expect(found.matches.map((match) => match.title)).toEqual(["Garden"]);
    expect(found.missed).toEqual(["Only the first 2 MB of 1 very long note was searched."]);
  });

  it.runIf(process.platform === "win32")("counts a locked note instead of failing or hiding it", async () => {
    const vault = await vaults.create({ "Garden.md": "beans", "Locked beans.md": "more" });
    const release = await lockFileOnWindows(path.join(vault, "Locked beans.md"));
    try {
      const found = await search(vault, "beans");
      expect(found.matches.map((match) => match.title)).toEqual(["Garden"]);
      expect(found.notesSearched).toBe(1);
      expect(found.missed).toEqual(["1 note couldn't be opened. Another program may be using it."]);
    } finally {
      await release();
    }
  });

  it("asks for words when there are none", async () => {
    const vault = await vaults.create({ "Garden.md": "beans" });
    for (const query of ["", "  ", " ?! "]) {
      await expect(search(vault, query), query).rejects.toThrow("Say which words to look for.");
    }
  });
});

describe("searching a large vault", () => {
  async function largeVault(notes: number): Promise<string> {
    const vault = await vaults.create();
    for (let start = 0; start < notes; start += 100) {
      const group = Array.from({ length: 100 }, (_, index) => start + index);
      await Promise.all(
        group.map((index) =>
          writeNotes(vault, {
            [`Folder ${index % 40}/Note ${index}.md`]:
              index === notes - 1 ? "The needle is here." : `Line ${index} `.repeat(200),
          }),
        ),
      );
    }
    return vault;
  }

  it("looks at every note while other work goes on, and stops when it is cancelled", async () => {
    const vault = await largeVault(3_000);
    let turns = 0;
    let searching = true;
    const otherWork = (async () => {
      while (searching) {
        await new Promise((resolve) => setImmediate(resolve));
        turns += 1;
      }
    })();
    const found = await search(vault, "needle");
    searching = false;
    await otherWork;
    expect(found).toMatchObject({ totalMatches: 1, notesSearched: 3_000, missed: [] });
    expect(found.matches[0]?.notePath).toBe("Folder 39/Note 2999.md");
    expect(turns).toBeGreaterThan(100);

    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("The turn was stopped.")), 5);
    await expect(search(vault, "needle", { signal: controller.signal })).rejects.toThrow("The turn was stopped.");
  }, 60_000);

  it("lets other work go on between very long notes", async () => {
    const long = "Grüße aus dem Garten, déjà vu.\n".repeat(55_000);
    const vault = await vaults.create(
      Object.fromEntries(Array.from({ length: 16 }, (_, index) => [`Long ${index}.md`, long])),
    );
    // Processor time, so that a busy computer doesn't look like a search that holds everything up.
    const spent = () => process.cpuUsage().user + process.cpuUsage().system;
    let longestPause = 0;
    let searching = true;
    const otherWork = (async () => {
      for (let last = spent(); searching; last = spent()) {
        await new Promise((resolve) => setImmediate(resolve));
        longestPause = Math.max(longestPause, spent() - last);
      }
    })();
    const before = spent();
    await search(vault, "needle");
    const whole = spent() - before;
    searching = false;
    await otherWork;
    expect(longestPause).toBeLessThan(whole / 2);
  });
});
