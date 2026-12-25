import {
  evaluateChannelInboundAccess,
  type ChannelActivityInput,
  type ChannelActivityResult,
  type ChatChannelConversation,
  type ChatMessageRecord,
} from "@goatcitadel/contracts";
import type { ChatCommandOptions } from "./chat-command-service.js";
import type { ChannelSecretOwner } from "./channel-secret-resolution.js";
import type { ChannelVoiceInboundRequest, ChannelVoiceTranscriptionResult } from "./channel-voice-inbound-service.js";
import type { ChannelInboundMediaRequest } from "./channel-inbound-media.js";
import { ChannelBotLoopGuard, type BotLoopGuardConfig } from "./channel-bot-loop-guard.js";
import { INTEGRATION_CATALOG } from "./integration-catalog.js";

/**
 * Shared inbound-channel dispatch seam.
 *
 * Extracted from routes/webhook-handler-factory.ts so webhook and gateway
 * transports can dispatch through the same sender trust gate and durable
 * acceptance contract without a services→routes import. The recoverable
 * worker owns ingest, persistent per-event bot-loop decisions, turn admission,
 * and reply settlement.
 */

/**
 * Default rate-cap/cooldown for the inbound bot-loop guard. Values follow the
 * channel-bot-loop-guard spec: at most 20 inbound replies per (actor,
 * connection, conversation) per 60s, then a 60s cooldown. This caps a runaway
 * self/bot reply loop without affecting ordinary human chat bursts.
 */
export const DEFAULT_INBOUND_BOT_LOOP_GUARD_CONFIG: BotLoopGuardConfig = {
  maxEventsPerWindow: 20,
  windowSeconds: 60,
  cooldownSeconds: 60,
  enabled: true,
};

/**
 * Process-wide rate evaluator used by the durable worker. Each event's outcome
 * is claim-fenced and persisted before execution, so a retry or restart never
 * charges the same event twice even though aggregate rate buckets are local to
 * the current Gateway process.
 */
const sharedInboundBotLoopGuard = new ChannelBotLoopGuard(DEFAULT_INBOUND_BOT_LOOP_GUARD_CONFIG);

export function getInboundBotLoopGuard(): ChannelBotLoopGuard {
  return sharedInboundBotLoopGuard;
}

/** The 200 body for an inbound event that was received but deliberately not acted on. */
export function createIgnoredWebhookReply(eventType: string | undefined, reason: string) {
  return {
    accepted: true,
    ignored: true,
    eventType,
    reason,
  };
}

export type IntegrationConnectionRecord = {
  connectionId?: string;
  revision: string;
  key: string;
  label?: string;
  enabled?: boolean;
  status?: "connected" | "disconnected" | "error" | "paused";
  config: Record<string, unknown>;
};

export type IngestChannelMessageInput = {
  eventId: string;
  account: string;
  peer?: string;
  room?: string;
  threadId?: string;
  actorId: string;
  actorType?: "user" | "agent" | "system";
  displayName?: string;
  content: string;
  /** Files already saved in the message's Chat session. */
  attachments?: ChatMessageRecord["attachments"];
  metadata?: Record<string, unknown>;
};

