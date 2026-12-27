import { describe, expect, it } from "vitest";
import type { ChatCompletionRequest } from "@goatcitadel/contracts";
import { preferredEffort, readPreferredEffort } from "./llm-preferred-effort.js";

const messages: ChatCompletionRequest["messages"] = [{ role: "user", content: "hello" }];

describe("an effort GoatCitadel only prefers", () => {
  it("is still there after internal copies of the request, and adds nothing to its JSON", () => {
    const request: ChatCompletionRequest = { messages, ...preferredEffort("low"), max_tokens: 350 };

    expect(readPreferredEffort({ ...Object.assign({}, request), temperature: 0.1 })).toBe("low");
    expect(JSON.stringify(request)).toBe(JSON.stringify({ messages, max_tokens: 350 }));
  });

  it("gives way to an effort the request names, Off included", () => {
    const request: ChatCompletionRequest = { messages, ...preferredEffort("low") };

    expect(readPreferredEffort({ ...request, reasoning: { effort: "high" } })).toBeUndefined();
    expect(readPreferredEffort({ ...request, reasoning: { effort: "none" } })).toBeUndefined();
    expect(readPreferredEffort({ messages })).toBeUndefined();
  });
});
