import { describe, expect, it } from "vitest";
import { buildCodingCheckpoint } from "./chat-sustained-coding-state.js";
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
    for (const content of [
      "Summarize today's unread email",
      "Do I have any meetings today?",
      "What does today's note say?",
      "Add 'call Dana about the salary offer' to today's note",
      "Search my journal for headaches",
      "What is in the latest meeting notes?",
      "Show me the latest note",
      "Put this in today's diary",
    ]) {
      expect(resolveChatNormalizationProfile({ request: { content } }), content).toBe("live");
    }
    expect(resolveChatNormalizationProfile({ request: { content: "What's the weather in Denver today?" } })).toBe(
      "quick_web",
    );
  });

  it("keeps public questions about Obsidian, vaults and release notes on the quick_web path", () => {
    for (const content of [
      "Latest news from Obsidian Entertainment",
      "What are the latest changes in Obsidian?",
      "What is the latest version of Obsidian?",
      "Any news from Obsidian?",
      "What is the latest CVE in Vault?",
      "Search the web for how to store secrets in Vault",
      "How much gold is in the vault at Fort Knox today?",
      "Who broke into the vault in the latest Louvre news?",
      "What are the latest Node release notes?",
    ]) {
      expect(resolveChatNormalizationProfile({ request: { content } }), content).toBe("quick_web");
    }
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

  it("takes a repeated request that ends with Chat's Continue message as the same coding work", () => {
    const request = "Create Example.ps1, then run tests.ps1.";
    const followUp = `${request}\n\nContinue from where you stopped.`;
    const profile = (content: string) =>
      resolveSustainedLocalCodingProfile({ content, providerId: "llamacpp", durableEnabled: true });
    expect(profile("Continue from where you stopped.")).toBe("standard");
    expect(profile(followUp)).toBe("sustained_local_coding");
    const acceptance = (content: string) =>
      buildCodingCheckpoint({ turnId: "turn", userMessageId: "user", request: content, webOff: false }).acceptance;
    expect(acceptance(followUp)).toEqual(acceptance(request));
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

  it.each([
    ["Explain how to fix parser.ts", "standard"],
    ["Could you explain how to fix parser.ts?", "standard"],
    ["Review the repository for bugs that need a fix in parser.ts.", "standard"],
    ["Explain what changed in parser.ts. Then fix parser.ts and run the tests.", "sustained_local_coding"],
    ["Review the project.\n\nPlease run the tests in parser.ts.", "sustained_local_coding"],
  ])("routes %s as %s", (content, expected) => {
    expect(resolveSustainedLocalCodingProfile({ content, providerId: "ollama", durableEnabled: true })).toBe(expected);
  });
});