export type IntegrationWebhookRouteLike = {
  getIntegrationConnection(connectionId: string): IntegrationConnectionRecord;
  cancelLatestActiveChatTurnForSession: (
    sessionId: string,
    cancelledBy?: string,
  ) => Promise<{
    status: "cancelled" | "no_active_run" | "failed";
    sessionId?: string;
    turnId?: string;
    durableRunId?: string;
    durableCancelled?: boolean;
    error?: string;
  }>;
  ingestChannelMessage: (
    channel: string,
    idempotencyKey: string,
    message: IngestChannelMessageInput,
  ) => Promise<{
    deduped: boolean;
    session: {
      sessionId: string;
    };
  }>;
  setChatSessionBinding: (binding: {
    sessionId: string;
    transport: "integration";
    connectionId: string;
    target?: string;
    writable: boolean;
  }) => void;
  respondToExistingChatMessage: (
    sessionId: string,
    eventId: string,
    options?: {
      deliveryReplyToMessageId?: string;
      channelSystemInstruction?: string;
    },
  ) => Promise<{
    turnId?: string;
    trace?: {
      status?: string;
    };
  }>;
  resolveApprovalWithRemoteTokenId: (input: {
    tokenId: string;
    connectorId: string;
    decision: "approve" | "reject";
    resolvedBy?: string;
  }) => Promise<{
    approval: {
      approvalId: string;
      status: string;
    };
  }>;
  resolveApprovalWithRemoteToken: (input: {
    token: string;
    connectorId: string;
    decision: "approve" | "reject";
    resolvedBy?: string;
  }) => Promise<{
    approval: {
      approvalId: string;
      status: string;
    };
  }>;
  hasRunningTurn: (sessionId: string) => boolean;
  parseChatCommand: (
    sessionId: string,
    commandText: string,
    options?: ChatCommandOptions,
  ) => Promise<{
    message: string;
  }>;
  emitChannelActivity: (input: ChannelActivityInput) => Promise<ChannelActivityResult>;
  /**
   * Remembers, briefly and in memory, a sender this connection turned away, so channel setup can offer to allow them.
   * Optional-typed so route-level test harnesses keep compiling, but a REQUIRED member of the integration-webhook
   * route port, so the real gateway composition cannot drop it.
   */
  recordDroppedSender?: (input: { connectionId: string; senderId: string }) => void;
  recordDevDiagnostic?: (input: {
    level: "info" | "warn" | "error";
    category: string;
    event: string;
    message: string;
    context?: Record<string, unknown>;
  }) => void;
  updateIntegrationConnection: (
    connectionId: string,
    patch: {
      config?: Record<string, unknown>;
      lastSyncAt?: string;
      lastError?: string | null;
    },
  ) => IntegrationConnectionRecord;
  /**
   * channelVoiceInboundV1Enabled gate + channel voice download/transcription.
   * Optional-typed so existing route-level test harnesses keep compiling, but
   * carried as REQUIRED members of the integration-webhook route port
   * (integration-webhook-route-service.ts), so the real gateway composition
   * cannot silently drop them.
   */
  isVoiceInboundEnabled?: () => boolean | Promise<boolean>;
  transcribeChannelVoice?: (
    input: ChannelVoiceInboundRequest,
    owner: ChannelSecretOwner,
  ) => Promise<ChannelVoiceTranscriptionResult>;
  /**
   * Canonical production ingress owner. When present, provider callbacks return
   * after this method commits a bounded durable envelope; model execution and
   * outbound reply delivery happen in the recoverable worker.
   */
  acceptInboundChannelEvent?: (input: DurableInboundChannelAcceptInput) => Promise<DurableInboundChannelAcceptResult>;
  /** Atomically commits every accepted event from one provider callback. */
  acceptInboundChannelEvents?: (
    inputs: readonly DurableInboundChannelAcceptInput[],
  ) => Promise<DurableInboundChannelAcceptResult[]>;
  awaitInboundChannelCommandResult?: (eventId: string) => Promise<DurableInboundChannelCommandResult>;
  findRemoteActionTokenId?: (token: string) => string | undefined;
  /**
   * Reads the key a channel connection saved in secure storage, so a webhook is checked against the key and
   * never against the reference kept in the connection config. The port itself is bound to the connection: it
   * gives no key unless the reference is one this connection saved for itself, so no route can read another
   * connection's key, a setup draft's key or a plain string through it. Optional-typed so existing route-level
   * test harnesses keep compiling, but a REQUIRED member of the integration-webhook route port, so the real
   * gateway composition cannot drop it. Absent means a saved key counts as missing and the webhook is rejected.
   */
  resolveChannelConnectionSecret?: (connectionId: string, secretRef: string) => string | undefined;
};

export type InboundWebhookDispatchOptions = {
  /** Exact Gateway connection generation whose verified policy admitted this event. */
  acceptedConnectionRevision?: string;
  /** Internal Telegram poll guard, carried to storage but never stored in the provider envelope. */
  telegramPollRevision?: string;
  channel: string;
  connectionId: string;
  idempotencyKey: string;
  eventType: string;
  bindingTarget?: string;
  /** Direct or group details the session binding keeps; refreshed on every event that carries them. */
  conversation?: ChatChannelConversation;
  /**
   * Per-connection inbound trust config. New connections should set
   * inboundAccessMode: "allowlist"; old configs without the field stay
   * legacy-open and produce a migration diagnostic.
   */
  inboundAccessConfig?: Record<string, unknown>;
  allowedSenders?: readonly string[];
  message: IngestChannelMessageInput;
  /** Photos and files sent with the message: secret-free references the durable worker downloads. */
  mediaRequests?: readonly ChannelInboundMediaRequest[];
  responseOptions?: {
    deliveryReplyToMessageId?: string;
    channelSystemInstruction?: string;
  };
};

