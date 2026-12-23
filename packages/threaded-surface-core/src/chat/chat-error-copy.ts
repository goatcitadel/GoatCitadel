import { CHAT_MCP_ACCESS_MESSAGES, type ChatMcpAccessBlocker } from "@goatcitadel/contracts";

export interface ChatUiErrorDescriptor {
  summary: string;
  raw?: string;
  mcpAccessBlocker?: ChatMcpAccessBlocker;
}

export type ChatErrorSource =
  | "send"
  | "edit"
  | "image_generate"
  | "image_edit"
  | "approval"
  | "user_input"
  | "branch_select"
  | "refresh"
  /** Hands-free Talk. Its errors are already written for the operator, except a failed request's. */
  | "talk"
  | "other";

const RETRY_NOTE = " Your prompt was kept in the composer so you can edit and resend it.";

function cleanProviderMessage(value: string): string {
  return value
    .replace(/\\\\n/g, " ")
    .replace(/\\n/g, " ")
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function extractProviderMessage(value: string): string | null {
  const patterns = [/\\"message\\"\s*:\s*\\"([^"]+)\\"/i, /"message"\s*:\s*"([^"]+)"/i, /'message'\s*:\s*'([^']+)'/i];
  for (const pattern of patterns) {
    const match = value.match(pattern);
    if (match?.[1]) {
      return cleanProviderMessage(match[1]);
    }
  }
  return null;
}

function extractTypedExternalServiceError(value: string): { message: string; reason?: string } | null {
  const jsonStart = value.indexOf("{");
  if (jsonStart < 0) {
    return null;
  }
  try {
    const payload = JSON.parse(value.slice(jsonStart)) as {
      code?: unknown;
      error?: unknown;
      details?: { reason?: unknown };
    };
    if (payload.code !== "EXTERNAL_SERVICE_FAILED" || typeof payload.error !== "string") {
      return null;
    }
    return {
      message: cleanProviderMessage(payload.error),
      ...(typeof payload.details?.reason === "string" ? { reason: payload.details.reason } : {}),
    };
  } catch {
    return null;
  }
}

function looksLikePolicyRejection(value: string): boolean {
  const normalized = value.toLowerCase();
  return (
    normalized.includes("policy") ||
    normalized.includes("safety") ||
    normalized.includes("copyright") ||
    normalized.includes("copyrighted") ||
    normalized.includes("disallowed") ||
    normalized.includes("not allowed") ||
    normalized.includes("violat") ||
    normalized.includes("moderation") ||
    normalized.includes("refused")
  );
}

function shouldIncludeRetryNote(source: ChatErrorSource | null | undefined): boolean {
  return source === "send" || source === "edit" || source === "image_generate" || source === "image_edit";
}

/**
 * The Gateway holds one write lease per conversation and names the holder ("...wait for the current agent-send to
 * finish..."). It cannot tell this window from another, so a send blocked by another send says only that another
 * message is still being sent; any other holder or source gets the neutral sentence.
 */
function describeWriteConflict(value: string, source: ChatErrorSource | null | undefined): string {
  const holder = /wait for the current (\S+) to finish/i.exec(value)?.[1] ?? "";
  if (source === "send" && holder.toLowerCase().startsWith("agent-send")) {
    return "Another message is still being sent in this conversation. Your message is still in the box; send it again when that one finishes.";
  }
  return "Another change to this conversation is still finishing. Try again in a moment.";
}

function extractMcpAccessBlocker(value: string): ChatMcpAccessBlocker | undefined {
  // An SSE failure carries the public message. Before the stream starts, the same
  // failure arrives as a typed HTTP conflict with the safe reason in its details.
  const message = value.trim();
  const match = Object.entries(CHAT_MCP_ACCESS_MESSAGES).find(([, text]) => text === message);
  if (match) return match[0] as ChatMcpAccessBlocker;
  if (!message.startsWith("API error 409: ")) return undefined;
  try {
    const body = JSON.parse(message.slice("API error 409: ".length)) as {
      code?: string;
      error?: string;
      details?: { mcpAccessBlocker?: string };
    };
    const reason = body.details?.mcpAccessBlocker;
    if (
      body.code === "STATE_CONFLICT" &&
      reason &&
      Object.hasOwn(CHAT_MCP_ACCESS_MESSAGES, reason) &&
      CHAT_MCP_ACCESS_MESSAGES[reason as ChatMcpAccessBlocker] === body.error
    ) {
      return reason as ChatMcpAccessBlocker;
    }
  } catch {
    // Keep unrelated or malformed API errors on the existing path.
  }
}

