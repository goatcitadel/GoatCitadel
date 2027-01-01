import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SETTINGS_SEARCH_ENTRIES } from "../areas/settings/settings-search";
import { CHANNEL_SEARCH_CATALOG, ELSEWHERE_SEARCH_ENTRIES, STATIC_SEARCH_ENTRIES } from "./search-entries";

const source = (path: string) => readFileSync(resolve(process.cwd(), "../gateway/src/services", path), "utf8");

describe("search entries", () => {
  it("offers setup for every channel the picker offers, with the picker's own note", () => {
    const hints = source("channel-setup-definitions/picker-hints.ts")
      .split("export const CHANNEL_PICKER_HINTS")[1]!
      .split("\n});")[0]!;
    const offered = [...hints.matchAll(/^ {2}"?([a-z-]+)"?: \{ group: "[a-z_]+"(.*) \},$/gmu)].map(([, key, rest]) => ({
      key,
      note: /note: "([^"]+)"/u.exec(rest!)?.[1],
      minutes: Number(/minutes: (\d+)/u.exec(rest!)?.[1]) || undefined,
    }));
    expect(offered.length).toBeGreaterThan(10);
    expect(CHANNEL_SEARCH_CATALOG.map(({ key, note, minutes }) => ({ key, note, minutes }))).toEqual(offered);
    const names = new Map(
      [...source("integration-catalog.ts").matchAll(/"channel",\s*"([a-z-]+)",\s*"([^"]+)"/gu)].map(([, key, name]) => [
        key,
        name,
      ]),
    );
    for (const { key, label } of CHANNEL_SEARCH_CATALOG) expect(label, key).toBe(names.get(key));
  });
  it("opens a channel's own page where it has one, and Advanced channel setup for the rest", () => {
    const href = (label: string) => STATIC_SEARCH_ENTRIES.find((entry) => entry.label === label)?.href;
    expect(href("Add Telegram")).toBe("/chat/messaging/add/telegram");
    expect(href("Add Matrix")).toBe("/chat/messaging/advanced?channel=channel.matrix");
  });
  it("says that restoring a backup is an offline step", () => {
    expect(STATIC_SEARCH_ENTRIES.find((entry) => entry.label === "Restore a backup")).toMatchObject({
      href: "/system#ops-runtime-backups",
      note: expect.stringContaining("offline step you run yourself"),
    });
  });
  it("gives every result a place in the cockpit, and every id one place", () => {
    const places = new Map<string, string>();
    for (const entry of [...SETTINGS_SEARCH_ENTRIES, ...ELSEWHERE_SEARCH_ENTRIES]) {
      expect(entry.href, entry.label).toMatch(
        /^\/(chat|inbox|work|capabilities|agents|library|scripts|system|settings)\b/u,
      );
      expect(places.get(entry.id) ?? entry.href, entry.id).toBe(entry.href);
      places.set(entry.id, entry.href);
    }
  });
});
