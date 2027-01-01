import { describe, expect, it } from "vitest";
import { resolveCockpitCompatibility, resolveCockpitContinuation } from "./cockpit-compatibility";
import { parseCockpitLocation } from "./routes";

const context = {
  search:
    "?citadelId=c&workspaceId=old&runId=run%3Aone&sessionId=session%2Fone&approvalId=approval%3Aold&keep=yes&keep=two&shell=classic&shellScope=visit",
  hash: "#evidence",
  workspaceId: "workspace-a",
};
describe("internal native owner continuations", () => {
  it.each([
    ["/ops/runtime?shell=classic", "/system/runtime"],
    ["/ops/diagnostics?shell=classic", "/system/diagnostics"],
    ["/ops/boards?shell=classic", "/system/dashboards"],
    ["/ops/costs?shell=classic", "/system/spend/details"],
    ["/system/dashboards/board%2Fone?workspaceId=workspace-a", "/system/dashboards/board%2Fone"],
    ["/work/tasks/task%2Fone?workspaceId=workspace-a", "/work/tasks/task%2Fone"],
    ["/work/runs/run%2Fone?workspaceId=workspace-a", "/work/runs/run%2Fone"],
    ["/inbox/approvals/approval%2Fone?approvalId=approval%2Fone&workspaceId=workspace-a", "/inbox"],
    ["/inbox?item=change_plan%3Aplan-a&workspaceId=workspace-a", "/inbox"],
    [
      "/library/candidate_skill/candidate%3Areview?type=candidate_skill&workspaceId=workspace-a",
      "/library/candidate_skill/candidate%3Areview",
    ],
    [
      "/library/proposal/proposal%3Areview?type=proposal&workspaceId=workspace-a",
      "/library/proposal/proposal%3Areview",
    ],
    ["/settings/safety#approval-mode", "/settings/safety"],
    // The retired Settings › Connections opens its sections' new homes, with the scope and query carried.
    ["/settings/connections#mcp-servers", "/capabilities/connectors/advanced"],
    ["/settings/connections#web-search", "/capabilities/connectors/advanced"],
  ])("keeps canonical target and carried scope/query for %s", (input, pathname) => {
    const result = resolveCockpitContinuation(input, context);
    expect(result.kind).toBe("native");
    if (result.kind !== "native") throw new Error("Expected existing native owner");
    const url = new URL(result.href, "http://cockpit.invalid");
    expect(url.pathname).toBe(pathname);
    expect(url.searchParams.get("workspaceId")).toBe("workspace-a");
    expect(url.searchParams.get("citadelId")).toBe("c");
    expect(url.searchParams.get("runId")).toBe("run:one");
    expect(url.searchParams.get("sessionId")).toBe("session/one");
    expect(url.searchParams.getAll("keep")).toEqual(["yes", "two"]);
    expect(url.searchParams.get("shell")).toBe("cockpit");
    expect(url.searchParams.has("shellScope")).toBe(false);
    expect(url.hash).toBe(input.includes("#") ? new URL(input, "http://cockpit.invalid").hash : "#evidence");
  });
  it("sends a retired add-ons continuation to Plugins, keeping the carried scope and dropping its anchor", () => {
    for (const input of ["/settings/connections#addons", "/settings/advanced#addons", "/settings/addons"]) {
      const result = resolveCockpitContinuation(input, context);
      expect(result.kind, input).toBe("native");
      if (result.kind !== "native") throw new Error("Expected the Plugins tab");
      const url = new URL(result.href, "http://cockpit.invalid");
      expect(url.pathname, input).toBe("/capabilities/plugins");
      expect(url.searchParams.get("workspaceId"), input).toBe("workspace-a");
      expect(url.searchParams.get("citadelId"), input).toBe("c");
      expect(url.searchParams.getAll("keep"), input).toEqual(["yes", "two"]);
      expect(url.searchParams.get("shell"), input).toBe("cockpit");
      // Plugins has no add-ons section, so the old anchor (or the carried one) is replaced by none.
      expect(url.hash, input).toBe("");
    }
  });
  it("sends a Library skill or tool continuation to Capabilities, keeping the carried scope", () => {
    for (const [input, pathname, item] of [
      ["/library/skill/skill%3Areview?type=skill&workspaceId=workspace-a", "/capabilities/skills", "skill:review"],
      ["/library/tool/tool%3Afs.read?type=tool&workspaceId=workspace-a", "/capabilities/tools", "tool:fs.read"],
    ] as const) {
      const result = resolveCockpitContinuation(input, context);
      expect(result.kind).toBe("native");
      if (result.kind !== "native") throw new Error("Expected a Capabilities destination");
      const url = new URL(result.href, "http://cockpit.invalid");
      expect(url.pathname).toBe(pathname);
      expect(url.searchParams.get("item")).toBe(item);
      expect(url.searchParams.has("type")).toBe(false);
      expect(url.searchParams.get("workspaceId")).toBe("workspace-a");
      expect(url.searchParams.get("citadelId")).toBe("c");
      expect(url.searchParams.getAll("keep")).toEqual(["yes", "two"]);
      expect(url.searchParams.get("shell")).toBe("cockpit");
      expect(url.searchParams.has("shellScope")).toBe(false);
    }
  });
  it("lands generic task inspection on WorkBoard despite retained run context", () => {
    const result = resolveCockpitContinuation("/work", context);
    expect(result.kind).toBe("native");
    if (result.kind !== "native") throw new Error("Work owner unavailable");
    expect(parseCockpitLocation(new URL(result.href, "http://cockpit.invalid").pathname)).toEqual({
      area: "work",
      rest: [],
    });
    expect(new URL(result.href, "http://cockpit.invalid").searchParams.get("runId")).toBe("run:one");
  });
  it.each([
    "//foreign.invalid/ops/runtime",
    "https://foreign.invalid/ops/runtime",
    "/inbox/approvals/%2e%2e?shell=classic",
    "/unknown",
    "/inbox/approvals/a?approvalId=b",
    "/work/tasks/a/extra",
  ])("makes malformed/unported destinations explicit: %s", (input) => {
    expect(resolveCockpitContinuation(input, context)).toEqual({ kind: "missing" });
  });
  it("does not substitute another record for an unknown selected approval", () => {
    const result = resolveCockpitContinuation("/inbox/approvals/unknown?approvalId=unknown", context);
    expect(result.kind).toBe("native");
    if (result.kind !== "native") throw new Error("Approval inspection owner unavailable");
    expect(new URL(result.href, "http://cockpit.invalid").pathname).toBe("/inbox");
    expect(new URL(result.href, "http://cockpit.invalid").searchParams.get("approvalId")).toBe("unknown");
    // Data/404/auth outcomes still belong to the existing canonical approval owner.
  });
  it("preserves explicit operator Classic rollback at the original boundary", () => {
    expect(resolveCockpitCompatibility("/ops/runtime?shell=classic#backups")).toMatchObject({ kind: "classic" });
    expect(resolveCockpitContinuation("/ops/runtime?shell=classic#backups")).toMatchObject({ kind: "native" });
  });
  it.each(["w/one space", "workspace:one", " workspace "])(
    "retains the Gateway nonempty workspace contract exactly: %s",
    (workspaceId) => {
      const result = resolveCockpitContinuation("/work", { ...context, workspaceId });
      expect(result.kind).toBe("native");
      if (result.kind !== "native") throw new Error("Existing Work owner unavailable");
      const url = new URL(result.href, "http://cockpit.invalid");
      expect(url.pathname).toBe("/work");
      expect(url.searchParams.get("workspaceId")).toBe(workspaceId);
      expect(url.searchParams.get("sessionId")).toBe("session/one");
      expect(url.hash).toBe("#evidence");
    },
  );
  it("rejects an empty expected workspace without inventing a target scope", () => {
    expect(resolveCockpitContinuation("/work", { workspaceId: "" })).toEqual({ kind: "missing" });
  });
});
