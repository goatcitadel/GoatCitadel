import { describe, expect, it } from "vitest";
import { getImageProviderDescriptor } from "./image-providers.js";

describe("image provider capabilities", () => {
  it.each([
    ["openai", "gpt-image-2"],
    ["openai-codex", "gpt-image-2"],
    ["google", "gemini-3.1-flash-image-preview"],
  ])("retains the default model and operations for %s", (id, defaultModel) => {
    expect(getImageProviderDescriptor(id)).toEqual({
      id,
      defaultModel,
      operations: ["generate", "edit"],
      requiresExplicitSelection: false,
    });
  });

  it.each([
    ["fal", "fal-ai/flux/dev"],
    ["openrouter", "google/gemini-3.1-flash-image-preview"],
  ])("requires explicit selection and exposes generation only for %s", (id, defaultModel) => {
    expect(getImageProviderDescriptor(id)).toEqual({
      id,
      defaultModel,
      operations: ["generate"],
      requiresExplicitSelection: true,
    });
  });

  it.each(["xai", "x-ai", " Grok ", "Vydra-Grok", "x.ai"])("excludes %s from the registry", (id) => {
    expect(getImageProviderDescriptor(id)).toBeUndefined();
  });
});
