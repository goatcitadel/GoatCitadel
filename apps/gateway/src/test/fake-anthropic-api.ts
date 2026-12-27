import type { LlmService } from "../services/llm-service.js";
import { startFakeOpenAiCompatibleServer } from "./fake-openai-server.js";
import { createOpenAiCompatibleLlmService } from "./llm-fixtures.js";

export const FAKE_ANTHROPIC_MODEL = "claude-sonnet-5-5";

export interface FakeAnthropicApi {
  /** The real LLM service, with this server as its Anthropic API provider. */
  llm: LlmService;
  /** What the server was asked, refused requests included. */
  readonly requests: Record<string, unknown>[];
  close(): Promise<void>;
}

/**
 * A Messages API that answers every request with the same text. It turns away the sampling values, JSON format,
 * metadata and thinking types that the newest Claude models refuse by Anthropic's documentation, and nothing else.
 */
export async function startFakeAnthropicApi(answer: string): Promise<FakeAnthropicApi> {
  const server = await startFakeOpenAiCompatibleServer(({ path, body }) => {
    const refusal = path === "/v1/messages" ? findRefusal(asRecord(body)) : `${path}: not found`;
    if (refusal) {
      return { status: 400, body: { type: "error", error: { type: "invalid_request_error", message: refusal } } };
    }
    return {
      body: {
        id: "msg_fake",
        type: "message",
        role: "assistant",
        model: FAKE_ANTHROPIC_MODEL,
        stop_reason: "end_turn",
        content: [
          { type: "thinking", thinking: "", signature: "fake-signature" },
          { type: "text", text: answer },
        ],
        usage: { input_tokens: 10, output_tokens: 10 },
      },
    };
  });
  return {
    llm: createOpenAiCompatibleLlmService(server.baseUrl, {
      providerId: "anthropic",
      label: "Anthropic",
      model: FAKE_ANTHROPIC_MODEL,
      env: { ANTHROPIC_API_KEY: "test-key" },
      apiKeyEnv: "ANTHROPIC_API_KEY",
      provider: { apiStyle: "anthropic-messages" },
    }),
    get requests() {
      return server.requests.map((request) => asRecord(request.body));
    },
    close: () => server.close(),
  };
}

function findRefusal(request: Record<string, unknown>): string | undefined {
  const sampling = ["temperature", "top_p", "top_k"].find((field) => field in request);
  if (sampling) return `${sampling}: not supported on this model`;
  const { format } = asRecord(request.output_config);
  if (format !== undefined && asRecord(format).type !== "json_schema")
    return "output_config.format: needs a json_schema";
  const label = Object.keys(asRecord(request.metadata)).find((field) => field !== "user_id");
  if (label) return `metadata.${label}: Extra inputs are not permitted`;
  const thinking = asRecord(request.thinking).type;
  if (thinking === "enabled" || thinking === "disabled")
    return `thinking.type.${thinking}: not supported on this model`;
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
