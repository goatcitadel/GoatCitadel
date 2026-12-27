import { describe, expect, it, vi } from "vitest";
import type { CapabilityScopeAssignment } from "@goatcitadel/contracts";
import {
  CapabilityScopeResolver,
  computeEffectiveSet,
  isCapabilityAllowed,
  reportCapabilityScopeFault,
} from "./capability-scope-resolver.js";

function row(
  scopeKind: "citadel" | "workspace",
  resourceType: "skill" | "integration" | "mcp_server",
  resourceRef: string,
  enabled: boolean,
): CapabilityScopeAssignment {
  return {
    assignmentId: `id-${scopeKind}-${resourceRef}`,
    scopeKind,
    scopeId: "x",
    resourceType,
    resourceRef,
    enabled,
    createdAt: "t",
    updatedAt: "t",
  };
}

const ALL = new Set(["a", "b", "c"]);

describe("computeEffectiveSet", () => {
  it("returns ALL when both scopes inherit (non-breaking default)", () => {
    expect(computeEffectiveSet(ALL, [], [])).toBe("ALL");
  });

  it("citadel allow-list narrows; workspace inherits citadel", () => {
    const result = computeEffectiveSet(ALL, [row("citadel", "skill", "a", true)], []);
    expect(result).not.toBe("ALL");
    expect([...(result as Set<string>)].sort()).toEqual(["a"]);
  });

  it("workspace narrows within citadel (intersection)", () => {
    const result = computeEffectiveSet(
      ALL,
      [row("citadel", "skill", "a", true), row("citadel", "skill", "b", true)],
      [row("workspace", "skill", "b", true), row("workspace", "skill", "c", true)],
    );
    // c is excluded: not in citadel-effective (D4)
    expect([...(result as Set<string>)].sort()).toEqual(["b"]);
  });

  it("curated-to-empty: rows exist but all disabled → empty set", () => {
    const result = computeEffectiveSet(ALL, [row("citadel", "skill", "a", false)], []);
    expect(result).not.toBe("ALL");
    expect([...(result as Set<string>)]).toEqual([]);
  });

  it("drops dangling refs not present in the live registry", () => {
    const result = computeEffectiveSet(ALL, [row("citadel", "skill", "gone", true)], []);
    expect([...(result as Set<string>)]).toEqual([]);
  });

  it("citadel inherits, workspace curates → workspace ∩ global", () => {
    const result = computeEffectiveSet(ALL, [], [row("workspace", "skill", "a", true)]);
    expect([...(result as Set<string>)].sort()).toEqual(["a"]);
  });
});

describe("isCapabilityAllowed", () => {
  it("allows everything when ALL", () => {
    expect(isCapabilityAllowed("ALL", "anything")).toBe(true);
  });
  it("checks membership otherwise", () => {
    expect(isCapabilityAllowed(new Set(["a"]), "a")).toBe(true);
    expect(isCapabilityAllowed(new Set(["a"]), "b")).toBe(false);
  });
});

describe("CapabilityScopeResolver", () => {
  function makeResolver(rows: CapabilityScopeAssignment[], opts: { disabled?: boolean } = {}) {
    return new CapabilityScopeResolver({
      listAssignmentsForScope: (kind, id) => rows.filter((r) => r.scopeKind === kind && r.scopeId === id),
      listAllSkillIds: () => ["a", "b", "c"],
      listAllIntegrationIds: () => ["i1", "i2"],
      listAllMcpServerIds: () => ["m1", "m2"],
      isDisabled: () => Boolean(opts.disabled),
    });
  }

  it("resolves ALL for every type when unconfigured", async () => {
    const r = await makeResolver([]).resolve("personal", "default");
    expect(r.skills).toBe("ALL");
    expect(r.integrations).toBe("ALL");
    expect(r.mcpServers).toBe("ALL");
  });

  it("scopes mcpServers by citadel grant", async () => {
    const rows: CapabilityScopeAssignment[] = [
      {
        assignmentId: "1",
        scopeKind: "citadel",
        scopeId: "personal",
        resourceType: "mcp_server",
        resourceRef: "m1",
        enabled: true,
        createdAt: "t",
        updatedAt: "t",
      },
    ];
    const r = await makeResolver(rows).resolve("personal", "default");
    expect(r.mcpServers).not.toBe("ALL");
    expect([...(r.mcpServers as Set<string>)]).toEqual(["m1"]);
    expect(r.skills).toBe("ALL"); // other types untouched
  });

  it("fail-open: returns ALL when the kill-switch disables scoping", async () => {
    const rows: CapabilityScopeAssignment[] = [
      {
        assignmentId: "1",
        scopeKind: "citadel",
        scopeId: "personal",
        resourceType: "mcp_server",
        resourceRef: "m1",
        enabled: true,
        createdAt: "t",
        updatedAt: "t",
      },
    ];
    const r = await makeResolver(rows, { disabled: true }).resolve("personal", "default");
    expect(r.mcpServers).toBe("ALL");
  });

  it("fail-closed: returns empty capability sets when a dependency throws", async () => {
    const resolver = new CapabilityScopeResolver({
      listAssignmentsForScope: () => {
        throw new Error("boom");
      },
      listAllSkillIds: () => [],
      listAllIntegrationIds: () => [],
      listAllMcpServerIds: () => [],
      isDisabled: () => false,
    });
    const r = await resolver.resolve("personal", "default");
    expect([...(r.skills as Set<string>)]).toEqual([]);
    expect([...(r.integrations as Set<string>)]).toEqual([]);
    expect([...(r.mcpServers as Set<string>)]).toEqual([]);
  });

  it("resolves integrations alone, whatever a read of skills or MCP servers does", async () => {
    const resolver = (choices: CapabilityScopeAssignment[]) =>
      new CapabilityScopeResolver({
        listAssignmentsForScope: (kind) => choices.filter((choice) => choice.scopeKind === kind),
        listAllSkillIds: () => {
          throw new Error("boom");
        },
        listAllIntegrationIds: () => ["i1", "i2"],
        listAllMcpServerIds: () => {
          throw new Error("boom");
        },
        isDisabled: () => false,
      });
    await expect(resolver([]).resolveIntegrations("personal", "default")).resolves.toBe("ALL");
    await expect(
      resolver([row("workspace", "integration", "i1", true)]).resolveIntegrations("personal", "default"),
    ).resolves.toEqual(new Set(["i1"]));
  });
});

describe("reportCapabilityScopeFault", () => {
  it("records only the error name, never its message", () => {
    const record = vi.fn();

    reportCapabilityScopeFault(record)(new TypeError("no such table at /private/path/goatcitadel.db"));
    reportCapabilityScopeFault(record)("not an error");

    expect(record.mock.calls.map(([input]) => input.context)).toEqual([
      { errorName: "TypeError" },
      { errorName: "string" },
    ]);
    expect(JSON.stringify(record.mock.calls)).not.toContain("private");
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warn", event: "capability_scope.read_failed" }),
    );
  });
});