export function describeChatUiError(
  value?: string | null,
  source: ChatErrorSource | null = "other",
): ChatUiErrorDescriptor | null {
  if (!value) {
    return null;
  }
  const mcpAccessBlocker = extractMcpAccessBlocker(value);
  if (mcpAccessBlocker) return { summary: CHAT_MCP_ACCESS_MESSAGES[mcpAccessBlocker], mcpAccessBlocker };
  const normalized = value.toLowerCase();
  const retryNote = shouldIncludeRetryNote(source) ? RETRY_NOTE : "";
  const externalServiceError = extractTypedExternalServiceError(value);
  let summary = value;
  if (
    normalized.includes("organization must be verified") ||
    (normalized.includes("verify organization") && normalized.includes("gpt-image-2"))
  ) {
    summary =
      "OpenAI blocked image generation because this API organization is not verified for gpt-image-2. Verify the organization in OpenAI Platform Settings > Organization > General, then wait a bit and retry.";
  } else if (externalServiceError?.reason === "response_body_timeout" && source === "image_generate") {
    summary = `Image generation timed out before the provider finished sending the response.${retryNote}`;
  } else if (externalServiceError) {
    summary = `${externalServiceError.message}${retryNote}`;
  } else if (normalized.startsWith("api error")) {
    const providerMessage = extractProviderMessage(value);
    if (providerMessage && looksLikePolicyRejection(providerMessage)) {
      summary =
        "The image prompt was rejected by the provider's policy checks. Try a more original description instead of naming a copyrighted character or exact likeness." +
        retryNote;
    } else if (providerMessage) {
      summary = `${providerMessage}${retryNote}`;
    } else {
      summary = `The provider request failed before the current step could finish.${retryNote}`;
    }
  } else if (normalized.includes("already in progress for session")) {
    summary = describeWriteConflict(value, source);
  } else if (normalized.includes("approval")) {
    summary = "The run is waiting for approval before it can continue.";
  } else if (normalized.includes("user input")) {
    summary = "The run is waiting for operator input before it can continue.";
  } else if (
    normalized.includes("malformed sse") ||
    normalized.includes("incomplete event") ||
    normalized.includes("buffer limit")
  ) {
    summary = "The response stream interrupted before the run could finish updating.";
  } else if (normalized.includes("no model provider")) {
    summary = "The run cannot start because no provider is configured.";
  } else if (normalized.includes("no model is selected")) {
    summary = "The run cannot start because no model is selected.";
  } else if (normalized.includes("run data")) {
    summary = "Run state refresh failed.";
  } else if (normalized.includes("checkpoint")) {
    summary = "Checkpoint refresh failed.";
  } else if (/^network error\b/i.test(value) || normalized.includes("failed to fetch")) {
    summary = `Can't reach the GoatCitadel gateway. Check that it's running, then try again.${retryNote}`;
  } else if (
    normalized.includes("econnrefused") ||
    normalized.includes("runtime could not be reached") ||
    normalized.includes("unreachable") ||
    normalized.includes("offline")
  ) {
    summary = "The selected runtime could not be reached.";
  }
  return {
    summary,
    raw: summary === value ? undefined : value,
  };
}

const UNREACHABLE_SUMMARY_START = "Can't reach the GoatCitadel gateway.";

/** True for exactly the error texts that read as "Can't reach the GoatCitadel gateway", and no other error. */
export function isGatewayUnreachableChatError(value: string | null | undefined): boolean {
  return Boolean(describeChatUiError(value, "other")?.summary.startsWith(UNREACHABLE_SUMMARY_START));
}

export function formatChatUiError(value?: string | null, source: ChatErrorSource | null = "other"): string | null {
  return describeChatUiError(value, source)?.summary ?? null;
}

/** A terminal answer can already explain the same stream failure in the thread. */
export function isChatErrorAlreadyShownByTurn(input: {
  error: string | null;
  turnStatus?: string;
  assistantContent?: string;
}): boolean {
  const answer = input.assistantContent?.trim();
  return (
    input.turnStatus === "failed" &&
    Boolean(input.error && answer && answer.length >= 40 && input.error.startsWith(answer))
  );
}
