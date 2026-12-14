import { describe, expect, it } from "vitest";
import {
  resolveChatNormalizationProfile,
  resolveSustainedLocalCodingProfile,
  shouldUseQuickWebProfile,
} from "./chat-turn-execution-profile.js";

describe("chat turn execution profile", () => {
  it("classifies short simple lookup prompts as quick_web", () => {
    const request = { content: "please look up the best way to eat sushi" };

    expect(shouldUseQuickWebProfile({ request })).toBe(true);
    expect(resolveChatNormalizationProfile({ request })).toBe("quick_web");
  });

  it("keeps deep research, repo, URL, file, memory, and mutation prompts on the standard path", () => {
    const blockedPrompts = [
      "deep dive OpenClaw and Hermes Agent orchestration",
      "Use Browser Errands to look up the cheapest Cyberpunk TCG booster box",
      "look up openclaw/openclaw and review the repo",
      "look up https://example.com and summarize the whole page",
      "find the test file that mentions browser.search",
      "remember the best way to eat sushi",
      "look up the latest release and publish a post",
    ];

    for (const content of blockedPrompts) {
      expect(shouldUseQuickWebProfile({ request: { content } })).toBe(false);
      expect(resolveChatNormalizationProfile({ request: { content } })).toBe("live");
    }
  });

  it("keeps requests about the operator's own data off the search-only quick_web path", () => {
    for (const content of ["Summarize today's unread email", "Do I have any meetings today?"]) {
      expect(resolveChatNormalizationProfile({ request: { content } })).toBe("live");
    }
    expect(resolveChatNormalizationProfile({ request: { content: "What's the weather in Denver today?" } })).toBe(
      "quick_web",
    );
  });

  it("respects explicit heavier controls", () => {
    expect(shouldUseQuickWebProfile({ request: { content: "look up sushi etiquette", webMode: "deep" } })).toBe(false);
    expect(shouldUseQuickWebProfile({ request: { content: "look up sushi etiquette", mode: "cowork" } })).toBe(false);
    expect(shouldUseQuickWebProfile({ request: { content: "look up sushi etiquette", memoryMode: "on" } })).toBe(false);
    for (const thinkingLevel of ["extended", "deep", "max", "ultra"] as const) {
      const request = { content: "look up sushi etiquette", thinkingLevel };
      expect(resolveChatNormalizationProfile({ request })).toBe("live");
    }
  });

  it("never gives a Plan first turn the sustained coding profile", () => {
    const coding = {
      content: "Implement a sorting module in sorter.ts and run tests",
      providerId: "ollama",
      durableEnabled: true,
      normalizationProfile: "live" as const,
    };
    expect(resolveSustainedLocalCodingProfile(coding)).toBe("sustained_local_coding");
    expect(resolveSustainedLocalCodingProfile({ ...coding, advisoryPlanning: true })).toBe("standard");
  });
});
