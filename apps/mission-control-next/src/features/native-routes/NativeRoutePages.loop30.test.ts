import { describe, expect, it } from "vitest";
import {
  dedupeAgentProfiles,
  deriveCapabilityStatus,
  formatBytes,
  formatDateTime,
  formatTaskStatus,
  getErrorMessage,
  mergeCapabilities,
  nativeLoad,
  nativeLoadIssues,
  readPayloadPath,
  readPayloadString,
  routeSectionWithDefault,
  splitCommaList,
  summarizeCapabilityCounts,
  truncateText,
} from "./NativeRoutePages";

const capability = (overrides: Record<string, unknown>) =>
  ({
    capabilityId: "cap",
    title: "Capability",
    kind: "tool",
    lifecycleState: "active",
    callable: false,
    ...overrides,
  }) as any;

describe("NativeRoutePages loop 30 helper matrix", () => {
  it("loads native data, dedupes agents, and preserves route defaults", async () => {
    await expect(nativeLoad("ok", Promise.resolve({ ok: true }), { ok: false })).resolves.toEqual({
      data: { ok: true },
      issue: null,
    });
    const failed = await nativeLoad("bad", Promise.reject(new Error("offline")), { ok: false });
    expect(failed.issue).toEqual({ label: "bad", message: "offline" });
    expect(nativeLoadIssues([{ data: {}, issue: null }, failed])).toEqual([failed.issue]);

    expect(
      dedupeAgentProfiles([
        { agentId: "", roleId: "qa", name: "QA", mark: 1 },
        { agentId: "", roleId: "qa", name: "QA", mark: 2 },
        { agentId: "agent-1", roleId: "coder", name: "Coder", mark: 3 },
      ]),
    ).toEqual([
      { agentId: "", roleId: "qa", name: "QA", mark: 1 },
      { agentId: "agent-1", roleId: "coder", name: "Coder", mark: 3 },
    ]);
    expect(routeSectionWithDefault({ area: "library" } as any, "skills")).toBe("skills");
    expect(routeSectionWithDefault({ area: "library", section: "memory" } as any, "skills")).toBe("memory");
  });

  it("classifies capability truth states and summarizes every filter bucket", () => {
    const merged = mergeCapabilities(
      [capability({ capabilityId: "b", title: "B" }), capability({ capabilityId: "a", title: "A" })],
      [capability({ capabilityId: "b", callable: true, sourceProvider: "mcp" })],
    );
    expect(merged.map((item) => item.capabilityId)).toEqual(["a", "b"]);
    expect(merged.find((item) => item.capabilityId === "b")?.callable).toBe(true);

    const items = [
      capability({ lifecycleState: "revoked" }),
      capability({ reviewWarning: "Stale" }),
      capability({ callable: true }),
      capability({ kind: "proposal" }),
      capability({ sourceProvider: "mcp" }),
      capability({ toolName: "browser.search" }),
      capability({ skillId: "skill-1" }),
      capability({ capabilityId: "empty" }),
    ];
    expect(items.map((item) => deriveCapabilityStatus(item).status)).toEqual([
      "unavailable",
      "degraded",
      "available",
      "inspect-only",
      "configured",
      "configured",
      "configured",
      "unavailable",
    ]);
    expect(summarizeCapabilityCounts(items)).toMatchObject({
      all: 8,
      available: 1,
      configured: 3,
      degraded: 1,
      "inspect-only": 1,
      unavailable: 2,
    });
  });

  it("splits lists and reads payloads defensively", () => {
    expect(splitCommaList(" a, ,b ")).toEqual(["a", "b"]);

    const payload = {
      output: { title: "  Packet  ", score: 42, empty: "" },
    };
    expect(readPayloadPath(payload, "output.title")).toBe("  Packet  ");
    expect(readPayloadPath(payload, "output.missing.value")).toBeUndefined();
    expect(readPayloadString(payload, ["output.empty", "output.score"])).toBe("42");
  });

  it("formats operator metadata without inventing missing data", () => {
    expect(truncateText("short", 20)).toBe("short");
    expect(truncateText("alpha beta gamma", 10)).toBe("alpha beta\n\n…");
    expect(formatDateTime(null)).toBe("Unknown");
    expect(formatDateTime("bad-date")).toBe("bad-date");
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1024 * 1024)).toBe("1.0 MB");
    expect(formatTaskStatus("waiting_for_human")).toBe("Waiting For Human");
  });

  it("covers native helper fallback branches for malformed payloads", () => {
    expect(readPayloadPath(null, "output.title")).toBeUndefined();
    expect(readPayloadPath([], "output.title")).toBeUndefined();
    expect(readPayloadPath({ output: [] }, "output.title")).toBeUndefined();
    expect(readPayloadString({ output: { empty: "   ", bad: false } }, ["output.empty", "output.bad"])).toBeUndefined();
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe("0 B");
    expect(formatBytes(1024)).toBe("1.0 KB");
    expect(formatBytes(1024 * 1024 * 1024 * 15)).toBe("15 GB");
    expect(formatTaskStatus("__")).toBe("");
    expect(getErrorMessage(new Error("native down"))).toBe("native down");
    expect(getErrorMessage("bad")).toBe("bad");
  });
});
