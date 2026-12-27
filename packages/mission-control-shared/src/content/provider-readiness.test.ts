import { describe, expect, it } from "vitest";
import { presentProviderReadiness, signInProblemLabel } from "./provider-readiness";

describe("presentProviderReadiness", () => {
  it("distinguishes a live model probe from an unchecked endpoint", () => {
    expect(presentProviderReadiness({ modelProbeState: "ready" })).toEqual({ label: "Connected", tone: "done" });
    expect(presentProviderReadiness({})).toEqual({ label: "Not checked", tone: "neutral" });
  });

  it("prioritizes credential problems over a probe", () => {
    expect(
      presentProviderReadiness({ authReadiness: { status: "missing" } as never, modelProbeState: "ready" }),
    ).toEqual({ label: "Needs setup", tone: "waiting" });
    expect(presentProviderReadiness({ authReadiness: { status: "invalid" } as never })).toEqual({
      label: "Key rejected",
      tone: "failed",
    });
    expect(presentProviderReadiness({ authReadiness: { status: "unavailable" } as never })).toEqual({
      label: "Unavailable",
      tone: "failed",
    });
    expect(presentProviderReadiness({ authReadiness: { status: "configured" } as never })).toEqual({
      label: "Key saved",
      tone: "neutral",
    });
  });

  it("names the problem of a stored sign-in, and none when there is no problem", () => {
    const label = (kind: "no_keychain" | "unreadable" | "unusable") => signInProblemLabel({ kind, message: "" });
    expect(label("no_keychain")).toBe("No keychain on this computer");
    expect(label("unreadable")).toBe("Sign-in could not be read");
    expect(label("unusable")).toBe("Sign-in can no longer be used");
    expect(signInProblemLabel(undefined)).toBeUndefined();
  });

  it("reports local endpoint failures without implying account verification", () => {
    expect(presentProviderReadiness({ modelProbeState: "error" })).toEqual({ label: "Not answering", tone: "failed" });
    expect(presentProviderReadiness({ modelProbeState: "empty" })).toEqual({
      label: "No models loaded",
      tone: "waiting",
    });
  });
});
