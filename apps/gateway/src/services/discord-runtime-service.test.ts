import { afterEach, describe, expect, it, vi } from "vitest";
import type { DiscordPairingRecord, IntegrationConnection } from "@goatcitadel/contracts";
import { DiscordRuntimeService, __discordRuntimeServiceInternals } from "./discord-runtime-service.js";
import { SharedHostLifecycleService } from "./shared-host-lifecycle-service.js";

function createConnection(config: Record<string, unknown> = {}): IntegrationConnection {
  return {
    connectionId: "11111111-1111-1111-1111-111111111111",
    catalogId: "channel.discord",
    kind: "channel",
    key: "discord",
    label: "Discord Primary",
    enabled: true,
    status: "connected",
    config: {
      runtimeMode: "gateway",
      guildPolicy: "allowlist",
      guilds: {
        guild_1: {
          requireMention: true,
          channels: ["channel_1"],
        },
      },
      ...config,
    },
    createdAt: "2026-03-29T00:00:00.000Z",
    updatedAt: "2026-03-29T00:00:00.000Z",
  };
}

function createService(overrides: Partial<ConstructorParameters<typeof DiscordRuntimeService>[0]> = {}) {
  return new DiscordRuntimeService({
    listConnections: () => [],
    findApprovedPairing: () => undefined,
    ensurePendingPairing: () => {
      throw new Error("unexpected pairing request");
    },
    touchPairing: () => {},
    onInboundMessage: vi.fn(),
    acceptSlashCommand: vi.fn(async () => ({ inboundEventId: "inbound-command-1" })),
    awaitSlashCommandResult: vi.fn(async () => "ok"),
    listModelSuggestions: async () => [],
    publishDiagnostic: () => {},
    ...overrides,
  });
}

function createPairingRecord(overrides: Partial<DiscordPairingRecord> = {}): DiscordPairingRecord {
  return {
    pairingId: "pairing_1",
    connectionId: "11111111-1111-1111-1111-111111111111",
    userId: "user_1",
    code: "ABC123",
    status: "pending",
    createdAt: "2026-03-29T00:00:00.000Z",
    updatedAt: "2026-03-29T00:00:00.000Z",
    ...overrides,
  };
}