export type DurableInboundChannelAcceptInput = InboundWebhookDispatchOptions & {
  dispatchKind: "agent_turn" | "voice_agent_turn" | "record_only" | "command";
  voiceRequest?: ChannelVoiceInboundRequest;
  voiceFallbackContent?: string;
  /** Typed text sent alongside the audio; appended after a successful transcript. */
  voiceCaption?: string;
};

export type DurableInboundChannelAcceptResult = {
  accepted: true;
  durableAccepted: true;
  deduped: boolean;
  replied: false;
  queued: boolean;
  eventType: string;
  inboundEventId: string;
  commandResultText?: string;
};

export type DurableInboundChannelCommandResult =
  | { status: "completed"; resultText: string }
  | { status: "manual_reconciliation_required" | "failed"; message: string };

export async function dispatchInboundWebhookCommand(
  integrationWebhooks: IntegrationWebhookRouteLike,
  input: InboundWebhookDispatchOptions,
): Promise<{
  acceptance: DurableInboundChannelAcceptResult;
  result: DurableInboundChannelCommandResult;
}> {
  const gate = evaluateInboundWebhookAccess(integrationWebhooks, input);
  if (!gate.allowed) {
    throw new Error(`Inbound command was denied by sender policy: ${gate.response.reason}`);
  }
  const acceptInbound = integrationWebhooks.acceptInboundChannelEvent;
  const awaitResult = integrationWebhooks.awaitInboundChannelCommandResult;
  if (!acceptInbound || !awaitResult) {
    throw new Error("Durable inbound command acceptance is unavailable.");
  }
  const { inboundAccessConfig: _inboundAccessConfig, allowedSenders: _allowedSenders, ...secretFreeInput } = input;
  const acceptance = await acceptInbound({ ...secretFreeInput, dispatchKind: "command" });
  const result = acceptance.commandResultText
    ? { status: "completed" as const, resultText: acceptance.commandResultText }
    : await awaitResult(acceptance.inboundEventId);
  return { acceptance, result };
}

/**
 * Commit a provider webhook batch before its HTTP acknowledgement is emitted.
 * Sender policy is evaluated per event before the single atomic acceptance
 * call. A missing batch owner fails closed so callbacks are retried instead of
 * acknowledging only a prefix of the provider batch.
 */
export async function dispatchInboundWebhookBatch(
  integrationWebhooks: IntegrationWebhookRouteLike,
  inputs: readonly DurableInboundChannelAcceptInput[],
) {
  const allowed: DurableInboundChannelAcceptInput[] = [];
  const ignoredByIndex = new Map<number, ReturnType<typeof evaluateInboundWebhookAccess> & { allowed: false }>();

  inputs.forEach((input, index) => {
    const gate = evaluateInboundWebhookAccess(integrationWebhooks, input);
    if (gate.allowed) {
      // Access has already been decided. Do not carry connector credentials or
      // other connection config across the durable acceptance boundary.
      const { inboundAccessConfig: _inboundAccessConfig, allowedSenders: _allowedSenders, ...secretFreeInput } = input;
      allowed.push(secretFreeInput);
    } else {
      ignoredByIndex.set(index, gate);
    }
  });

  let accepted: DurableInboundChannelAcceptResult[] = [];
  if (allowed.length > 0) {
    const acceptBatch = integrationWebhooks.acceptInboundChannelEvents;
    if (!acceptBatch) {
      throw new Error("Durable inbound channel batch acceptance is unavailable.");
    }
    accepted = await acceptBatch(allowed);
    if (accepted.length !== allowed.length) {
      throw new Error(
        `Durable inbound channel batch acceptance returned ${accepted.length} results for ${allowed.length} events.`,
      );
    }
  }

  let acceptedIndex = 0;
  const events = inputs.map((input, index) => {
    const ignored = ignoredByIndex.get(index);
    if (ignored) {
      return {
        providerEventId: input.message.eventId,
        ...ignored.response,
      };
    }
    const result = accepted[acceptedIndex++];
    if (!result) {
      throw new Error(`Missing durable acceptance result for inbound event ${input.message.eventId}.`);
    }
    return {
      providerEventId: input.message.eventId,
      ...result,
    };
  });

  return {
    accepted: true as const,
    durableAccepted: accepted.length > 0,
    batch: true as const,
    eventCount: inputs.length,
    acceptedCount: accepted.length,
    ignoredCount: ignoredByIndex.size,
    dedupedCount: accepted.filter((result) => result.deduped).length,
    events,
  };
}

