import { expect, it } from "vitest";
import { rememberedGrantSubject, rememberedSubject } from "./remembered-subject";

it.each([
  ["memory.read", {}, "Memory reads"],
  ["docs.search", {}, "Document searches"],
  ["obsidian.search", {}, "Obsidian note searches"],
  ["obsidian.read", {}, "Obsidian note reads"],
  ["fs.read", {}, "File reads in trusted folders"],
  ["browser.navigate", { hosts: ["a.example"] }, "Opening pages on a.example"],
  ["browser.extract", { hosts: ["a.example"] }, "Reading pages on a.example"],
  ["browser.search", { hosts: ["a.example", "b.example"] }, "Web searches through a.example and b.example"],
  ["lint.run", { argsSha256: "a".repeat(64) }, "Lint runs with exactly the same settings"],
  ["build.run", { argsSha256: "a".repeat(64) }, "Builds with exactly the same settings"],
])("names what remembering %s covers, the same before and after", (kind, facts, subject) => {
  expect(rememberedSubject({ kind, preview: { rememberFacts: { floors: [], ...facts } } })).toBe(subject);
  const { hosts, argsSha256 } = facts as { hosts?: string[]; argsSha256?: string };
  expect(
    rememberedGrantSubject({ toolPattern: kind, argsSha256, constraints: hosts ? { allowedHosts: hosts } : undefined }),
  ).toBe(subject);
});

it("does not claim a limit that an older grant never recorded", () => {
  expect(rememberedGrantSubject({ toolPattern: "http.get" })).toBe("Fetching web addresses");
  expect(rememberedGrantSubject({ toolPattern: "tests.run" })).toBe("Test runs");
});

it("names the folder a write grant opened", () => {
  expect(rememberedGrantSubject({ toolPattern: "fs.write", constraints: { writeRoots: ["D:/reports"] } })).toBe(
    "fs.write in D:/reports",
  );
});