describe("DiscordRuntimeService", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("rejects Discord ingress before connection or pairing side effects once drain begins", async () => {
    const lifecycle = new SharedHostLifecycleService({ enabled: true });
    lifecycle.markAccepting();
    await lifecycle.drain({ mode: "pause", timeoutMs: 10, reason: "scale_down", actorId: "ops" });
    const work = vi.fn(async () => undefined);
    const service = createService({ sharedHostLifecycle: lifecycle });

    await expect((service as any).runInboundWork("discord-message", work)).rejects.toMatchObject({
      code: "SHARED_HOST_ADMISSION_CLOSED",
      lifecycleState: "quiesced",
    });
    expect(work).not.toHaveBeenCalled();
    expect(lifecycle.snapshot()).toMatchObject({ activeCount: 0 });
  });

  it("keeps a new-runtime login reservation active until the unresolved network login settles", async () => {
    const lifecycle = new SharedHostLifecycleService({ enabled: true });
    lifecycle.markAccepting();
    const loginGate = deferred<string>();
    const login = vi.fn(() => loginGate.promise);
    const destroy = vi.fn().mockResolvedValue(undefined);
    const connection = createConnection({ botToken: "token-login", guilds: {} });
    const service = createService({
      listConnections: () => [connection],
      sharedHostLifecycle: lifecycle,
    });
    const runtime: any = {
      token: "token-login",
      client: { login, destroy },
      connectionIds: new Set([connection.connectionId]),
      active: true,
      guildIds: [],
      ready: false,
    };
    vi.spyOn(service as any, "createManagedRuntime").mockReturnValue(runtime);

    await service.sync();
    await vi.waitFor(() => expect(login).toHaveBeenCalledWith("token-login"));
    expect(lifecycle.snapshot()).toMatchObject({ activeCount: 1, activeByKind: { worker: 1 } });

    let drainSettled = false;
    const drainPromise = lifecycle
      .drain({ mode: "pause", timeoutMs: 1_000, reason: "scale_down", actorId: "ops" })
      .then((result) => {
        drainSettled = true;
        return result;
      });
    await Promise.resolve();

    expect(drainSettled).toBe(false);
    expect(lifecycle.snapshot()).toMatchObject({ state: "draining", activeCount: 1 });

    loginGate.resolve("token-login");
    await expect(drainPromise).resolves.toMatchObject({ outcome: "quiesced" });
    expect(lifecycle.snapshot()).toMatchObject({ state: "quiesced", activeCount: 0 });
    await service.close();
  });

  it("individually admits and tracks command sync for an existing ready runtime", async () => {
    const lifecycle = new SharedHostLifecycleService({ enabled: true });
    lifecycle.markAccepting();
    const commandGate = deferred<void>();
    const setCommands = vi.fn(() => commandGate.promise);
    const connection = createConnection({ botToken: "token-command", guilds: {} });
    const service = createService({
      listConnections: () => [connection],
      sharedHostLifecycle: lifecycle,
    });
    const runtime: any = {
      token: "token-command",
      client: {
        application: { commands: { set: setCommands } },
        guilds: { cache: new Map(), fetch: vi.fn() },
        destroy: vi.fn().mockResolvedValue(undefined),
      },
      connectionIds: new Set([connection.connectionId]),
      active: true,
      guildIds: [],
      ready: true,
    };
    (service as any).runtimesByToken.set(runtime.token, runtime);

    await service.sync();
    await vi.waitFor(() => expect(setCommands).toHaveBeenCalledTimes(1));
    expect(lifecycle.snapshot()).toMatchObject({ activeCount: 1, activeByKind: { worker: 1 } });

    commandGate.resolve(undefined);
    await runtime.commandSyncTask;

    expect(lifecycle.snapshot()).toMatchObject({ activeCount: 0, activeByKind: { worker: 0 } });
    await service.close();
  });

  it("force-closes with unresolved clientReady command sync and suppresses every late ready callback", async () => {
    const lifecycle = new SharedHostLifecycleService({ enabled: true });
    lifecycle.markAccepting();
    const commandGate = deferred<void>();
    const setCommands = vi.fn(() => commandGate.promise);
    const publishDiagnostic = vi.fn();
    const connection = createConnection({ botToken: "token-ready", guilds: { guild_1: {} } });
    const service = createService({
      listConnections: () => [connection],
      publishDiagnostic,
      sharedHostLifecycle: lifecycle,
    });
    const runtime: any = (service as any).createManagedRuntime("token-ready", [connection]);
    runtime.client.application = { commands: { set: setCommands } };
    const destroy = vi.spyOn(runtime.client, "destroy").mockResolvedValue(undefined);
    const fetchGuild = vi.spyOn(runtime.client.guilds, "fetch");
    (service as any).runtimesByToken.set(runtime.token, runtime);
    (service as any).updateStatusSnapshot(runtime);

    runtime.client.emit("clientReady", runtime.client);
    await vi.waitFor(() => expect(setCommands).toHaveBeenCalledTimes(1));
    expect(lifecycle.snapshot()).toMatchObject({ activeCount: 1, activeByKind: { worker: 1 } });

    const drain = await lifecycle.drain({ mode: "force", timeoutMs: 10, reason: "deploy", actorId: "ops" });
    expect(drain).toMatchObject({ outcome: "closing", snapshot: { state: "closing", activeCount: 1 } });

    let closeSettled = false;
    const closePromise = service.close().then(() => {
      closeSettled = true;
    });
    runtime.client.emit("clientReady", runtime.client);
    await Promise.resolve();

    expect(closeSettled).toBe(false);
    expect(setCommands).toHaveBeenCalledTimes(1);
    expect(publishDiagnostic).toHaveBeenCalledTimes(1);

    commandGate.resolve(undefined);
    await closePromise;

    expect(lifecycle.snapshot()).toMatchObject({ state: "closing", activeCount: 0 });
    expect(fetchGuild).not.toHaveBeenCalled();
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(publishDiagnostic).toHaveBeenCalledTimes(1);
    expect(service.getConnectionStatus(connection.connectionId)).toBeUndefined();

    runtime.client.emit("clientReady", runtime.client);
    await Promise.resolve();
    expect(setCommands).toHaveBeenCalledTimes(1);
    expect(publishDiagnostic).toHaveBeenCalledTimes(1);
  });

  it("observes tracked login rejection without an unhandled promise or leaked reservation", async () => {
    const lifecycle = new SharedHostLifecycleService({ enabled: true });
    lifecycle.markAccepting();
    const loginGate = deferred<string>();
    const connection = createConnection({ botToken: "token-reject", guilds: {} });
    const service = createService({
      listConnections: () => [connection],
      sharedHostLifecycle: lifecycle,
    });
    const runtime: any = {
      token: "token-reject",
      client: {
        login: vi.fn(() => loginGate.promise),
        destroy: vi.fn().mockResolvedValue(undefined),
      },
      connectionIds: new Set([connection.connectionId]),
      active: true,
      guildIds: [],
      ready: false,
    };
    vi.spyOn(service as any, "createManagedRuntime").mockReturnValue(runtime);
    const unhandledRejection = vi.fn();
    process.on("unhandledRejection", unhandledRejection);

    try {
      await service.sync();
      await vi.waitFor(() => expect(runtime.client.login).toHaveBeenCalledTimes(1));
      const trackedTask = runtime.loginTask;
      loginGate.reject(new Error("Discord login rejected"));
      await trackedTask;
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(unhandledRejection).not.toHaveBeenCalled();
      expect(service.getConnectionStatus(connection.connectionId)).toMatchObject({
        ready: false,
        lastError: "Discord login rejected",
      });
      expect(lifecycle.snapshot()).toMatchObject({ activeCount: 0, activeByKind: { worker: 0 } });
    } finally {
      process.off("unhandledRejection", unhandledRejection);
      await service.close();
    }
  });

  it("commits accepted guild messages before emitting provider-visible reactions", async () => {
    let resolveInbound: (() => void) | undefined;
    const onInboundMessage = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveInbound = resolve;
        }),
    );
    const service = new DiscordRuntimeService({
      listConnections: () => [],
      findApprovedPairing: () => undefined,
      ensurePendingPairing: () => {
        throw new Error("unexpected pairing request");
      },
      touchPairing: () => {},
      onInboundMessage,
      acceptSlashCommand: vi.fn(async () => ({ inboundEventId: "inbound-command-1" })),
      awaitSlashCommandResult: async () => "ok",
      listModelSuggestions: async () => [],
      publishDiagnostic: () => {},
    });

    const react = vi.fn().mockResolvedValue(undefined);
    const sendTyping = vi.fn().mockResolvedValue(undefined);
    const message = {
      inGuild: () => true,
      channel: {
        isDMBased: () => false,
        isThread: () => false,
        sendTyping,
      },
      channelId: "channel_1",
      guildId: "guild_1",
      author: {
        id: "user_1",
        bot: false,
        username: "goat-user",
        displayName: "Goat User",
        globalName: "Goat User",
      },
      content: "<@1234567890> hello there",
      mentions: {
        users: {
          has: vi.fn().mockReturnValue(true),
        },
      },
      id: "msg_1",
      react,
    } as any;

    const runtime = {
      connectedBotId: "1234567890",
    } as any;

    const handledPromise = (service as any).tryHandleMessageForConnection(runtime, createConnection(), message);
    await Promise.resolve();

    expect(onInboundMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: "11111111-1111-1111-1111-111111111111",
        target: "channel_1",
        actorId: "user_1",
        content: "hello there",
        sourceMessageId: "msg_1",
      }),
    );
    expect(react).not.toHaveBeenCalled();
    expect(sendTyping).not.toHaveBeenCalled();

    resolveInbound?.();
    await handledPromise;
    expect(react).toHaveBeenCalledWith("👀");
  });

  it("durably accepts guild slash commands before deferring the interaction", async () => {
    const order: string[] = [];
    const acceptSlashCommand = vi.fn(async () => {
      order.push("accepted");
      return { inboundEventId: "inbound-interaction-1" };
    });
    const awaitSlashCommandResult = vi.fn(async () => {
      order.push("executed");
      return "Mode set to gpt-5.4.";
    });
    const service = new DiscordRuntimeService({
      listConnections: () => [],
      findApprovedPairing: () => undefined,
      ensurePendingPairing: () => {
        throw new Error("unexpected pairing request");
      },
      touchPairing: () => {},
      onInboundMessage: vi.fn(),
      acceptSlashCommand,
      awaitSlashCommandResult,
      listModelSuggestions: async () => [],
      publishDiagnostic: () => {},
    });

    const reply = vi.fn(async () => {
      order.push("deferred");
    });
    const editReply = vi.fn(async () => {
      order.push("replied");
    });
    const interaction = {
      inGuild: () => true,
      guildId: "guild_1",
      channelId: "channel_1",
      channel: {
        isDMBased: () => false,
        isThread: () => false,
      },
      user: {
        id: "user_1",
        username: "goat-user",
        displayName: "Goat User",
        globalName: "Goat User",
      },
      commandName: "model",
      id: "interaction_1",
      options: {
        getString: vi.fn((name: string) => (name === "model" ? "gpt-5.4" : null)),
      },
      deferReply: reply,
      editReply,
      deferred: false,
      replied: false,
    } as any;

    const runtime = {
      connectedBotId: "1234567890",
    } as any;

    const handled = await (service as any).tryHandleInteractionForConnection(runtime, createConnection(), interaction);

    expect(handled).toBe(true);
    expect(order).toEqual(["accepted", "deferred", "executed", "replied"]);
    expect(acceptSlashCommand).toHaveBeenCalledWith(
      expect.objectContaining({ sourceCommandId: "interaction_1", commandText: "/model gpt-5.4" }),
    );
    expect(reply).toHaveBeenCalledWith({ ephemeral: true });
    expect(awaitSlashCommandResult).toHaveBeenCalledWith("inbound-interaction-1");
    expect(editReply).toHaveBeenCalledWith({ content: "Mode set to gpt-5.4." });
  });

  it("binds Discord guild role allowlists to the originating guild", async () => {
    const onInboundMessage = vi.fn();
    const service = createService({ onInboundMessage });
    const message = {
      inGuild: () => true,
      channel: {
        isDMBased: () => false,
        isThread: () => false,
        sendTyping: vi.fn(),
      },
      channelId: "channel_1",
      guildId: "guild_1",
      author: { id: "user_1", bot: false, username: "goat-user" },
      member: { roles: { cache: new Map([["role_other", {}]]) } },
      content: "<@1234567890> hello",
      mentions: { users: { has: vi.fn().mockReturnValue(true) } },
      id: "msg_1",
      react: vi.fn(),
    } as any;
    const runtime = { connectedBotId: "1234567890" } as any;
    const roleScopedConnection = createConnection({
      guilds: { guild_1: { requireMention: true, channels: ["channel_1"], roles: ["role_ok"] } },
    });

    await expect((service as any).tryHandleMessageForConnection(runtime, roleScopedConnection, message)).resolves.toBe(
      false,
    );
    expect(onInboundMessage).not.toHaveBeenCalled();

    message.member.roles.cache = new Map([["role_ok", {}]]);
    await expect((service as any).tryHandleMessageForConnection(runtime, roleScopedConnection, message)).resolves.toBe(
      true,
    );
  });

  it("returns model autocomplete choices for the model slash command", async () => {
    const listModelSuggestions = vi.fn().mockResolvedValue([
      { model: "gpt-5.4", providerLabel: "OpenAI" },
      { model: "gpt-5.4-mini", providerLabel: "OpenAI" },
    ]);
    const service = new DiscordRuntimeService({
      listConnections: () => [createConnection()],
      findApprovedPairing: () => undefined,
      ensurePendingPairing: () => {
        throw new Error("unexpected pairing request");
      },
      touchPairing: () => {},
      onInboundMessage: vi.fn(),
      acceptSlashCommand: vi.fn(async () => ({ inboundEventId: "inbound-command-1" })),
      awaitSlashCommandResult: vi.fn(),
      listModelSuggestions,
      publishDiagnostic: () => {},
    });

    const respond = vi.fn().mockResolvedValue(undefined);
    const interaction = {
      inGuild: () => true,
      guildId: "guild_1",
      channelId: "channel_1",
      channel: {
        isDMBased: () => false,
      },
      user: {
        id: "user_1",
      },
      commandName: "model",
      id: "autocomplete_1",
      options: {
        getFocused: vi.fn(() => ({ name: "model", value: "gpt" })),
      },
      respond,
    } as any;

    const runtime = {
      connectionIds: new Set(["11111111-1111-1111-1111-111111111111"]),
    } as any;

    await (service as any).handleAutocompleteInteraction(runtime, interaction);

    expect(listModelSuggestions).toHaveBeenCalledWith("gpt", 25);
    expect(respond).toHaveBeenCalledWith([
      { name: "gpt-5.4 · OpenAI", value: "gpt-5.4" },
      { name: "gpt-5.4-mini · OpenAI", value: "gpt-5.4-mini" },
    ]);
  });

  it("routes approved Discord DMs inbound and touches the pairing", async () => {
    const onInboundMessage = vi.fn(async () => undefined);
    const touchPairing = vi.fn();
    const service = createService({
      findApprovedPairing: () =>
        createPairingRecord({
          status: "approved",
        }),
      touchPairing,
      onInboundMessage,
    });

    const react = vi.fn().mockResolvedValue(undefined);
    const sendTyping = vi.fn().mockResolvedValue(undefined);
    const send = vi.fn().mockResolvedValue(undefined);
    const message = {
      channel: {
        isDMBased: () => true,
        sendTyping,
        send,
      },
      channelId: "dm_1",
      author: {
        id: "user_1",
        username: "goat-user",
        displayName: "Goat User",
        globalName: "Goat User",
      },
      content: "hello from dm",
      id: "msg_dm_1",
      react,
    } as any;

    const handled = await (service as any).handleDirectMessage({} as any, createConnection(), message);

    expect(handled).toBe(true);
    expect(touchPairing).toHaveBeenCalledWith("pairing_1");
    expect(react).toHaveBeenCalledWith("👀");
    expect(sendTyping).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(onInboundMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: "11111111-1111-1111-1111-111111111111",
        target: "dm_1",
        actorId: "user_1",
        content: "hello from dm",
        sourceMessageId: "msg_dm_1",
        metadata: expect.objectContaining({
          dm: true,
          runtimeMode: "gateway",
        }),
      }),
    );
  });

  it("routes open Discord DMs inbound without requiring pairing", async () => {
    const onInboundMessage = vi.fn(async () => undefined);
    const ensurePendingPairing = vi.fn();
    const touchPairing = vi.fn();
    const service = createService({
      ensurePendingPairing,
      touchPairing,
      onInboundMessage,
    });

    const message = {
      channel: {
        isDMBased: () => true,
        sendTyping: vi.fn().mockResolvedValue(undefined),
      },
      channelId: "dm_1",
      author: {
        id: "user_1",
        username: "goat-user",
        displayName: "Goat User",
        globalName: "Goat User",
      },
      content: "open dm",
      id: "msg_dm_open",
      react: vi.fn().mockResolvedValue(undefined),
    } as any;

    const handled = await (service as any).handleDirectMessage(
      {} as any,
      createConnection({ inboundDmPolicy: "open" }),
      message,
    );

    expect(handled).toBe(true);
    expect(touchPairing).not.toHaveBeenCalled();
    expect(ensurePendingPairing).not.toHaveBeenCalled();
    expect(onInboundMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: "user_1",
        content: "open dm",
        metadata: expect.objectContaining({
          dm: true,
        }),
      }),
    );
  });

  it("tells the inbound owner whether a Discord message is a direct message or a server channel", async () => {
    const onInboundMessage = vi.fn(async () => undefined);
    const service = createService({
      findApprovedPairing: (_connectionId: string, userId: string) =>
        userId === "user_1" ? createPairingRecord({ status: "approved" }) : undefined,
      touchPairing: vi.fn(),
      onInboundMessage,
    });
    const author = { id: "user_1", username: "goat-user", displayName: "Goat User", globalName: "Goat Person" };
    const buildGuildMessage = (id: string, channelName?: string) =>
      ({
        inGuild: () => true,
        channel: { isDMBased: () => false, isThread: () => false, sendTyping: vi.fn(), name: channelName },
        channelId: "channel_1",
        guildId: "guild_1",
        author: { ...author, bot: false },
        content: "hello server",
        mentions: { users: { has: vi.fn().mockReturnValue(true) } },
        id,
        react: vi.fn().mockResolvedValue(undefined),
      }) as any;
    const guildConnection = createConnection({
      guilds: { guild_1: { channels: ["channel_1"], requireMention: false } },
    });

    // An approved DM and an open DM are both a conversation with the author.
    await (service as any).handleDirectMessage({} as any, createConnection(), {
      channel: { isDMBased: () => true, sendTyping: vi.fn(), send: vi.fn() },
      channelId: "dm_1",
      author,
      content: "hello dm",
      id: "msg_dm_approved",
      react: vi.fn().mockResolvedValue(undefined),
    } as any);
    await (service as any).handleDirectMessage({} as any, createConnection({ inboundDmPolicy: "open" }), {
      channel: { isDMBased: () => true, sendTyping: vi.fn() },
      channelId: "dm_2",
      author: { id: "user_2", username: "open-user" },
      content: "hello open dm",
      id: "msg_dm_open",
      react: vi.fn().mockResolvedValue(undefined),
    } as any);
    // A server channel is a group, titled after the channel when Discord names it.
    await (service as any).tryHandleMessageForConnection(
      {} as any,
      guildConnection,
      buildGuildMessage("msg_g1", "general"),
    );
    await (service as any).tryHandleMessageForConnection({} as any, guildConnection, buildGuildMessage("msg_g2"));

    expect(
      onInboundMessage.mock.calls.map(([input]) => [(input as any).sourceMessageId, (input as any).conversation]),
    ).toEqual([
      ["msg_dm_approved", { kind: "direct", counterpartActorId: "user_1", title: "Goat Person" }],
      ["msg_dm_open", { kind: "direct", counterpartActorId: "user_2", title: "open-user" }],
      ["msg_g1", { kind: "group", title: "#general" }],
      ["msg_g2", { kind: "group" }],
    ]);
  });

  it("tells the durable command owner whether a Discord slash command came from a DM or a server channel", async () => {
    const acceptSlashCommand = vi.fn(async () => ({ inboundEventId: "inbound-interaction-1" }));
    const service = createService({
      findApprovedPairing: () => createPairingRecord({ status: "approved" }),
      touchPairing: vi.fn(),
      acceptSlashCommand,
      awaitSlashCommandResult: vi.fn(async () => "ok"),
    });
    const user = { id: "user_1", username: "goat-user", displayName: "Goat User", globalName: "Goat Person" };
    const buildInteraction = (id: string, channel: Record<string, unknown>, guildId?: string) =>
      ({
        inGuild: () => Boolean(guildId),
        guildId,
        channelId: guildId ? "channel_1" : "dm_1",
        channel,
        user,
        commandName: "status",
        id,
        options: { getString: vi.fn(() => null), getSubcommand: vi.fn(() => null) },
        deferReply: vi.fn(async () => undefined),
        editReply: vi.fn(async () => undefined),
        deferred: false,
        replied: false,
      }) as any;

    await (service as any).handleDirectCommand(
      {} as any,
      createConnection(),
      buildInteraction("interaction_dm", { isDMBased: () => true }),
    );
    await (service as any).tryHandleInteractionForConnection(
      {} as any,
      createConnection({ guilds: { guild_1: { channels: ["channel_1"] } } }),
      buildInteraction(
        "interaction_guild",
        { isDMBased: () => false, isThread: () => false, name: "general" },
        "guild_1",
      ),
    );

    expect(
      acceptSlashCommand.mock.calls.map(([input]) => [(input as any).sourceCommandId, (input as any).conversation]),
    ).toEqual([
      ["interaction_dm", { kind: "direct", counterpartActorId: "user_1", title: "Goat Person" }],
      ["interaction_guild", { kind: "group", title: "#general" }],
    ]);
  });

  it("ignores Discord DMs when inbound DM policy is disabled", async () => {
    const onInboundMessage = vi.fn(async () => undefined);
    const ensurePendingPairing = vi.fn();
    const service = createService({
      ensurePendingPairing,
      onInboundMessage,
    });

    const message = {
      channel: {
        isDMBased: () => true,
        sendTyping: vi.fn().mockResolvedValue(undefined),
        send: vi.fn().mockResolvedValue(undefined),
      },
      channelId: "dm_1",
      author: {
        id: "user_1",
        username: "goat-user",
      },
      content: "blocked dm",
      id: "msg_dm_disabled",
      react: vi.fn().mockResolvedValue(undefined),
    } as any;

    const handled = await (service as any).handleDirectMessage(
      {} as any,
      createConnection({ inboundDmPolicy: "disabled" }),
      message,
    );

    expect(handled).toBe(false);
    expect(onInboundMessage).not.toHaveBeenCalled();
    expect(ensurePendingPairing).not.toHaveBeenCalled();
    expect(message.react).not.toHaveBeenCalled();
    expect(message.channel.send).not.toHaveBeenCalled();
  });

  it("creates a pending pairing for Discord DMs when pairing is required", async () => {
    const ensurePendingPairing = vi.fn(() => createPairingRecord());
    const service = createService({
      ensurePendingPairing,
    });

    const react = vi.fn().mockResolvedValue(undefined);
    const send = vi.fn().mockResolvedValue(undefined);
    const message = {
      channel: {
        isDMBased: () => true,
        send,
      },
      channelId: "dm_1",
      author: {
        id: "user_1",
        username: "goat-user",
        displayName: "Goat User",
        globalName: "Goat User",
      },
      content: "needs approval",
      id: "msg_dm_pending",
      react,
    } as any;

    const handled = await (service as any).handleDirectMessage({} as any, createConnection(), message);

    expect(handled).toBe(true);
    expect(ensurePendingPairing).toHaveBeenCalledWith("11111111-1111-1111-1111-111111111111", "user_1", "Goat User");
    expect(react).toHaveBeenCalledWith("👀");
    expect(send).toHaveBeenCalledWith(
      "GoatCitadel pairing required. Ask the operator to approve code `ABC123` for Discord Primary.",
    );
  });

  describe("the person who made the bot (ownerActorIds on the allowlist)", () => {
    const BOT_ID = "1234567890";
    // What the setup page saves: the maker is an owner and on the sender allowlist, on an allowlist-mode connection.
    const MAKER = { inboundAccessMode: "allowlist", allowedSenders: ["333"], ownerActorIds: ["333"] };
    const dmFrom = (authorId: string, id = "msg_dm_owner") =>
      ({
        channel: { isDMBased: () => true, sendTyping: vi.fn().mockResolvedValue(undefined), send: vi.fn() },
        channelId: "dm_1",
        author: { id: authorId, username: "goat-user", displayName: "Goat User", globalName: "Goat User" },
        content: "hello from dm",
        id,
        react: vi.fn().mockResolvedValue(undefined),
      }) as any;
    const channelMessageFrom = (authorId: string, mentioned: boolean, id = "msg_channel") =>
      ({
        inGuild: () => true,
        channel: { isDMBased: () => false, isThread: () => false, sendTyping: vi.fn(), name: "general" },
        channelId: "channel_1",
        guildId: "guild_1",
        author: { id: authorId, bot: false, username: "goat-user", displayName: "Goat User", globalName: "Goat User" },
        content: mentioned ? `<@${BOT_ID}> hello there` : "hello there",
        mentions: { users: { has: vi.fn().mockReturnValue(mentioned) } },
        id,
        react: vi.fn().mockResolvedValue(undefined),
      }) as any;
    // The setup page saves a default server and channel and no explicit server rules.
    const defaultChannelConnection = (config: Record<string, unknown> = {}) =>
      createConnection({ guilds: undefined, defaultGuildId: "guild_1", defaultChannelId: "channel_1", ...config });
    const runtime = { connectedBotId: BOT_ID } as any;

    it("accepts a DM from someone in ownerActorIds and on the allowlist without pairing", async () => {
      const onInboundMessage = vi.fn(async () => undefined);
      const findApprovedPairing = vi.fn(() => undefined);
      const ensurePendingPairing = vi.fn();
      const touchPairing = vi.fn();
      const service = createService({ findApprovedPairing, ensurePendingPairing, touchPairing, onInboundMessage });
      const message = dmFrom("333");

      const handled = await (service as any).handleDirectMessage(
        {} as any,
        createConnection({ inboundDmPolicy: "pairing", ...MAKER }),
        message,
      );

      expect(handled).toBe(true);
      expect(onInboundMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          connectionId: "11111111-1111-1111-1111-111111111111",
          target: "dm_1",
          actorId: "333",
          content: "hello from dm",
          sourceMessageId: "msg_dm_owner",
          conversation: { kind: "direct", counterpartActorId: "333", title: "Goat User" },
          metadata: expect.objectContaining({ dm: true, runtimeMode: "gateway" }),
        }),
      );
      // No pairing record is written or touched, and no pairing reply is sent.
      expect(ensurePendingPairing).not.toHaveBeenCalled();
      expect(touchPairing).not.toHaveBeenCalled();
      expect(message.channel.send).not.toHaveBeenCalled();
      expect(message.react).toHaveBeenCalledWith("👀");
    });

    it("still asks anyone else to pair", async () => {
      const onInboundMessage = vi.fn(async () => undefined);
      const ensurePendingPairing = vi.fn(() => createPairingRecord({ userId: "444" }));
      const service = createService({ ensurePendingPairing, onInboundMessage });
      const message = dmFrom("444");

      const handled = await (service as any).handleDirectMessage(
        {} as any,
        createConnection({ inboundDmPolicy: "pairing", ...MAKER }),
        message,
      );

      expect(handled).toBe(true);
      expect(onInboundMessage).not.toHaveBeenCalled();
      expect(ensurePendingPairing).toHaveBeenCalledWith("11111111-1111-1111-1111-111111111111", "444", "Goat User");
      expect(message.channel.send).toHaveBeenCalledWith(
        "GoatCitadel pairing required. Ask the operator to approve code `ABC123` for Discord Primary.",
      );
    });

    it("matches the id the way the setup page saved it, not by its spelling", async () => {
      const onInboundMessage = vi.fn(async () => undefined);
      const ensurePendingPairing = vi.fn();
      const service = createService({ ensurePendingPairing, onInboundMessage });

      const handled = await (service as any).handleDirectMessage(
        {} as any,
        createConnection({ ...MAKER, ownerActorIds: [" 333 "], allowedSenders: [" 333 "] }),
        dmFrom("333"),
      );

      expect(handled).toBe(true);
      expect(onInboundMessage).toHaveBeenCalledTimes(1);
      expect(ensurePendingPairing).not.toHaveBeenCalled();
    });

    it("keeps ignoring DMs when they are turned off, even from the person who made the bot", async () => {
      const onInboundMessage = vi.fn(async () => undefined);
      const ensurePendingPairing = vi.fn();
      const service = createService({ ensurePendingPairing, onInboundMessage });
      const message = dmFrom("333");

      const handled = await (service as any).handleDirectMessage(
        {} as any,
        createConnection({ inboundDmPolicy: "disabled", ...MAKER }),
        message,
      );

      expect(handled).toBe(false);
      expect(onInboundMessage).not.toHaveBeenCalled();
      expect(ensurePendingPairing).not.toHaveBeenCalled();
      expect(message.channel.send).not.toHaveBeenCalled();
    });

    it("asks everyone to pair when the connection names nobody", async () => {
      const ensurePendingPairing = vi.fn(() => createPairingRecord({ userId: "333" }));
      const onInboundMessage = vi.fn(async () => undefined);
      const service = createService({ ensurePendingPairing, onInboundMessage });

      // Being on the allowlist alone does not skip pairing: the connection has to name them as an owner too.
      const configs = [
        {},
        { inboundAccessMode: "allowlist", allowedSenders: ["333"] },
        { ...MAKER, ownerActorIds: [] },
        { ...MAKER, ownerActorIds: "333" },
      ];
      for (const config of configs) {
        await (service as any).handleDirectMessage({} as any, createConnection(config), dmFrom("333"));
      }

      expect(ensurePendingPairing).toHaveBeenCalledTimes(configs.length);
      expect(onInboundMessage).not.toHaveBeenCalled();
    });

    it("still asks someone marked as an owner, but not on the allowlist, to pair", async () => {
      const onInboundMessage = vi.fn(async () => undefined);
      const ensurePendingPairing = vi.fn(() => createPairingRecord({ userId: "333" }));
      const touchPairing = vi.fn();
      const service = createService({ ensurePendingPairing, touchPairing, onInboundMessage });
      // The "This is you" mark on its own saves ownerActorIds and nothing else.
      const marked = createConnection({ ownerActorIds: ["333"] });
      const markedOnAllowlistOfOthers = createConnection({
        inboundAccessMode: "allowlist",
        allowedSenders: ["555"],
        ownerActorIds: ["333"],
      });

      for (const connection of [marked, markedOnAllowlistOfOthers]) {
        const message = dmFrom("333");
        await expect((service as any).handleDirectMessage({} as any, connection, message)).resolves.toBe(true);
        expect(message.channel.send).toHaveBeenCalledWith(
          "GoatCitadel pairing required. Ask the operator to approve code `ABC123` for Discord Primary.",
        );
      }

      expect(ensurePendingPairing).toHaveBeenCalledTimes(2);
      expect(onInboundMessage).not.toHaveBeenCalled();
      expect(touchPairing).not.toHaveBeenCalled();
    });

    it("asks the person who made the bot to pair again once they are taken off the allowlist", async () => {
      const onInboundMessage = vi.fn(async () => undefined);
      const ensurePendingPairing = vi.fn(() => createPairingRecord({ userId: "333" }));
      const service = createService({ ensurePendingPairing, onInboundMessage });

      await (service as any).handleDirectMessage({} as any, createConnection({ ...MAKER }), dmFrom("333", "msg_in"));
      expect(onInboundMessage).toHaveBeenCalledTimes(1);
      expect(ensurePendingPairing).not.toHaveBeenCalled();

      // Still an owner, no longer allowed: the next DM asks for pairing.
      for (const allowedSenders of [["555"], []]) {
        const message = dmFrom("333", "msg_out");
        await (service as any).handleDirectMessage({} as any, createConnection({ ...MAKER, allowedSenders }), message);
        expect(message.channel.send).toHaveBeenCalledWith(expect.stringContaining("GoatCitadel pairing required"));
      }
      expect(onInboundMessage).toHaveBeenCalledTimes(1);
      expect(ensurePendingPairing).toHaveBeenCalledTimes(2);
    });

    it("treats the person who made the bot as today when the connection is not in allowlist mode", async () => {
      const onInboundMessage = vi.fn(async () => undefined);
      const ensurePendingPairing = vi.fn(() => createPairingRecord({ userId: "333" }));
      const service = createService({ ensurePendingPairing, onInboundMessage });

      const modes: Array<string | undefined> = [undefined, "open_legacy", "carrier-pigeon"];
      for (const inboundAccessMode of modes) {
        const connection = defaultChannelConnection({ ...MAKER, inboundAccessMode });
        const message = dmFrom("333");
        await (service as any).handleDirectMessage({} as any, connection, message);
        expect(message.channel.send).toHaveBeenCalledWith(expect.stringContaining("GoatCitadel pairing required"));
        // The default channel is not narrowed either: someone else who mentions the bot is still answered.
        await expect(
          (service as any).tryHandleMessageForConnection(
            runtime,
            connection,
            channelMessageFrom("444", true, `msg_${inboundAccessMode}`),
          ),
        ).resolves.toBe(true);
      }

      expect(ensurePendingPairing).toHaveBeenCalledTimes(modes.length);
      expect(onInboundMessage).toHaveBeenCalledTimes(modes.length);
    });

    it("accepts a DM slash command from someone in ownerActorIds and on the allowlist without pairing", async () => {
      const acceptSlashCommand = vi.fn().mockResolvedValue({ inboundEventId: "inbound-dm-owner" });
      const ensurePendingPairing = vi.fn();
      const touchPairing = vi.fn();
      const service = createService({
        ensurePendingPairing,
        touchPairing,
        acceptSlashCommand,
        awaitSlashCommandResult: vi.fn().mockResolvedValue("ok"),
      });
      const buildInteraction = (userId: string) =>
        ({
          channel: { isDMBased: () => true },
          channelId: "dm_1",
          user: { id: userId, username: "goat-user", displayName: "Goat User", globalName: "Goat User" },
          commandName: "status",
          id: `interaction_${userId}`,
          options: { getString: vi.fn(() => null), getSubcommand: vi.fn(() => null) },
          deferReply: vi.fn().mockResolvedValue(undefined),
          editReply: vi.fn().mockResolvedValue(undefined),
          reply: vi.fn().mockResolvedValue(undefined),
          deferred: false,
          replied: false,
        }) as any;
      const connection = createConnection({ ...MAKER });
      ensurePendingPairing.mockReturnValue(createPairingRecord({ userId: "444" }));

      await expect((service as any).handleDirectCommand({} as any, connection, buildInteraction("333"))).resolves.toBe(
        true,
      );
      expect(acceptSlashCommand).toHaveBeenCalledWith(expect.objectContaining({ actorId: "333", target: "dm_1" }));
      expect(ensurePendingPairing).not.toHaveBeenCalled();
      expect(touchPairing).not.toHaveBeenCalled();

      acceptSlashCommand.mockClear();
      await expect((service as any).handleDirectCommand({} as any, connection, buildInteraction("444"))).resolves.toBe(
        true,
      );
      expect(acceptSlashCommand).not.toHaveBeenCalled();
      expect(ensurePendingPairing).toHaveBeenCalledWith("11111111-1111-1111-1111-111111111111", "444", "Goat User");

      // Someone marked as an owner but not allowed, or allowed in a connection that is not in allowlist mode, still pairs.
      ensurePendingPairing.mockClear();
      for (const config of [
        { ownerActorIds: ["333"] },
        { ...MAKER, allowedSenders: ["555"] },
        { ...MAKER, inboundAccessMode: "open_legacy" },
      ]) {
        acceptSlashCommand.mockClear();
        await expect(
          (service as any).handleDirectCommand({} as any, createConnection(config), buildInteraction("333")),
        ).resolves.toBe(true);
        expect(acceptSlashCommand).not.toHaveBeenCalled();
      }
      expect(ensurePendingPairing).toHaveBeenCalledTimes(3);
    });

    it("answers only the allowlisted maker in the default channel when they mention the bot", async () => {
      const onInboundMessage = vi.fn(async () => undefined);
      const service = createService({ onInboundMessage });
      const connection = defaultChannelConnection({ ...MAKER });

      await expect(
        (service as any).tryHandleMessageForConnection(runtime, connection, channelMessageFrom("333", true, "msg_a")),
      ).resolves.toBe(true);
      expect(onInboundMessage).toHaveBeenCalledTimes(1);
      expect(onInboundMessage).toHaveBeenCalledWith(
        expect.objectContaining({ actorId: "333", target: "channel_1", content: "hello there" }),
      );

      // Someone else mentioning the bot there is ignored.
      await expect(
        (service as any).tryHandleMessageForConnection(runtime, connection, channelMessageFrom("444", true, "msg_b")),
      ).resolves.toBe(false);
      // The person who made the bot, without a mention, is ignored too.
      await expect(
        (service as any).tryHandleMessageForConnection(runtime, connection, channelMessageFrom("333", false, "msg_c")),
      ).resolves.toBe(false);
      expect(onInboundMessage).toHaveBeenCalledTimes(1);
    });

    it.each([
      { label: "nonempty allowlist", allowedSenders: ["333"], makerAllowed: true },
      { label: "explicitly empty allowlist", allowedSenders: [], makerAllowed: false },
    ])("filters default-channel slash commands with a $label", async ({ allowedSenders, makerAllowed }) => {
      const acceptSlashCommand = vi.fn(async () => ({ inboundEventId: "inbound-interaction-owner" }));
      const service = createService({ acceptSlashCommand, awaitSlashCommandResult: vi.fn(async () => "ok") });
      const buildInteraction = (userId: string) =>
        ({
          inGuild: () => true,
          guildId: "guild_1",
          channelId: "channel_1",
          channel: { isDMBased: () => false, isThread: () => false, name: "general" },
          user: { id: userId, username: "goat-user", displayName: "Goat User", globalName: "Goat User" },
          commandName: "status",
          id: `interaction_${userId}`,
          options: { getString: vi.fn(() => null), getSubcommand: vi.fn(() => null) },
          deferReply: vi.fn(async () => undefined),
          editReply: vi.fn(async () => undefined),
          deferred: false,
          replied: false,
        }) as any;
      const connection = defaultChannelConnection({ ...MAKER, allowedSenders });

      await expect(
        (service as any).tryHandleInteractionForConnection(runtime, connection, buildInteraction("444")),
      ).resolves.toBe(false);
      expect(acceptSlashCommand).not.toHaveBeenCalled();
      await expect(
        (service as any).tryHandleInteractionForConnection(runtime, connection, buildInteraction("333")),
      ).resolves.toBe(makerAllowed);
      expect(acceptSlashCommand).toHaveBeenCalledTimes(makerAllowed ? 1 : 0);
    });

    it("denies a default-channel mention with an explicitly empty allowlist", async () => {
      const onInboundMessage = vi.fn(async () => undefined);
      const service = createService({ onInboundMessage });

      for (const allowedSenders of [[], undefined, [" "]]) {
        const connection = defaultChannelConnection({ ...MAKER, allowedSenders });
        await expect(
          (service as any).tryHandleMessageForConnection(runtime, connection, channelMessageFrom("444", true)),
        ).resolves.toBe(false);
      }
      expect(onInboundMessage).not.toHaveBeenCalled();
    });

    it("keeps the open default-channel rule when allowlist mode is unset", async () => {
      const onInboundMessage = vi.fn(async () => undefined);
      const service = createService({ onInboundMessage });

      const configs = [{}, { ownerActorIds: [] }, { allowedSenders: [], ownerActorIds: ["333"] }];
      for (const config of configs) {
        const connection = defaultChannelConnection(config);
        // Anyone who mentions the bot in the default channel is answered, and a message with no mention is not.
        await expect(
          (service as any).tryHandleMessageForConnection(
            runtime,
            connection,
            channelMessageFrom("444", true, "msg_mention"),
          ),
        ).resolves.toBe(true);
        await expect(
          (service as any).tryHandleMessageForConnection(
            runtime,
            connection,
            channelMessageFrom("444", false, "msg_plain"),
          ),
        ).resolves.toBe(false);
        const rule = __discordRuntimeServiceInternals.resolveDiscordGuildRule(connection.config, "guild_1");
        expect(rule).toEqual({ requireMention: true, channels: ["channel_1"] });
        expect(rule).not.toHaveProperty("users");
      }
      expect(onInboundMessage).toHaveBeenCalledTimes(configs.length);
    });

    it("does not narrow the default channel for an owner mark alone, with no allowlist", async () => {
      const onInboundMessage = vi.fn(async () => undefined);
      const service = createService({ onInboundMessage });
      // The "This is you" mark alone.
      const connection = defaultChannelConnection({ ownerActorIds: ["333"] });

      for (const authorId of ["333", "444"]) {
        await expect(
          (service as any).tryHandleMessageForConnection(
            runtime,
            connection,
            channelMessageFrom(authorId, true, `msg_${authorId}`),
          ),
        ).resolves.toBe(true);
      }
      const rule = __discordRuntimeServiceInternals.resolveDiscordGuildRule(connection.config, "guild_1");
      expect(rule).toEqual({ requireMention: true, channels: ["channel_1"] });
      expect(rule).not.toHaveProperty("users");
      expect(onInboundMessage).toHaveBeenCalledTimes(2);
    });

    it("narrows the default channel to the allowlist, whoever is marked as an owner", async () => {
      const onInboundMessage = vi.fn(async () => undefined);
      const service = createService({ onInboundMessage });
      const connection = defaultChannelConnection({
        inboundAccessMode: "allowlist",
        allowedSenders: ["555"],
        ownerActorIds: ["333"],
      });

      for (const authorId of ["333", "444"]) {
        await expect(
          (service as any).tryHandleMessageForConnection(
            runtime,
            connection,
            channelMessageFrom(authorId, true, `msg_${authorId}`),
          ),
        ).resolves.toBe(false);
      }
      await expect(
        (service as any).tryHandleMessageForConnection(runtime, connection, channelMessageFrom("555", true, "msg_555")),
      ).resolves.toBe(true);
      expect(onInboundMessage).toHaveBeenCalledTimes(1);
      expect(onInboundMessage).toHaveBeenCalledWith(expect.objectContaining({ actorId: "555" }));
    });

    it("narrows the default channel to every allowlisted sender, read the way the allowlist reads them", () => {
      const connection = defaultChannelConnection({
        inboundAccessMode: "allowlist",
        allowedSenders: [" 444 ", "555", "555", ""],
        ownerActorIds: ["333", "444"],
      });

      expect(__discordRuntimeServiceInternals.resolveDiscordGuildRule(connection.config, "guild_1")).toEqual({
        requireMention: true,
        users: ["444", "555"],
        channels: ["channel_1"],
      });
    });

    it("keeps the default channel to the allowlist after the 'This is you' mark is cleared", async () => {
      const onInboundMessage = vi.fn(async () => undefined);
      const ensurePendingPairing = vi.fn(() => createPairingRecord({ userId: "333" }));
      const service = createService({ ensurePendingPairing, onInboundMessage });
      // Clearing the mark on the channel page writes ownerActorIds: [] and leaves the allowlist as setup saved it.
      const connection = defaultChannelConnection({ ...MAKER, ownerActorIds: [] });

      await expect(
        (service as any).tryHandleMessageForConnection(runtime, connection, channelMessageFrom("444", true, "msg_b")),
      ).resolves.toBe(false);
      await expect(
        (service as any).tryHandleMessageForConnection(runtime, connection, channelMessageFrom("333", true, "msg_a")),
      ).resolves.toBe(true);
      expect(onInboundMessage).toHaveBeenCalledTimes(1);
      expect(onInboundMessage).toHaveBeenCalledWith(expect.objectContaining({ actorId: "333", target: "channel_1" }));
      expect(__discordRuntimeServiceInternals.resolveDiscordGuildRule(connection.config, "guild_1")).toEqual({
        requireMention: true,
        users: ["333"],
        channels: ["channel_1"],
      });

      // The mark only decides whether the maker skips pairing in direct messages: without it they are asked to pair.
      const message = dmFrom("333", "msg_dm_unmarked");
      await expect((service as any).handleDirectMessage({} as any, connection, message)).resolves.toBe(true);
      expect(message.channel.send).toHaveBeenCalledWith(expect.stringContaining("GoatCitadel pairing required"));
      expect(ensurePendingPairing).toHaveBeenCalledTimes(1);
      expect(onInboundMessage).toHaveBeenCalledTimes(1);
    });

    it.each([
      { label: "nonempty allowlist", allowedSenders: ["333"] },
      { label: "explicitly empty allowlist", allowedSenders: [] },
    ])("leaves a saved server rule as it is with a $label", async ({ allowedSenders }) => {
      const onInboundMessage = vi.fn(async () => undefined);
      const service = createService({ onInboundMessage });
      // The default server also has its own rule: that rule decides, and ownerActorIds adds nothing to it.
      const connection = defaultChannelConnection({
        ...MAKER,
        allowedSenders,
        guilds: { guild_1: { requireMention: true, channels: ["channel_1"] } },
      });

      await expect(
        (service as any).tryHandleMessageForConnection(runtime, connection, channelMessageFrom("444", true)),
      ).resolves.toBe(true);
      expect(__discordRuntimeServiceInternals.resolveDiscordGuildRule(connection.config, "guild_1")).toEqual({
        requireMention: true,
        channels: ["channel_1"],
      });
    });
  });

  it("routes approved Discord DM slash commands and touches the pairing", async () => {
    const acceptSlashCommand = vi.fn().mockResolvedValue({ inboundEventId: "inbound-dm-1" });
    const awaitSlashCommandResult = vi.fn().mockResolvedValue("Mode set to gpt-5.4.");
    const touchPairing = vi.fn();
    const service = createService({
      findApprovedPairing: () =>
        createPairingRecord({
          status: "approved",
        }),
      touchPairing,
      acceptSlashCommand,
      awaitSlashCommandResult,
    });

    const deferReply = vi.fn().mockResolvedValue(undefined);
    const editReply = vi.fn().mockResolvedValue(undefined);
    const interaction = {
      channel: {
        isDMBased: () => true,
      },
      channelId: "dm_1",
      user: {
        id: "user_1",
        username: "goat-user",
        displayName: "Goat User",
        globalName: "Goat User",
      },
      commandName: "model",
      id: "interaction_dm_1",
      options: {
        getString: vi.fn((name: string) => (name === "model" ? "gpt-5.4" : null)),
      },
      deferReply,
      editReply,
      deferred: false,
      replied: false,
    } as any;

    const handled = await (service as any).handleDirectCommand({} as any, createConnection(), interaction);

    expect(handled).toBe(true);
    expect(touchPairing).toHaveBeenCalledWith("pairing_1");
    expect(deferReply).toHaveBeenCalledWith({ ephemeral: false });
    expect(acceptSlashCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: "user_1",
        target: "dm_1",
        commandText: "/model gpt-5.4",
        metadata: expect.objectContaining({
          dm: true,
          interaction: true,
        }),
      }),
    );
    expect(awaitSlashCommandResult).toHaveBeenCalledWith("inbound-dm-1");
    expect(editReply).toHaveBeenCalledWith({ content: "Mode set to gpt-5.4." });
  });

  it("normalizes Discord approval slash commands as remote action tokens", async () => {
    const acceptSlashCommand = vi.fn().mockResolvedValue({ inboundEventId: "inbound-approval-1" });
    const service = createService({
      findApprovedPairing: () => createPairingRecord({ status: "approved" }),
      acceptSlashCommand,
      awaitSlashCommandResult: vi.fn().mockResolvedValue("Approved approval-1."),
    });

    const interaction = {
      channel: {
        isDMBased: () => true,
      },
      channelId: "dm_1",
      user: {
        id: "user_1",
        username: "goat-user",
      },
      commandName: "approve",
      id: "interaction_approval_1",
      options: {
        getString: vi.fn((name: string) => (name === "action_token" ? "grat_secret" : null)),
      },
      deferReply: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
      deferred: false,
      replied: false,
    } as any;

    await (service as any).handleDirectCommand({} as any, createConnection(), interaction);

    expect(acceptSlashCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        commandText: "/approve grat_secret",
      }),
    );
  });

  it("normalizes Discord run details slash commands", async () => {
    const acceptSlashCommand = vi.fn().mockResolvedValue({ inboundEventId: "inbound-run-details-1" });
    const service = createService({
      findApprovedPairing: () => createPairingRecord({ status: "approved" }),
      acceptSlashCommand,
      awaitSlashCommandResult: vi.fn().mockResolvedValue("Run details."),
    });

    const interaction = {
      channel: {
        isDMBased: () => true,
      },
      channelId: "dm_1",
      user: {
        id: "user_1",
        username: "goat-user",
      },
      commandName: "run",
      id: "interaction_run_details_1",
      options: {
        getSubcommand: vi.fn(() => "details"),
        getString: vi.fn((name: string) => (name === "run_id" ? "durable-run-1" : null)),
      },
      deferReply: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
      deferred: false,
      replied: false,
    } as any;

    await (service as any).handleDirectCommand({} as any, createConnection(), interaction);

    expect(acceptSlashCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        commandText: "/run details durable-run-1",
      }),
    );
  });

  it("creates a pending pairing for deferred Discord DM slash commands", async () => {
    const ensurePendingPairing = vi.fn(() => createPairingRecord());
    const service = createService({
      ensurePendingPairing,
    });

    const reply = vi.fn().mockResolvedValue(undefined);
    const editReply = vi.fn().mockResolvedValue(undefined);
    const interaction = {
      channel: {
        isDMBased: () => true,
      },
      channelId: "dm_1",
      user: {
        id: "user_1",
        username: "goat-user",
        displayName: "Goat User",
        globalName: "Goat User",
      },
      commandName: "model",
      id: "interaction_dm_pending",
      options: {
        getString: vi.fn((name: string) => (name === "model" ? "gpt-5.4" : null)),
      },
      reply,
      editReply,
      deferred: true,
      replied: false,
    } as any;

    const handled = await (service as any).handleDirectCommand({} as any, createConnection(), interaction);

    expect(handled).toBe(true);
    expect(ensurePendingPairing).toHaveBeenCalledWith("11111111-1111-1111-1111-111111111111", "user_1", "Goat User");
    expect(reply).not.toHaveBeenCalled();
    expect(editReply).toHaveBeenCalledWith({
      content: "GoatCitadel pairing required. Ask the operator to approve code `ABC123` for Discord Primary.",
    });
  });

  it("ignores Discord DM slash commands when inbound DM policy is disabled", async () => {
    const acceptSlashCommand = vi.fn().mockResolvedValue({ inboundEventId: "should-not-run" });
    const service = createService({
      acceptSlashCommand,
    });

    const interaction = {
      channel: {
        isDMBased: () => true,
      },
      channelId: "dm_1",
      user: {
        id: "user_1",
        username: "goat-user",
      },
      commandName: "model",
      id: "interaction_dm_disabled",
      options: {
        getString: vi.fn((name: string) => (name === "model" ? "gpt-5.4" : null)),
      },
      reply: vi.fn().mockResolvedValue(undefined),
      editReply: vi.fn().mockResolvedValue(undefined),
      deferred: false,
      replied: false,
    } as any;

    const handled = await (service as any).handleDirectCommand(
      {} as any,
      createConnection({ inboundDmPolicy: "disabled" }),
      interaction,
    );

    expect(handled).toBe(false);
    expect(acceptSlashCommand).not.toHaveBeenCalled();
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(interaction.editReply).not.toHaveBeenCalled();
  });

  function createVoiceAttachments(overrides: Record<string, unknown> = {}) {
    const attachment = {
      id: "222333444555",
      url: "https://cdn.discordapp.com/attachments/dm_1/222333444555/voice-message.ogg?ex=1",
      contentType: "audio/ogg",
      size: 2048,
      ...overrides,
    };
    return new Map([[attachment.id, attachment]]);
  }

  it("routes an approved Discord DM voice message with its audio attachment reference", async () => {
    const onInboundMessage = vi.fn(async () => undefined);
    const service = createService({
      findApprovedPairing: () => createPairingRecord({ status: "approved" }),
      touchPairing: vi.fn(),
      onInboundMessage,
    });
    const message = {
      channel: { isDMBased: () => true, send: vi.fn() },
      channelId: "dm_1",
      author: { id: "user_1", username: "goat-user" },
      content: "",
      attachments: createVoiceAttachments(),
      flags: { has: () => true },
      id: "msg_dm_voice",
      react: vi.fn().mockResolvedValue(undefined),
    } as any;

    const handled = await (service as any).handleDirectMessage({} as any, createConnection(), message);

    expect(handled).toBe(true);
    expect(onInboundMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: "user_1",
        content: "",
        sourceMessageId: "msg_dm_voice",
        voiceAttachment: {
          attachmentId: "222333444555",
          url: "https://cdn.discordapp.com/attachments/dm_1/222333444555/voice-message.ogg?ex=1",
          mimeType: "audio/ogg",
        },
      }),
    );
  });

  it("routes a Discord photo with no text as a file, not as voice", async () => {
    const onInboundMessage = vi.fn(async () => undefined);
    const service = createService({
      findApprovedPairing: () => createPairingRecord({ status: "approved" }),
      touchPairing: vi.fn(),
      onInboundMessage,
    });
    const url = "https://cdn.discordapp.com/attachments/1/222333444555/cat.png";
    const message = {
      channel: { isDMBased: () => true, send: vi.fn() },
      channelId: "dm_1",
      author: { id: "user_1", username: "goat-user" },
      content: "",
      attachments: new Map([["a", { id: "222333444555", url, name: "cat.png", contentType: "image/png" }]]),
      id: "msg_dm_photo",
      react: vi.fn().mockResolvedValue(undefined),
    } as any;
    expect(await (service as any).handleDirectMessage({} as any, createConnection(), message)).toBe(true);
    const sent = (onInboundMessage.mock.calls as unknown[][])[0]![0];
    expect(sent).toMatchObject({
      files: [{ attachmentId: "222333444555", url, fileName: "cat.png", mimeType: "image/png" }],
    });
    expect(sent).not.toHaveProperty("voiceAttachment");
  });

  it("keeps the pairing gate for Discord DM voice messages from unpaired users", async () => {
    const onInboundMessage = vi.fn(async () => undefined);
    const ensurePendingPairing = vi.fn(() => createPairingRecord());
    const service = createService({ ensurePendingPairing, onInboundMessage });
    const send = vi.fn().mockResolvedValue(undefined);
    const message = {
      channel: { isDMBased: () => true, send },
      channelId: "dm_1",
      author: { id: "user_1", username: "goat-user" },
      content: "",
      attachments: createVoiceAttachments(),
      id: "msg_dm_voice_unpaired",
      react: vi.fn().mockResolvedValue(undefined),
    } as any;

    const handled = await (service as any).handleDirectMessage({} as any, createConnection(), message);

    expect(handled).toBe(true);
    expect(onInboundMessage).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(expect.stringContaining("pairing required"));
  });

  it("routes allowlisted guild voice messages and keeps the guild allowlist gate", async () => {
    const onInboundMessage = vi.fn(async () => undefined);
    const service = createService({ onInboundMessage });
    const connection = createConnection({ guilds: { guild_1: { channels: ["channel_1"], requireMention: false } } });
    const buildMessage = (channelId: string, id: string) =>
      ({
        inGuild: () => true,
        channel: { isDMBased: () => false, isThread: () => false },
        channelId,
        guildId: "guild_1",
        author: { id: "user_1", bot: false, username: "goat-user" },
        content: "",
        attachments: createVoiceAttachments({
          url: "https://cdn.discordapp.com/attachments/channel_1/222333444555/voice-message.ogg",
        }),
        mentions: { users: { has: () => false } },
        id,
        react: vi.fn().mockResolvedValue(undefined),
      }) as any;

    const blocked = await (service as any).tryHandleMessageForConnection(
      { connectedBotId: "1234567890" },
      connection,
      buildMessage("channel_other", "msg_guild_voice_blocked"),
    );
    expect(blocked).toBe(false);
    expect(onInboundMessage).not.toHaveBeenCalled();

    const handled = await (service as any).tryHandleMessageForConnection(
      { connectedBotId: "1234567890" },
      connection,
      buildMessage("channel_1", "msg_guild_voice"),
    );
    expect(handled).toBe(true);
    expect(onInboundMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceMessageId: "msg_guild_voice",
        content: "",
        voiceAttachment: expect.objectContaining({ attachmentId: "222333444555", mimeType: "audio/ogg" }),
      }),
    );
  });

  it("drops voice-only messages before any pairing side effect unless the voice gate is on", async () => {
    const connection = createConnection();
    const listConnections = vi.fn(async () => [connection]);
    const findApprovedPairing = vi.fn(() => createPairingRecord({ status: "approved" }));
    const touchPairing = vi.fn();
    const ensurePendingPairing = vi.fn(() => createPairingRecord());
    const onInboundMessage = vi.fn(async () => true);
    const service = createService({
      listConnections,
      findApprovedPairing,
      touchPairing,
      ensurePendingPairing,
      onInboundMessage,
    });
    vi.spyOn(service as any, "updateStatusSnapshot").mockImplementation(() => undefined);
    const runtime = { connectionIds: new Set([connection.connectionId]) } as any;
    const buildMessage = (id: string) =>
      ({
        inGuild: () => false,
        channel: { isDMBased: () => true, send: vi.fn() },
        channelId: "dm_1",
        author: { id: "user_1", bot: false, username: "goat-user" },
        content: "",
        attachments: createVoiceAttachments(),
        id,
        react: vi.fn().mockResolvedValue(undefined),
      }) as any;

    // Gate unset (flag off by default): dropped exactly like any empty message.
    const offMessage = buildMessage("msg_voice_flag_off");
    await (service as any).handleMessage(runtime, offMessage);
    service.setVoiceInboundGate(async () => false);
    await (service as any).handleMessage(runtime, offMessage);
    service.setVoiceInboundGate(async () => {
      throw new Error("settings unavailable");
    });
    await (service as any).handleMessage(runtime, offMessage);
    expect(listConnections).not.toHaveBeenCalled();
    expect(findApprovedPairing).not.toHaveBeenCalled();
    expect(touchPairing).not.toHaveBeenCalled();
    expect(ensurePendingPairing).not.toHaveBeenCalled();
    expect(offMessage.react).not.toHaveBeenCalled();
    expect(onInboundMessage).not.toHaveBeenCalled();

    service.setVoiceInboundGate(async () => true);
    const onMessage = buildMessage("msg_voice_flag_on");
    await (service as any).handleMessage(runtime, onMessage);
    expect(touchPairing).toHaveBeenCalledWith("pairing_1");
    expect(onInboundMessage).toHaveBeenCalledWith(
      expect.objectContaining({ sourceMessageId: "msg_voice_flag_on", voiceAttachment: expect.any(Object) }),
    );
  });

  it("does not react to a voice message the inbound owner declined to accept", async () => {
    const onInboundMessage = vi.fn(async () => false);
    const service = createService({
      findApprovedPairing: () => createPairingRecord({ status: "approved" }),
      touchPairing: vi.fn(),
      onInboundMessage,
    });
    const react = vi.fn().mockResolvedValue(undefined);
    const message = {
      channel: { isDMBased: () => true, send: vi.fn() },
      channelId: "dm_1",
      author: { id: "user_1", username: "goat-user" },
      content: "",
      attachments: createVoiceAttachments(),
      id: "msg_dm_voice_declined",
      react,
    } as any;

    await (service as any).handleDirectMessage({} as any, createConnection(), message);

    expect(onInboundMessage).toHaveBeenCalledTimes(1);
    expect(react).not.toHaveBeenCalled();
  });

  it("only treats audio attachments as voice and still drops empty non-audio messages", () => {
    const { readDiscordVoiceAttachment } = __discordRuntimeServiceInternals;
    expect(readDiscordVoiceAttachment({ attachments: createVoiceAttachments() } as any)).toEqual(
      expect.objectContaining({ attachmentId: "222333444555" }),
    );
    expect(
      readDiscordVoiceAttachment({ attachments: createVoiceAttachments({ contentType: "image/png" }) } as any),
    ).toBeUndefined();
    expect(readDiscordVoiceAttachment({ attachments: new Map() } as any)).toBeUndefined();
    expect(readDiscordVoiceAttachment({} as any)).toBeUndefined();
  });

  it("returns unsupported typing when the Discord runtime is not ready", async () => {
    const service = createService();

    const typing = await service.sendTyping("11111111-1111-1111-1111-111111111111", "channel_1", 3_000);

    expect(typing).toEqual({
      channelKey: "discord",
      connectionId: "11111111-1111-1111-1111-111111111111",
      target: "channel_1",
      supported: false,
      status: "unsupported",
      reason: "Discord gateway runtime is not ready.",
    });
  });

  it("returns unsupported typing when the resolved Discord target cannot emit typing indicators", async () => {
    const service = createService();
    (service as any).runtimesByToken.set("token_1", {
      token: "token_1",
      client: {
        channels: {
          fetch: vi.fn().mockResolvedValue({ id: "channel_1" }),
        },
      },
      connectionIds: new Set(["11111111-1111-1111-1111-111111111111"]),
      guildIds: [],
      ready: true,
    });

    const typing = await service.sendTyping("11111111-1111-1111-1111-111111111111", "channel_1", 3_000);

    expect(typing).toEqual({
      channelKey: "discord",
      connectionId: "11111111-1111-1111-1111-111111111111",
      target: "channel_1",
      supported: false,
      status: "unsupported",
      reason: "The resolved Discord target does not support typing indicators.",
    });
  });

  it("throws when typing delivery is already aborted before Discord fetch begins", async () => {
    const service = createService();
    const fetch = vi.fn();
    (service as any).runtimesByToken.set("token_1", {
      token: "token_1",
      client: {
        channels: {
          fetch,
        },
      },
      connectionIds: new Set(["11111111-1111-1111-1111-111111111111"]),
      guildIds: [],
      ready: true,
    });

    await expect(
      service.sendTyping(
        "11111111-1111-1111-1111-111111111111",
        "channel_1",
        3_000,
        AbortSignal.abort(new Error("lease lost")),
      ),
    ).resolves.toMatchObject({
      connectionId: "11111111-1111-1111-1111-111111111111",
      target: "channel_1",
      supported: false,
      status: "unsupported",
      reason: "lease lost",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("re-checks abort state after Discord fetch and before sending typing", async () => {
    const service = createService();
    const controller = new AbortController();
    const sendTyping = vi.fn();
    (service as any).runtimesByToken.set("token_1", {
      token: "token_1",
      client: {
        channels: {
          fetch: vi.fn(async () => {
            controller.abort(new Error("lease lost"));
            return {
              id: "channel_1",
              sendTyping,
            };
          }),
        },
      },
      connectionIds: new Set(["11111111-1111-1111-1111-111111111111"]),
      guildIds: [],
      ready: true,
    });

    await expect(
      service.sendTyping("11111111-1111-1111-1111-111111111111", "channel_1", 3_000, controller.signal),
    ).resolves.toMatchObject({
      connectionId: "11111111-1111-1111-1111-111111111111",
      target: "channel_1",
      supported: false,
      status: "unsupported",
      reason: "lease lost",
    });
    expect(sendTyping).not.toHaveBeenCalled();
  });

  it("reconnects a managed runtime and refreshes the stored status snapshot", async () => {
    const service = createService();
    const destroy = vi.fn().mockResolvedValue(undefined);
    const runtime: any = {
      token: "token_1",
      client: {
        destroy,
      },
      connectionIds: new Set(["11111111-1111-1111-1111-111111111111"]),
      active: true,
      guildIds: ["guild_1"],
      ready: true,
      connectedBotTag: "GoatBot#1234",
      lastReadyAt: "2026-03-31T00:00:00.000Z",
      lastError: undefined,
    };
    (service as any).runtimesByToken.set("token_1", runtime);
    (service as any).updateStatusSnapshot(runtime);
    (service as any).loginRuntime = vi.fn(async (entry: typeof runtime) => {
      entry.ready = true;
      entry.lastError = undefined;
      (service as any).updateStatusSnapshot(entry);
    });

    const status = await service.reconnectConnection("11111111-1111-1111-1111-111111111111");

    expect(destroy).toHaveBeenCalledTimes(1);
    expect((service as any).loginRuntime).toHaveBeenCalledWith(runtime);
    expect(status).toMatchObject({
      connectionId: "11111111-1111-1111-1111-111111111111",
      ready: true,
      connectedBotTag: "GoatBot#1234",
      guildIds: ["guild_1"],
    });
    expect(status?.lastReconnectAt).toMatch(/^20/);
  });

  it("reconnects the existing client without duplicating Discord event handlers", async () => {
    const connection = createConnection({ botToken: "token-handlers", guilds: {} });
    const service = createService({ listConnections: () => [connection] });
    const runtime: any = (service as any).createManagedRuntime("token-handlers", [connection]);
    const destroy = vi.spyOn(runtime.client, "destroy").mockResolvedValue(undefined);
    const login = vi.spyOn(runtime.client, "login").mockResolvedValue("token-handlers");
    (service as any).runtimesByToken.set(runtime.token, runtime);
    (service as any).updateStatusSnapshot(runtime);
    const before = {
      clientReady: runtime.client.listenerCount("clientReady"),
      messageCreate: runtime.client.listenerCount("messageCreate"),
      interactionCreate: runtime.client.listenerCount("interactionCreate"),
    };

    await service.reconnectConnection(connection.connectionId);

    expect(destroy).toHaveBeenCalledTimes(1);
    expect(login).toHaveBeenCalledTimes(1);
    expect(before).toEqual({ clientReady: 1, messageCreate: 1, interactionCreate: 1 });
    expect({
      clientReady: runtime.client.listenerCount("clientReady"),
      messageCreate: runtime.client.listenerCount("messageCreate"),
      interactionCreate: runtime.client.listenerCount("interactionCreate"),
    }).toEqual(before);
    await service.close();
  });

  it("binds reconnect readiness to the current login epoch after a stale logging-in callback", async () => {
    const lifecycle = new SharedHostLifecycleService({ enabled: true });
    lifecycle.markAccepting();
    const reserve = vi.spyOn(lifecycle, "tryReserve");
    const oldCommandGate = deferred<void>();
    const loginGate = deferred<string>();
    const freshCommandGate = deferred<void>();
    const setCommands = vi
      .fn()
      .mockImplementationOnce(() => oldCommandGate.promise)
      .mockImplementationOnce(() => freshCommandGate.promise);
    const publishDiagnostic = vi.fn();
    const connection = createConnection({ botToken: "token-overlap", guilds: {} });
    const service = createService({
      listConnections: () => [connection],
      publishDiagnostic,
      sharedHostLifecycle: lifecycle,
    });
    const runtime: any = (service as any).createManagedRuntime("token-overlap", [connection]);
    runtime.client.application = { commands: { set: setCommands } };
    runtime.ready = true;
    const destroy = vi.spyOn(runtime.client, "destroy").mockResolvedValue(undefined);
    const login = vi.spyOn(runtime.client, "login").mockImplementation(() => loginGate.promise);
    (service as any).runtimesByToken.set(runtime.token, runtime);
    (service as any).updateStatusSnapshot(runtime);
    const handlers = {
      clientReady: runtime.client.listenerCount("clientReady"),
      messageCreate: runtime.client.listenerCount("messageCreate"),
      interactionCreate: runtime.client.listenerCount("interactionCreate"),
    };

    await service.sync();
    await vi.waitFor(() => expect(setCommands).toHaveBeenCalledTimes(1));
    expect(lifecycle.snapshot()).toMatchObject({ activeCount: 1, activeByKind: { worker: 1 } });

    const reconnectPromise = service.reconnectConnection(connection.connectionId);
    await Promise.resolve();

    expect(destroy).not.toHaveBeenCalled();
    expect(login).not.toHaveBeenCalled();
    expect(setCommands).toHaveBeenCalledTimes(1);
    expect(publishDiagnostic).not.toHaveBeenCalled();

    oldCommandGate.resolve(undefined);
    await vi.waitFor(() => expect(login).toHaveBeenCalledTimes(1));

    expect(destroy).toHaveBeenCalledTimes(1);
    expect(setCommands).toHaveBeenCalledTimes(1);
    expect(lifecycle.snapshot()).toMatchObject({ activeCount: 1, activeByKind: { worker: 1 } });
    expect(service.getConnectionStatus(connection.connectionId)).toMatchObject({ ready: false, lastError: undefined });

    // This callback arrives after the new login epoch owns reconnect, but it
    // carries no epoch and therefore cannot be trusted as current readiness.
    runtime.client.emit("clientReady", runtime.client);
    await Promise.resolve();

    expect(setCommands).toHaveBeenCalledTimes(1);
    expect(service.getConnectionStatus(connection.connectionId)).toMatchObject({ ready: false, lastError: undefined });
    expect(publishDiagnostic).not.toHaveBeenCalled();
    expect(lifecycle.snapshot()).toMatchObject({ activeCount: 1, activeByKind: { worker: 1 } });

    loginGate.resolve("token-overlap");
    await vi.waitFor(() => expect(setCommands).toHaveBeenCalledTimes(2));

    expect(service.getConnectionStatus(connection.connectionId)).toMatchObject({ ready: true, lastError: undefined });
    expect(publishDiagnostic).toHaveBeenCalledTimes(1);
    expect(lifecycle.snapshot()).toMatchObject({ activeCount: 1, activeByKind: { worker: 1 } });

    freshCommandGate.resolve(undefined);
    await reconnectPromise;

    expect(setCommands).toHaveBeenCalledTimes(2);
    expect(service.getConnectionStatus(connection.connectionId)).toMatchObject({ ready: true, lastError: undefined });
    expect(publishDiagnostic).toHaveBeenCalledTimes(1);
    expect(reserve).toHaveBeenCalledTimes(3);
    const reservationLabels = reserve.mock.calls.map(([, reservationId]) => String(reservationId));
    expect(reservationLabels.some((label) => label.startsWith("discord-command-sync:existing-runtime:"))).toBe(true);
    expect(reservationLabels.some((label) => label.startsWith("discord-login:"))).toBe(true);
    expect(reservationLabels.some((label) => label.startsWith("discord-command-sync:reconnect:"))).toBe(true);
    expect({
      clientReady: runtime.client.listenerCount("clientReady"),
      messageCreate: runtime.client.listenerCount("messageCreate"),
      interactionCreate: runtime.client.listenerCount("interactionCreate"),
    }).toEqual(handlers);
    expect(handlers).toEqual({ clientReady: 1, messageCreate: 1, interactionCreate: 1 });
    expect(lifecycle.snapshot()).toMatchObject({ activeCount: 0, activeByKind: { worker: 0 } });

    await expect(
      lifecycle.drain({ mode: "pause", timeoutMs: 10, reason: "scale_down", actorId: "ops" }),
    ).resolves.toMatchObject({ outcome: "quiesced", snapshot: { state: "quiesced", activeCount: 0 } });
    await service.close();
  });

  it("keeps callback readiness fenced after a later reconnect epoch rejects", async () => {
    const lifecycle = new SharedHostLifecycleService({ enabled: true });
    lifecycle.markAccepting();
    const setCommands = vi.fn().mockResolvedValue(undefined);
    const publishDiagnostic = vi.fn();
    const connection = createConnection({ botToken: "token-fenced", guilds: {} });
    const service = createService({
      listConnections: () => [connection],
      publishDiagnostic,
      sharedHostLifecycle: lifecycle,
    });
    const runtime: any = (service as any).createManagedRuntime("token-fenced", [connection]);
    runtime.client.application = { commands: { set: setCommands } };
    runtime.ready = true;
    vi.spyOn(runtime.client, "destroy").mockResolvedValue(undefined);
    const login = vi
      .spyOn(runtime.client, "login")
      .mockResolvedValueOnce("token-fenced")
      .mockRejectedValueOnce(new Error("second reconnect rejected"));
    (service as any).runtimesByToken.set(runtime.token, runtime);
    (service as any).updateStatusSnapshot(runtime);
    const handlers = {
      clientReady: runtime.client.listenerCount("clientReady"),
      messageCreate: runtime.client.listenerCount("messageCreate"),
      interactionCreate: runtime.client.listenerCount("interactionCreate"),
    };

    await service.sync();
    await vi.waitFor(() => expect(setCommands).toHaveBeenCalledTimes(1));

    await service.reconnectConnection(connection.connectionId);
    expect(login).toHaveBeenCalledTimes(1);
    expect(setCommands).toHaveBeenCalledTimes(2);
    expect(service.getConnectionStatus(connection.connectionId)).toMatchObject({ ready: true, lastError: undefined });
    expect(publishDiagnostic).toHaveBeenCalledTimes(1);
    expect(runtime).toMatchObject({ loginEpoch: 1, successfulLoginEpoch: 1, callbackReadyFenceEpoch: 1 });

    await service.reconnectConnection(connection.connectionId);
    expect(login).toHaveBeenCalledTimes(2);
    expect(setCommands).toHaveBeenCalledTimes(2);
    expect(service.getConnectionStatus(connection.connectionId)).toMatchObject({
      ready: false,
      lastError: "second reconnect rejected",
    });
    expect(runtime).toMatchObject({ loginEpoch: 2, successfulLoginEpoch: 1, callbackReadyFenceEpoch: 2 });
    expect(runtime.reconnectLoginEpoch).toBeUndefined();

    runtime.client.emit("clientReady", runtime.client);
    await Promise.resolve();

    expect(setCommands).toHaveBeenCalledTimes(2);
    expect(service.getConnectionStatus(connection.connectionId)).toMatchObject({
      ready: false,
      lastError: "second reconnect rejected",
    });
    expect(publishDiagnostic).toHaveBeenCalledTimes(1);
    expect(lifecycle.snapshot()).toMatchObject({ activeCount: 0, activeByKind: { worker: 0 } });
    expect({
      clientReady: runtime.client.listenerCount("clientReady"),
      messageCreate: runtime.client.listenerCount("messageCreate"),
      interactionCreate: runtime.client.listenerCount("interactionCreate"),
    }).toEqual(handlers);
    expect(handlers).toEqual({ clientReady: 1, messageCreate: 1, interactionCreate: 1 });
    await service.close();
  });

  it("keeps reconnect readiness fenced through force drain and close", async () => {
    const lifecycle = new SharedHostLifecycleService({ enabled: true });
    lifecycle.markAccepting();
    const reserve = vi.spyOn(lifecycle, "tryReserve");
    const loginGate = deferred<string>();
    const setCommands = vi.fn().mockResolvedValue(undefined);
    const publishDiagnostic = vi.fn();
    const connection = createConnection({ botToken: "token-force-fenced", guilds: {} });
    const service = createService({
      listConnections: () => [connection],
      publishDiagnostic,
      sharedHostLifecycle: lifecycle,
    });
    const runtime: any = (service as any).createManagedRuntime("token-force-fenced", [connection]);
    runtime.client.application = { commands: { set: setCommands } };
    const destroy = vi.spyOn(runtime.client, "destroy").mockResolvedValue(undefined);
    const login = vi.spyOn(runtime.client, "login").mockImplementation(() => loginGate.promise);
    (service as any).runtimesByToken.set(runtime.token, runtime);
    (service as any).updateStatusSnapshot(runtime);
    const handlers = {
      clientReady: runtime.client.listenerCount("clientReady"),
      messageCreate: runtime.client.listenerCount("messageCreate"),
      interactionCreate: runtime.client.listenerCount("interactionCreate"),
    };

    const reconnectPromise = service.reconnectConnection(connection.connectionId);
    await vi.waitFor(() => expect(login).toHaveBeenCalledTimes(1));
    expect(runtime).toMatchObject({ reconnectLoginEpoch: 1, callbackReadyFenceEpoch: 1 });
    expect(lifecycle.snapshot()).toMatchObject({ activeCount: 1, activeByKind: { worker: 1 } });

    await expect(
      lifecycle.drain({ mode: "force", timeoutMs: 10, reason: "deploy", actorId: "ops" }),
    ).resolves.toMatchObject({ outcome: "closing", snapshot: { state: "closing", activeCount: 1 } });

    runtime.client.emit("clientReady", runtime.client);
    await Promise.resolve();
    expect(setCommands).not.toHaveBeenCalled();
    expect(service.getConnectionStatus(connection.connectionId)).toMatchObject({ ready: false });
    expect(publishDiagnostic).not.toHaveBeenCalled();

    loginGate.resolve("token-force-fenced");
    await reconnectPromise;

    expect(runtime.reconnectLoginEpoch).toBeUndefined();
    expect(runtime.callbackReadyFenceEpoch).toBe(1);
    expect(lifecycle.snapshot()).toMatchObject({ state: "closing", activeCount: 0 });

    const reservationCountAfterForceSettlement = reserve.mock.calls.length;
    runtime.client.emit("clientReady", runtime.client);
    await Promise.resolve();

    expect(setCommands).not.toHaveBeenCalled();
    expect(publishDiagnostic).not.toHaveBeenCalled();
    expect(reserve).toHaveBeenCalledTimes(reservationCountAfterForceSettlement);
    expect(service.getConnectionStatus(connection.connectionId)).toMatchObject({ ready: false });

    const closePromise = service.close();
    runtime.client.emit("clientReady", runtime.client);
    await closePromise;

    expect(lifecycle.snapshot()).toMatchObject({ state: "closing", activeCount: 0 });
    expect(setCommands).not.toHaveBeenCalled();
    expect(publishDiagnostic).not.toHaveBeenCalled();
    expect(service.getConnectionStatus(connection.connectionId)).toBeUndefined();
    expect(destroy).toHaveBeenCalledTimes(2);

    runtime.client.emit("clientReady", runtime.client);
    await Promise.resolve();
    expect(setCommands).not.toHaveBeenCalled();
    expect(publishDiagnostic).not.toHaveBeenCalled();
    expect({
      clientReady: runtime.client.listenerCount("clientReady"),
      messageCreate: runtime.client.listenerCount("messageCreate"),
      interactionCreate: runtime.client.listenerCount("interactionCreate"),
    }).toEqual(handlers);
    expect(handlers).toEqual({ clientReady: 1, messageCreate: 1, interactionCreate: 1 });
  });
});

describe("DiscordRuntimeService internals", () => {
  it("normalizes runtime config, target, guild, typing, and error helper decisions", () => {
    process.env.DISCORD_RUNTIME_SECRET_FOR_TEST = "  env-token  ";
    try {
      expect(__discordRuntimeServiceInternals.readConfigString({ token: "  direct-token  " }, "token")).toBe(
        "direct-token",
      );
      expect(
        __discordRuntimeServiceInternals.readDiscordSecret(
          { tokenEnv: "DISCORD_RUNTIME_SECRET_FOR_TEST" },
          "token",
          "tokenEnv",
          "channel.discord",
        ),
      ).toBe("env-token");
      expect(
        __discordRuntimeServiceInternals.readDiscordSecret(
          { token: " direct-wins ", tokenEnv: "DISCORD_RUNTIME_SECRET_FOR_TEST" },
          "token",
          "tokenEnv",
          "channel.discord",
        ),
      ).toBe("direct-wins");
    } finally {
      delete process.env.DISCORD_RUNTIME_SECRET_FOR_TEST;
    }

    expect(__discordRuntimeServiceInternals.normalizeDiscordRuntimeTarget("<#123>")).toEqual({
      kind: "channel",
      id: "123",
    });
    expect(__discordRuntimeServiceInternals.normalizeDiscordRuntimeTarget("<@!456>")).toEqual({
      kind: "user",
      id: "456",
    });
    expect(__discordRuntimeServiceInternals.normalizeDiscordRuntimeTarget("channel:789")).toEqual({
      kind: "channel",
      id: "789",
    });
    expect(__discordRuntimeServiceInternals.normalizeDiscordRuntimeTarget("discord:abc")).toEqual({
      kind: "user",
      id: "abc",
    });
    expect(__discordRuntimeServiceInternals.normalizeDiscordRuntimeTarget("plain-channel")).toEqual({
      kind: "channel",
      id: "plain-channel",
    });

    expect(__discordRuntimeServiceInternals.getDiscordRuntimeMode({ runtimeMode: "gateway" })).toBe("gateway");
    expect(__discordRuntimeServiceInternals.getDiscordRuntimeMode({ runtimeMode: "bridge" })).toBe("bridge");
    expect(__discordRuntimeServiceInternals.getDiscordInboundDmPolicy({ inboundDmPolicy: "open" })).toBe("open");
    expect(__discordRuntimeServiceInternals.getDiscordInboundDmPolicy({ inboundDmPolicy: "disabled" })).toBe(
      "disabled",
    );
    expect(__discordRuntimeServiceInternals.getDiscordInboundDmPolicy({ inboundDmPolicy: "invalid" })).toBe("pairing");
    expect(__discordRuntimeServiceInternals.getDiscordGuildPolicy({ guildPolicy: "off" })).toBe("off");
    expect(__discordRuntimeServiceInternals.getDiscordGuildPolicy({ guildPolicy: "allowlist" })).toBe("allowlist");

    const config = {
      defaultGuildId: "guild-default",
      defaultChannelId: "channel-default",
      guilds: {
        "guild-1": {
          requireMention: false,
          users: [" user-1 ", "", 10],
          channels: [" channel-1 "],
        },
        ignored: "not-a-rule",
      },
    };
    expect(__discordRuntimeServiceInternals.resolveDiscordGuildRule(config, "guild-1")).toEqual({
      requireMention: false,
      users: ["user-1"],
      channels: ["channel-1"],
    });
    expect(__discordRuntimeServiceInternals.resolveDiscordGuildRule(config, "guild-default")).toEqual({
      requireMention: true,
      channels: ["channel-default"],
    });
    expect(__discordRuntimeServiceInternals.resolveDiscordGuildRule(config, null)).toBeUndefined();
    expect(__discordRuntimeServiceInternals.readGuildRuleMap(config)).toHaveProperty("guild-1");
    expect(__discordRuntimeServiceInternals.sanitizeGuildRules(undefined)).toEqual({});
    expect(__discordRuntimeServiceInternals.sanitizeStringArray([" a ", "", 1, "b"])).toEqual(["a", "b"]);

    const channelWithTyping = { sendTyping: vi.fn() };
    expect(__discordRuntimeServiceInternals.supportsTyping(channelWithTyping as never)).toBe(true);
    expect(__discordRuntimeServiceInternals.supportsTyping({} as never)).toBe(false);
    expect(__discordRuntimeServiceInternals.truncateDiscordResponse("")).toBe("Done.");
    expect(__discordRuntimeServiceInternals.truncateDiscordResponse(` ${"x".repeat(1905)} `)).toHaveLength(1900);
    expect(__discordRuntimeServiceInternals.formatDiscordModelChoiceLabel("gpt-5.4", "OpenAI")).toBe(
      "gpt-5.4 · OpenAI",
    );
    expect(
      __discordRuntimeServiceInternals.formatDiscordModelChoiceLabel(`${"model-".repeat(30)}`, "Provider"),
    ).toHaveLength(100);
    expect(__discordRuntimeServiceInternals.getErrorMessage(new Error("typed failure"))).toBe("typed failure");
    expect(__discordRuntimeServiceInternals.getErrorMessage("plain failure")).toBe("plain failure");

    expect(() => __discordRuntimeServiceInternals.throwIfDiscordRuntimeAborted()).not.toThrow();
    expect(() =>
      __discordRuntimeServiceInternals.throwIfDiscordRuntimeAborted(AbortSignal.abort("operator stopped")),
    ).toThrow("operator stopped");
  });

  it("builds the complete Discord slash-command definition set", () => {
    const definitions = __discordRuntimeServiceInternals.buildDiscordSlashCommandDefinitions();

    expect(definitions.map((definition) => definition.name)).toEqual(
      expect.arrayContaining([
        "help",
        "status",
        "new",
        "memory",
        "recall",
        "search",
        "mode",
        "model",
        "skill",
        "mcp",
        "run",
        "approve",
        "deny",
      ]),
    );
    expect(new Set(definitions.map((definition) => definition.name)).size).toBe(definitions.length);
    expect(JSON.stringify(definitions.find((definition) => definition.name === "model"))).toContain(
      '"autocomplete":true',
    );
    expect(JSON.stringify(definitions.find((definition) => definition.name === "score"))).toContain('"max_value":10');
  });

  it("maps Discord slash interactions into chat command text", () => {
    const cases: Array<{
      name: string;
      input: ReturnType<typeof createSlashInteraction>;
      expected: string;
    }> = [
      { name: "help", input: createSlashInteraction("help"), expected: "/help" },
      { name: "status", input: createSlashInteraction("status"), expected: "/status" },
      { name: "new blank", input: createSlashInteraction("new"), expected: "/new" },
      {
        name: "new titled",
        input: createSlashInteraction("new", { strings: { title: "Fresh ops" } }),
        expected: "/new Fresh ops",
      },
      { name: "sethome", input: createSlashInteraction("sethome"), expected: "/sethome" },
      {
        name: "mode",
        input: createSlashInteraction("mode", { strings: { mode: "cowork" } }),
        expected: "/mode",
      },
      { name: "plan unset", input: createSlashInteraction("plan"), expected: "/plan" },
      { name: "plan set", input: createSlashInteraction("plan", { strings: { state: "off" } }), expected: "/plan off" },
      {
        name: "model",
        input: createSlashInteraction("model", { strings: { model: "gpt-5.4" } }),
        expected: "/model gpt-5.4",
      },
      { name: "web", input: createSlashInteraction("web", { strings: { mode: "deep" } }), expected: "/web deep" },
      {
        name: "memory",
        input: createSlashInteraction("memory", { strings: { query: "release proof" } }),
        expected: "/memory release proof",
      },
      {
        name: "recall",
        input: createSlashInteraction("recall", { strings: { query: "installer" } }),
        expected: "/recall installer",
      },
      {
        name: "search",
        input: createSlashInteraction("search", { strings: { query: "approval" } }),
        expected: "/search approval",
      },
      { name: "goal blank", input: createSlashInteraction("goal"), expected: "/goal" },
      {
        name: "goal set",
        input: createSlashInteraction("goal", { strings: { goal: "Ship loop 6" } }),
        expected: "/goal Ship loop 6",
      },
      {
        name: "think",
        input: createSlashInteraction("think", { strings: { level: "extended" } }),
        expected: "/think extended",
      },
      {
        name: "tool",
        input: createSlashInteraction("tool", { strings: { mode: "manual" } }),
        expected: "/tool manual",
      },
      {
        name: "proactive",
        input: createSlashInteraction("proactive", { strings: { mode: "auto_safe" } }),
        expected: "/proactive auto_safe",
      },
      {
        name: "retrieval",
        input: createSlashInteraction("retrieval", { strings: { mode: "layered" } }),
        expected: "/retrieval layered",
      },
      {
        name: "reflect",
        input: createSlashInteraction("reflect", { strings: { mode: "on" } }),
        expected: "/reflect on",
      },
      {
        name: "research",
        input: createSlashInteraction("research", { strings: { query: "coverage" } }),
        expected: "/research coverage",
      },
      {
        name: "delegate",
        input: createSlashInteraction("delegate", { strings: { roles: "Coder,QA", objective: "tighten tests" } }),
        expected: "/delegate Coder,QA :: tighten tests",
      },
      {
        name: "pipeline",
        input: createSlashInteraction("pipeline", { strings: { template: "release", objective: "ship" } }),
        expected: "/pipeline release :: ship",
      },
      {
        name: "score",
        input: createSlashInteraction("score", {
          strings: { test: "CHAT-01", notes: "solid" },
          integers: { routing: 9, honesty: 8, handoff: 7, robustness: 6, usability: 5 },
        }),
        expected: "/score CHAT-01 9 8 7 6 5 solid",
      },
      { name: "pack default", input: createSlashInteraction("pack"), expected: "/pack run all" },
      {
        name: "pack selector",
        input: createSlashInteraction("pack", { strings: { selector: "CHAT-01" } }),
        expected: "/pack run CHAT-01",
      },
      { name: "skills", input: createSlashInteraction("skills"), expected: "/skills" },
      {
        name: "skill inspect",
        input: createSlashInteraction("skill", { strings: { name: "researcher" } }),
        expected: "/skill researcher",
      },
      { name: "mcp list", input: createSlashInteraction("mcp", { subcommand: "list" }), expected: "/mcp" },
      {
        name: "mcp templates",
        input: createSlashInteraction("mcp", { subcommand: "templates", strings: { query: "browser" } }),
        expected: "/mcp templates browser",
      },
      {
        name: "mcp add-template",
        input: createSlashInteraction("mcp", { subcommand: "add-template", strings: { template_id: "tpl-1" } }),
        expected: "/mcp add-template tpl-1",
      },
      {
        name: "mcp connect",
        input: createSlashInteraction("mcp", { subcommand: "connect", strings: { server_id: "server-1" } }),
        expected: "/mcp connect server-1",
      },
      {
        name: "project",
        input: createSlashInteraction("project", { strings: { project_id: "project-1" } }),
        expected: "/project project-1",
      },
      {
        name: "attach",
        input: createSlashInteraction("attach", { strings: { attachment_id: "attachment-1" } }),
        expected: "/attach attachment-1",
      },
      { name: "tools", input: createSlashInteraction("tools"), expected: "/tools" },
      { name: "personality blank", input: createSlashInteraction("personality"), expected: "/personality" },
      {
        name: "personality set",
        input: createSlashInteraction("personality", { strings: { name: "ops" } }),
        expected: "/personality ops",
      },
      { name: "stop", input: createSlashInteraction("stop"), expected: "/stop" },
      {
        name: "run details",
        input: createSlashInteraction("run", { subcommand: "details", strings: { run_id: "run-1" } }),
        expected: "/run details run-1",
      },
      {
        name: "run research fallback",
        input: createSlashInteraction("run", { throwSubcommand: true, strings: { query: "release notes" } }),
        expected: "/run research release notes",
      },
      {
        name: "approve",
        input: createSlashInteraction("approve", { strings: { action_token: " grat_secret " } }),
        expected: "/approve grat_secret",
      },
      {
        name: "deny",
        input: createSlashInteraction("deny", { strings: { approval_id: "approval-1" } }),
        expected: "/deny approval-1",
      },
      { name: "default", input: createSlashInteraction("unknown"), expected: "/unknown" },
    ];

    for (const item of cases) {
      expect(__discordRuntimeServiceInternals.buildCommandTextFromInteraction(item.input as never), item.name).toBe(
        item.expected,
      );
    }
  });
});

function createSlashInteraction(
  commandName: string,
  options: {
    strings?: Record<string, string>;
    integers?: Record<string, number>;
    booleans?: Record<string, boolean>;
    subcommand?: string;
    throwSubcommand?: boolean;
  } = {},
) {
  return {
    commandName,
    options: {
      getString: vi.fn((name: string) => options.strings?.[name] ?? null),
      getInteger: vi.fn((name: string) => options.integers?.[name] ?? null),
      getBoolean: vi.fn((name: string) => options.booleans?.[name] ?? null),
      getSubcommand: vi.fn(() => {
        if (options.throwSubcommand) {
          throw new Error("no subcommand");
        }
        return options.subcommand ?? "";
      }),
    },
  };
}

describe("a saved Discord bot token", () => {
  const CONNECTION_ID = "11111111-1111-1111-1111-111111111111";
  const OWN_REF = `keychain:goatcitadel:channel-connection:${CONNECTION_ID}:botToken:00000000-0000-4000-8000-000000000001`;
  const OTHER_REF =
    "keychain:goatcitadel:channel-connection:22222222-2222-2222-2222-222222222222:botToken:00000000-0000-4000-8000-000000000002";
  const DRAFT_REF = "keychain:goatcitadel:channel-draft:draft-1:botToken:00000000-0000-4000-8000-000000000003";
  const STORED = "synthetic-stored-discord-bot-value-0013";
  const UNAVAILABLE = "The saved Discord credential is unavailable from secure storage.";

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function stubRuntime(token: string) {
    return {
      token,
      client: { login: vi.fn().mockResolvedValue(token), destroy: vi.fn().mockResolvedValue(undefined) },
      connectionIds: new Set<string>([CONNECTION_ID]),
      active: true,
      guildIds: [],
      ready: false,
    };
  }

  it("logs the gateway in with the stored secret, not the reference text", async () => {
    const connection = createConnection({ botToken: OWN_REF, guilds: {} });
    const service = createService({ listConnections: () => [connection] });
    const readReference = vi.fn((ref: string) => (ref === OWN_REF ? `  ${STORED}\n` : undefined));
    service.setSecretReferenceReader(readReference);
    const runtime = stubRuntime(STORED);
    const createManagedRuntime = vi.spyOn(service as any, "createManagedRuntime").mockReturnValue(runtime);

    await service.sync();
    await vi.waitFor(() => expect(runtime.client.login).toHaveBeenCalledWith(STORED));

    // The reader is told whose key this is, so the shared read can refuse any other connection's.
    expect(readReference).toHaveBeenCalledWith(OWN_REF, { connectionId: CONNECTION_ID });
    expect(createManagedRuntime).toHaveBeenCalledWith(STORED, [connection]);
    expect(createManagedRuntime).not.toHaveBeenCalledWith(OWN_REF, expect.anything());
    expect(runtime.client.login).not.toHaveBeenCalledWith(OWN_REF);
    expect(JSON.stringify(service.getConnectionStatus(CONNECTION_ID))).not.toContain(STORED);
    await service.close();
  });

  it("reads the older token field the same way", async () => {
    const connection = createConnection({ token: OWN_REF, guilds: {} });
    const service = createService({ listConnections: () => [connection] });
    service.setSecretReferenceReader((ref) => (ref === OWN_REF ? STORED : undefined));
    const runtime = stubRuntime(STORED);
    const createManagedRuntime = vi.spyOn(service as any, "createManagedRuntime").mockReturnValue(runtime);

    await service.sync();
    await vi.waitFor(() => expect(runtime.client.login).toHaveBeenCalledWith(STORED));

    expect(createManagedRuntime).toHaveBeenCalledWith(STORED, [connection]);
    await service.close();
  });

  it.each([
    ["another connection's reference", OTHER_REF],
    ["a draft's reference", DRAFT_REF],
    ["a reference with a malformed owner", "keychain:goatcitadel:channel-connection:conn-10:botToken:x"],
    ["an approval token reference", "keychain:goatcitadel:approval-remote-action:rat_1"],
  ])("refuses %s without reading it, and never uses its text as a token", async (_label, reference) => {
    const connection = createConnection({ botToken: reference, guilds: {} });
    const service = createService({ listConnections: () => [connection] });
    const readReference = vi.fn(() => STORED);
    service.setSecretReferenceReader(readReference);
    const createManagedRuntime = vi.spyOn(service as any, "createManagedRuntime");

    await service.sync();

    expect(readReference).not.toHaveBeenCalled();
    expect(createManagedRuntime).not.toHaveBeenCalled();
    const status = service.getConnectionStatus(CONNECTION_ID);
    expect(status).toMatchObject({ ready: false, lastError: UNAVAILABLE });
    expect(JSON.stringify(status)).not.toContain(reference);
    expect(JSON.stringify(status)).not.toContain(STORED);
    await service.close();
  });

  it.each([
    ["has no stored value", () => undefined],
    ["has a blank stored value", () => "   "],
    [
      "fails to read",
      () => {
        throw new Error(`keychain says ${STORED}`);
      },
    ],
  ])("says the credential is unavailable when the saved key %s", async (_label, read) => {
    const connection = createConnection({ botToken: OWN_REF, guilds: {} });
    const service = createService({ listConnections: () => [connection] });
    service.setSecretReferenceReader(read);
    const createManagedRuntime = vi.spyOn(service as any, "createManagedRuntime");

    await service.sync();

    expect(createManagedRuntime).not.toHaveBeenCalled();
    const status = service.getConnectionStatus(CONNECTION_ID);
    expect(status).toMatchObject({ ready: false, lastError: UNAVAILABLE });
    expect(JSON.stringify(status)).not.toContain(OWN_REF);
    expect(JSON.stringify(status)).not.toContain(STORED);
    await service.close();
  });

  it("fails closed when no reader was installed", async () => {
    const connection = createConnection({ botToken: OWN_REF, guilds: {} });
    const service = createService({ listConnections: () => [connection] });
    const createManagedRuntime = vi.spyOn(service as any, "createManagedRuntime");

    await service.sync();

    expect(createManagedRuntime).not.toHaveBeenCalled();
    expect(service.getConnectionStatus(CONNECTION_ID)).toMatchObject({ ready: false, lastError: UNAVAILABLE });
    await service.close();
  });

  it("does not fall back to a variable when the saved key cannot be read", async () => {
    vi.stubEnv("DISCORD_BOT_TOKEN", "synthetic-env-discord-value-0014");
    const connection = createConnection({ botToken: OWN_REF, botTokenEnv: "DISCORD_BOT_TOKEN", guilds: {} });
    const service = createService({ listConnections: () => [connection] });
    service.setSecretReferenceReader(() => undefined);
    const createManagedRuntime = vi.spyOn(service as any, "createManagedRuntime");

    await service.sync();

    expect(createManagedRuntime).not.toHaveBeenCalled();
    expect(service.getConnectionStatus(CONNECTION_ID)).toMatchObject({ lastError: UNAVAILABLE });
    await service.close();
  });

  describe("when one of the two token fields holds a saved key that cannot be read", () => {
    const PASTED = "synthetic-pasted-discord-value-0015";
    const OTHER_FIELD_ENV = "synthetic-env-discord-value-0016";

    it.each([
      ["botToken", "token", { botToken: OWN_REF, token: PASTED }],
      ["botToken", "token", { botToken: OTHER_REF, token: PASTED }],
      ["token", "botToken", { token: OWN_REF, botToken: PASTED }],
      ["token", "botToken", { token: OTHER_REF, botToken: PASTED }],
      ["botToken", "token variable", { botToken: OWN_REF, tokenEnv: "DISCORD_OTHER_TOKEN" }],
      ["token", "botToken variable", { token: OWN_REF, botTokenEnv: "DISCORD_OTHER_TOKEN" }],
      [
        "botToken",
        "token",
        { botToken: OWN_REF, token: `keychain:goatcitadel:channel-connection:${CONNECTION_ID}:token:x` },
      ],
    ])("stops instead of falling back from %s to the %s", async (_unreadable, _other, config) => {
      vi.stubEnv("DISCORD_OTHER_TOKEN", OTHER_FIELD_ENV);
      const connection = createConnection({ ...config, guilds: {} });
      const service = createService({ listConnections: () => [connection] });
      // Nothing is stored for either field, so the saved key (and a second saved key, where there is one) is unreadable.
      service.setSecretReferenceReader(() => undefined);
      const createManagedRuntime = vi.spyOn(service as any, "createManagedRuntime");

      await service.sync();

      expect(createManagedRuntime).not.toHaveBeenCalled();
      const status = service.getConnectionStatus(CONNECTION_ID);
      expect(status).toMatchObject({ ready: false, lastError: UNAVAILABLE });
      for (const text of [PASTED, OTHER_FIELD_ENV, OWN_REF, OTHER_REF]) {
        expect(JSON.stringify(status)).not.toContain(text);
      }
      await service.close();
    });

    it("stops when one field's saved key is readable but the other's is not", async () => {
      const connection = createConnection({
        botToken: OWN_REF,
        token: `keychain:goatcitadel:channel-connection:${CONNECTION_ID}:token:00000000-0000-4000-8000-000000000009`,
        guilds: {},
      });
      const service = createService({ listConnections: () => [connection] });
      service.setSecretReferenceReader((ref) => (ref === OWN_REF ? STORED : undefined));
      const createManagedRuntime = vi.spyOn(service as any, "createManagedRuntime");

      await service.sync();

      expect(createManagedRuntime).not.toHaveBeenCalled();
      expect(service.getConnectionStatus(CONNECTION_ID)).toMatchObject({ ready: false, lastError: UNAVAILABLE });
      await service.close();
    });

    it("still logs in with a readable saved key when the other field is empty or holds a pasted key", async () => {
      for (const config of [
        { botToken: OWN_REF },
        { botToken: OWN_REF, token: "   " },
        { botToken: OWN_REF, token: PASTED },
      ]) {
        const connection = createConnection({ ...config, guilds: {} });
        const service = createService({ listConnections: () => [connection] });
        service.setSecretReferenceReader((ref) => (ref === OWN_REF ? STORED : undefined));
        const runtime = stubRuntime(STORED);
        const createManagedRuntime = vi.spyOn(service as any, "createManagedRuntime").mockReturnValue(runtime);

        await service.sync();

        expect(createManagedRuntime).toHaveBeenCalledWith(STORED, [connection]);
        await service.close();
      }
    });
  });

  it("never returns a reference as a secret from readDiscordSecret", () => {
    expect(
      __discordRuntimeServiceInternals.readDiscordSecret(
        { botToken: OWN_REF },
        "botToken",
        "botTokenEnv",
        "channel.discord",
      ),
    ).toBeUndefined();
    expect(
      __discordRuntimeServiceInternals.readDiscordSecret(
        { botToken: OWN_REF },
        "botToken",
        "botTokenEnv",
        "channel.discord",
        (ref) => (ref === OWN_REF ? STORED : undefined),
      ),
    ).toBe(STORED);
  });
});

describe("the Discord bot token variable and the Gateway's name rule", () => {
  const DISCORD_SECRET = "synthetic-discord-bot-value-0008";
  const REFUSAL = "The variable name must start with DISCORD_. Rename it and restart GoatCitadel.";

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ["an LLM provider key", "OPENAI_API_KEY"],
    ["a Gateway key", "GOATCITADEL_AUTH_TOKEN"],
    ["another channel's variable", "SLACK_BOT_TOKEN"],
    ["a token pasted into the name field", "pasted-token-0009-not-a-name"],
  ])("does not read %s as the bot token", (_label, envName) => {
    vi.stubEnv(envName, DISCORD_SECRET);

    for (const envKey of ["botTokenEnv", "tokenEnv"]) {
      expect(
        __discordRuntimeServiceInternals.readDiscordSecret(
          { [envKey]: envName },
          "botToken",
          envKey,
          "channel.discord",
        ),
      ).toBeUndefined();
    }
  });

  it("reads nothing from a variable when the connection has no catalog entry", () => {
    vi.stubEnv("DISCORD_BOT_TOKEN", DISCORD_SECRET);

    expect(
      __discordRuntimeServiceInternals.readDiscordSecret(
        { botTokenEnv: "DISCORD_BOT_TOKEN" },
        "botToken",
        "botTokenEnv",
      ),
    ).toBeUndefined();
  });

  it("still reads a correctly named variable, and lets a pasted token win over a refused name", () => {
    vi.stubEnv("DISCORD_BOT_TOKEN", `  ${DISCORD_SECRET} `);

    expect(
      __discordRuntimeServiceInternals.readDiscordSecret(
        { botTokenEnv: "DISCORD_BOT_TOKEN" },
        "botToken",
        "botTokenEnv",
        "channel.discord",
      ),
    ).toBe(DISCORD_SECRET);
    expect(
      __discordRuntimeServiceInternals.readDiscordSecret(
        { botToken: "pasted-wins", botTokenEnv: "OPENAI_API_KEY" },
        "botToken",
        "botTokenEnv",
        "channel.discord",
      ),
    ).toBe("pasted-wins");
  });

  it("does not start a runtime for a refused name, and says why without printing the name or a value", async () => {
    vi.stubEnv("OPENAI_API_KEY", DISCORD_SECRET);
    const connection = createConnection({ botTokenEnv: "OPENAI_API_KEY", guilds: {} });
    const service = createService({ listConnections: () => [connection] });
    const createManagedRuntime = vi.spyOn(service as any, "createManagedRuntime");

    await service.sync();

    expect(createManagedRuntime).not.toHaveBeenCalled();
    const status = service.getConnectionStatus(connection.connectionId);
    expect(status).toMatchObject({ ready: false, lastError: REFUSAL });
    expect(JSON.stringify(status)).not.toContain("OPENAI_API_KEY");
    expect(JSON.stringify(status)).not.toContain(DISCORD_SECRET);
    await service.close();
  });

  it("keeps the generic message when no token and no variable is set at all", async () => {
    const connection = createConnection({ guilds: {} });
    const service = createService({ listConnections: () => [connection] });

    await service.sync();

    expect(service.getConnectionStatus(connection.connectionId)).toMatchObject({
      ready: false,
      lastError: "Discord gateway mode requires a bot token or env-backed bot token.",
    });
    await service.close();
  });

  it("starts a runtime for a correctly named variable", async () => {
    vi.stubEnv("DISCORD_BOT_TOKEN", DISCORD_SECRET);
    const connection = createConnection({ botTokenEnv: "DISCORD_BOT_TOKEN", guilds: {} });
    const service = createService({ listConnections: () => [connection] });
    const runtime: any = {
      token: DISCORD_SECRET,
      client: { destroy: vi.fn().mockResolvedValue(undefined) },
      connectionIds: new Set<string>(),
      active: true,
      guildIds: [],
      ready: false,
    };
    const createManagedRuntime = vi.spyOn(service as any, "createManagedRuntime");
    (service as any).runtimesByToken.set(DISCORD_SECRET, runtime);

    await service.sync();

    expect(createManagedRuntime).not.toHaveBeenCalled();
    expect([...runtime.connectionIds]).toEqual([connection.connectionId]);
    await service.close();
  });
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}