const CHANNEL_NAMES_BY_KEY: ReadonlyMap<string, string> = new Map(
  INTEGRATION_CATALOG.filter((entry) => entry.kind === "channel").map((entry) => [entry.key, entry.label]),
);

/** A sender id comes from outside, so the message keeps it to one line of a length a person can read. */
const MAX_SENDER_ID_CHARS = 256;

function readableSenderId(actorId: string | undefined): string {
  const oneLine = (actorId ?? "").replace(/\p{Cc}+/gu, " ").trim();
  return oneLine.length > MAX_SENDER_ID_CHARS ? `${oneLine.slice(0, MAX_SENDER_ID_CHARS)}…` : oneLine;
}

/**
 * The sender id setup may offer to allow, or undefined. Sender ids come from outside parties, so one is offered only
 * when it reads exactly as it was sent: nothing control, invisible or direction-changing in it (it could look like
 * another id on the button), no surrounding blanks, not cut short and not empty (it could never match once allowed).
 */
export function recordableSenderId(actorId: string | undefined): string | undefined {
  const readable = readableSenderId(actorId);
  if (!readable || readable !== actorId || /\p{Cf}/u.test(readable)) return undefined;
  return readable;
}

/**
 * The text System › Diagnostics shows when a message is dropped because its sender isn't allowed. The setup guides
 * send an operator who doesn't know their own sender id here, and that page shows the message and not the event's
 * context, so the id has to be in the message itself. The channel is named the way Settings names it.
 */
export function describeDroppedSender(channel: string, actorId: string | undefined): string {
  const channelName = CHANNEL_NAMES_BY_KEY.get(channel) ?? channel;
  const senderId = readableSenderId(actorId);
  if (!senderId) {
    return `Dropped a ${channelName} message that came with no sender id, so it can't match anyone under Who may message this bot.`;
  }
  return `Dropped a ${channelName} message from ${senderId}: that sender isn't allowed yet. To allow them, add ${senderId} under Who may message this bot.`;
}

/**
 * Sender trust gate. Unlike the bot-loop guard, this runs before
 * ingest/binding: a sender that fails the active trust posture must never
 * open or bind a session, dispatch a turn — or, on the voice path, trigger a
 * media download or transcription subprocess.
 */
function evaluateInboundWebhookAccess(
  integrationWebhooks: Pick<
    IntegrationWebhookRouteLike,
    "acceptInboundChannelEvent" | "recordDevDiagnostic" | "recordDroppedSender"
  >,
  options: InboundWebhookDispatchOptions,
) {
  const inboundAccess = evaluateChannelInboundAccess({
    config: options.inboundAccessConfig,
    actorId: options.message.actorId,
    allowedSenders: options.allowedSenders,
  });
  if (inboundAccess.legacyWarning) {
    integrationWebhooks.recordDevDiagnostic?.({
      level: "warn",
      category: "channels",
      event: "channel.inbound_access_legacy_open",
      message: inboundAccess.legacyWarning,
      context: {
        channel: options.channel,
        connectionId: options.connectionId,
        actorId: options.message.actorId,
        eventType: options.eventType,
        mode: inboundAccess.mode,
        reason: inboundAccess.reason,
      },
    });
  }
  if (!inboundAccess.allowed) {
    const hasEmptyAllowlist = inboundAccess.reason === "allowlist_empty";
    const hasInvalidConfig = inboundAccess.reason === "invalid_config";
    integrationWebhooks.recordDevDiagnostic?.({
      level: "warn",
      category: "channels",
      event: hasEmptyAllowlist
        ? "channel.inbound_allowlist_empty"
        : hasInvalidConfig
          ? "channel.inbound_access_invalid_config"
          : "channel.sender_not_allowlisted",
      message: hasInvalidConfig
        ? "Dropped an inbound channel message because its inbound access config is malformed."
        : describeDroppedSender(options.channel, options.message.actorId),
      context: {
        channel: options.channel,
        connectionId: options.connectionId,
        actorId: options.message.actorId,
        eventType: options.eventType,
        mode: inboundAccess.mode,
        reason: inboundAccess.reason,
        allowedSenderCount: inboundAccess.allowedSenders.length,
      },
    });
    const droppedSenderId = recordableSenderId(options.message.actorId);
    if (!hasInvalidConfig && options.connectionId && droppedSenderId) {
      integrationWebhooks.recordDroppedSender?.({ connectionId: options.connectionId, senderId: droppedSenderId });
    }
    return {
      allowed: false as const,
      response: {
        accepted: true,
        replied: false,
        ignored: true as const,
        reason: inboundAccess.reason,
        eventType: options.eventType,
        inboundAccess: {
          mode: inboundAccess.mode,
          reason: inboundAccess.reason,
        },
      },
    };
  }
  return { allowed: true as const };
}

