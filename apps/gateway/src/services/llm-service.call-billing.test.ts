import { describe, expect, it } from "vitest";
import type { LlmConfigFile } from "@goatcitadel/contracts";
import { LlmService } from "./llm-service.js";

function describeBilling(providerId: string, baseUrl: string, model: string) {
  const config = {
    activeProviderId: providerId,
    providers: [{ providerId, label: providerId, baseUrl, apiStyle: "openai-chat-completions", defaultModel: model }],
  } as unknown as LlmConfigFile;
  return new LlmService(config, {}).describeCallBilling(providerId, model);
}

describe("how a call is billed", () => {
  it.each([
    ["a self-hosted server on this computer", "my-vllm", "http://127.0.0.1:8000/v1", "my-model", "local"],
    ["a server with no known price elsewhere", "my-vllm", "https://models.example.test/v1", "my-model", "standard"],
    ["a local proxy in front of a priced model", "openai", "http://localhost:4000/v1", "gpt-4.1-mini", "standard"],
    ["a local provider on another machine", "ollama", "https://ollama.example.test/v1", "llama3", "local"],
  ])("%s", (_name, providerId, baseUrl, model, usagePool) => {
    expect(describeBilling(providerId, baseUrl, model).credential.usagePool).toBe(usagePool);
  });
});
