import type { ChatToolRunRecord } from "@goatcitadel/contracts";
import { describe, expect, it } from "vitest";
import { chatToolDisplayName } from "./chat-tool-display-name";

const run = (toolName: unknown) => ({ toolName }) as unknown as ChatToolRunRecord;

describe("chatToolDisplayName", () => {
  it("uses the tool's own name where it has one", () => {
    expect(chatToolDisplayName(run("fs.patch"))).toBe("Edit file");
    expect(chatToolDisplayName(run("code.search_files"))).toBe("Search code files");
    expect(chatToolDisplayName(run("obsidian.search"))).toBe("Search notes");
    expect(chatToolDisplayName(run("obsidian.read"))).toBe("Read note");
    expect(chatToolDisplayName(run("obsidian.append"))).toBe("Add to note");
  });

  it("reads any other tool as words, never as a raw registry id", () => {
    expect(chatToolDisplayName(run("calendar.create_event"))).toBe("Calendar create event");
    expect(chatToolDisplayName(run("mcp.invoke"))).toBe("MCP invoke");
  });

  it("names a malformed record without breaking", () => {
    expect(chatToolDisplayName(run(undefined))).toBe("Tool");
  });
});
