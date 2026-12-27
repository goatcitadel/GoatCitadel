import { describe, expect, it } from "vitest";
import type { ChatCompletionRequest } from "@goatcitadel/contracts";
import { preferredTemperature, withoutPreferredTemperature } from "./llm-preferred-temperature.js";

const messages: ChatCompletionRequest["messages"] = [{ role: "user", content: "hello" }];

describe("a temperature GoatCitadel only prefers", () => {
  it("can be left out after internal copies of the request, and adds nothing to its JSON", () => {
    const request: ChatCompletionRequest = { messages, ...preferredTemperature(0.1) };
    const copied = { ...Object.assign({}, request), max_tokens: 350 };

    expect(withoutPreferredTemperature(copied).temperature).toBeUndefined();
    expect(copied.temperature).toBe(0.1);
    expect(JSON.stringify(request)).toBe(JSON.stringify({ messages, temperature: 0.1 }));
  });

  it("leaves a temperature someone set, alone or over a preferred one", () => {
    const explicit: ChatCompletionRequest = { messages, temperature: 0.1 };
    expect(withoutPreferredTemperature(explicit)).toBe(explicit);
    expect(withoutPreferredTemperature({ messages, ...preferredTemperature(0.1), temperature: 0.7 }).temperature).toBe(
      0.7,
    );
  });

  it("adds no temperature when there is none to prefer", () => {
    expect(preferredTemperature(undefined)).toEqual({});
  });
});