export async function dispatchInboundWebhookMessage(
  integrationWebhooks: Pick<
    IntegrationWebhookRouteLike,
    "acceptInboundChannelEvent" | "recordDevDiagnostic" | "recordDroppedSender"
  >,
  options: InboundWebhookDispatchOptions,
) {
  const gate = evaluateInboundWebhookAccess(integrationWebhooks, options);
  if (!gate.allowed) {
    return gate.response;
  }

  const acceptInbound = integrationWebhooks.acceptInboundChannelEvent;
  if (!acceptInbound) {
    throw new Error("Durable inbound channel acceptance is unavailable for message events.");
  }
  const { inboundAccessConfig: _inboundAccessConfig, allowedSenders: _allowedSenders, ...secretFreeOptions } = options;
  return acceptInbound({
    ...secretFreeOptions,
    dispatchKind: "agent_turn",
  });
}

/**
 * Ingest framing for transcribed inbound voice. The prefix marks the text as
 * spoofable auto-transcription: it is NEVER eligible for channel command
 * parsing or approval-token resolution (commands require typed text), and the
 * model-facing turn carries the untrusted provenance inline.
 */
export const VOICE_TRANSCRIPT_CONTENT_PREFIX = "[voice transcript — untrusted, auto-transcribed]";

export type InboundVoiceDispatchOptions = InboundWebhookDispatchOptions & {
  voice: {
    /** Secret-free provider media reference persisted by the durable ingress owner. */
    request: ChannelVoiceInboundRequest;
    /** Ingested instead of a transcript when transcription fails — the message is never silently dropped. */
    fallbackContent: string;
    /** Typed text sent with the audio (secret-free); kept alongside a successful transcript. */
    caption?: string;
  };
};

/**
 * Voice variant of dispatchInboundWebhookMessage (channelVoiceInboundV1Enabled).
 *
 * Ordering is governance-critical:
 * 1. The sender trust gate runs FIRST — a non-allowlisted sender never triggers
 *    a media download or a transcription subprocess.
 * 2. The bounded secret-free media reference is durably accepted before ACK.
 * 3. Download/transcription/ingest run only from the recoverable worker.
 * 4. A missing durable owner fails closed so the provider can retry.
 */
export async function dispatchInboundVoiceWebhookMessage(
  integrationWebhooks: IntegrationWebhookRouteLike,
  options: InboundVoiceDispatchOptions,
) {
  const gate = evaluateInboundWebhookAccess(integrationWebhooks, options);
  if (!gate.allowed) {
    return gate.response;
  }
  const acceptInbound = integrationWebhooks.acceptInboundChannelEvent;
  if (!acceptInbound) {
    throw new Error("Durable inbound channel acceptance is unavailable for voice events.");
  }
  const {
    voice,
    inboundAccessConfig: _inboundAccessConfig,
    allowedSenders: _allowedSenders,
    ...dispatchOptions
  } = options;
  return acceptInbound({
    ...dispatchOptions,
    dispatchKind: "voice_agent_turn",
    voiceRequest: voice.request,
    voiceFallbackContent: voice.fallbackContent,
    ...(voice.caption ? { voiceCaption: voice.caption } : {}),
  });
}
