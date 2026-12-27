import { describe, expect, it } from "vitest";
import { redactSecretText, type ChatStreamChunkDraft } from "@goatcitadel/contracts";
import { projectChatStreamChunkForPublic } from "./chat-secret-projection.js";
import { ChatStreamSecretProjector } from "./chat-stream-secret-projector.js";

describe("ChatStreamSecretProjector", () => {
  it("snapshots a redacted cancellation tail before reset without consuming it", () => {
    const projector = new ChatStreamSecretProjector();
    expect(projector.project(deltaChunk("The final word"))).toMatchObject({ delta: "The final " });
    const tail = projector.snapshotAssistantTail("session-1", "turn-1");
    expect(tail).toBe("word");
    expect(projector.snapshotAssistantTail("another-session", "turn-1")).toBe("");
    expect(projector.snapshotAssistantTail("session-1", "turn-1")).toBe(tail);
    projector.resetTurn("turn-1");
    expect(tail).toBe("word");
    projector.project(deltaChunk("Authorization: Bearer hunter2"));
    expect(projector.snapshotAssistantTail("session-1", "turn-1")).not.toContain("hunter2");
  });

  it("contains every split point for each supported credential family", () => {
    const cases = [
      { content: "Authorization: Token abcdef1234567890", secrets: ["abcdef1234567890"] },
      { content: "Bearer hunter2", secrets: ["hunter2"] },
      {
        content: "prefix Bearer abcdef1234567890 suffix",
        secrets: ["abcdef1234567890"],
      },
      {
        content: "Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ==",
        secrets: ["QWxhZGRpbjpvcGVuIHNlc2FtZQ=="],
      },
      { content: "password=hunter2", secrets: ["hunter2"] },
      { content: "password = hunter2", secrets: ["hunter2"] },
      { content: "password =\n  hunter2", secrets: ["hunter2"] },
      { content: "apiKey: tiny-secret", secrets: ["tiny-secret"] },
      { content: "apiKey:\r\ntiny-secret", secrets: ["tiny-secret"] },
      { content: "token = abcdef123456", secrets: ["abcdef123456"] },
      { content: "accessKey=hunter2", secrets: ["hunter2"] },
      { content: "privateKey=tiny-secret", secrets: ["tiny-secret"] },
      { content: "auth=hunter2", secrets: ["hunter2"] },
      { content: "cookie=session-secret", secrets: ["session-secret"] },
      { content: "credential=tiny-secret", secrets: ["tiny-secret"] },
      { content: "clientKey=client-secret", secrets: ["client-secret"] },
      { content: "consumerKey=consumer-secret", secrets: ["consumer-secret"] },
      { content: "signingKey=signing-secret", secrets: ["signing-secret"] },
      { content: "webhookUrl=https://example.test/hook?token=query-secret", secrets: ["query-secret"] },
      { content: "Cookie: safe=abc; session=hunter2; csrf=abcdef123456\nnext", secrets: ["hunter2", "abcdef123456"] },
      { content: "Authorization: Bearer\n hunter2\nnext", secrets: ["hunter2"] },
      {
        content: "Proxy-Authorization: Digest username=alice,\n response=hunter2\nsafe",
        secrets: ["hunter2"],
      },
      { content: "Cookie: sid=abc;\n foo=hunter2\nsafe", secrets: ["hunter2"] },
      { content: "apiKey: |\n  yaml-secret\nnext", secrets: ["yaml-secret"] },
      { content: "password: >\r\n  folded-secret\r\nnext", secrets: ["folded-secret"] },
      {
        content: "password: >-\n  first\n\n  blank-line-secret\nsafe",
        secrets: ["blank-line-secret"],
      },
      { content: "tool --api-key hunter2 END", secrets: ["hunter2"] },
      { content: "tool -password tiny-secret END", secrets: ["tiny-secret"] },
      { content: "const args = ['--password', 'hunter2']; END", secrets: ["hunter2"] },
      { content: "curl --authorization Bearer hunter2 END", secrets: ["hunter2"] },
      { content: '["--authorization", "Bearer", "hunter2"] END', secrets: ["hunter2"] },
      { content: 'credentials: ["hunter2", "other"] END', secrets: ["hunter2"] },
      { content: 'credentials: ["]", "hunter2"] END', secrets: ["hunter2"] },
      { content: 'credentials: {"note":"}", "primary":"hunter2"} END', secrets: ["hunter2"] },
      { content: "credentials:\n  - hunter2\nsafe: yes", secrets: ["hunter2"] },
      { content: "cookies:\n  - name: sid\n    value: hunter2\nsafe: yes", secrets: ["hunter2"] },
      { content: "password: !!str hunter2\nsafe: yes", secrets: ["hunter2"] },
      { content: "apiKey: &primary hunter2\nsafe: yes", secrets: ["hunter2"] },
      { content: '{"pass\\u0077ord":"hunter2"} END', secrets: ["hunter2"] },
      { content: '{\\"pass\\u0077ord\\":\\"hunter2\\"} END', secrets: ["hunter2"] },
      { content: "password\n=hunter2 okay", secrets: ["hunter2"] },
      { content: "apiKey\r\n: hunter2 okay", secrets: ["hunter2"] },
      { content: '"secret"\n: "hunter2" okay', secrets: ["hunter2"] },
      { content: '\\"token\\"\n: \\"hunter2\\" okay', secrets: ["hunter2"] },
      { content: 'const password = getLiteral("hunter2"); END', secrets: ["hunter2"] },
      { content: 'let api_key = Some("hunter2".to_string()); END', secrets: ["hunter2"] },
      { content: 'const apiKey: string = "literal-secret";', secrets: ["literal-secret"] },
      { content: 'password := "go-secret"', secrets: ["go-secret"] },
      { content: "Bearer\nhunter2", secrets: ["hunter2"] },
      {
        content: "Basic\r\nQWxhZGRpbjpvcGVuIHNlc2FtZQ==",
        secrets: ["QWxhZGRpbjpvcGVuIHNlc2FtZQ=="],
      },
      { content: 'password="hello world"', secrets: ["hello", "world"] },
      { content: '{"password": "tiny"} ', secrets: ["tiny"] },
      { content: '{\\"password\\": \\"tiny\\"} ', secrets: ["tiny"] },
      {
        content: '{"authorization": "Custom one two"} ',
        secrets: ["Custom", "one", "two"],
      },
      { content: '{\\"apiKey\\": \\"tiny\\"} ', secrets: ["tiny"] },
      { content: "apiKey='part one two'", secrets: ["part", "one", "two"] },
      { content: '{\\"password\\":\\"escaped multi word\\"}', secrets: ["escaped", "multi"] },
      { content: "sk-abcdefghijklmnop", secrets: ["abcdefghijklmnop"] },
      {
        content: "https://user:p%40ss:w0rd@example.test/path",
        secrets: ["user", "p%40ss:w0rd"],
      },
      {
        content: "https://hooks.slack.com/services/T000/B000/slack-secret",
        secrets: ["T000", "B000", "slack-secret"],
      },
      {
        content: "https://example.test/hook?token=query-secret&ok=1",
        secrets: ["query-secret"],
      },
      {
        content: "QWxhZGRpbjpvcGVuIHNlc2FtZTEyMzQ1Njc4OTA=",
        secrets: ["QWxhZGRpbjpvcGVuIHNlc2FtZTEyMzQ1Njc4OTA="],
      },
    ].map((item) => ({ ...item, content: `${item.content} ` }));

    for (const item of cases) {
      const expectedChunk = projectChatStreamChunkForPublic(deltaChunk(item.content));
      const expected = expectedChunk.type === "delta" ? expectedChunk.delta : redactSecretText(item.content).value;
      for (let split = 1; split < item.content.length; split += 1) {
        const projector = new ChatStreamSecretProjector();
        const deltas = [item.content.slice(0, split), item.content.slice(split)].map((delta) =>
          projector.project(deltaChunk(delta)),
        );
        const done = projector.project({
          type: "message_done",
          sessionId: "session-1",
          turnId: "turn-1",
          messageId: "message-1",
          content: item.content,
        } satisfies ChatStreamChunkDraft);
        const streamed = deltas.map((chunk) => (chunk.type === "delta" ? chunk.delta : "")).join("");

        expect(
          expected.startsWith(streamed),
          `${item.content} split ${split}: ${JSON.stringify({ expected, streamed })}`,
        ).toBe(true);
        expect(done).toMatchObject({ type: "message_done", content: expected });
        for (const secret of item.secrets) {
          expect(streamed, `${item.content} split ${split}`).not.toContain(secret);
          expect(
            done.type === "message_done" ? done.content : JSON.stringify(done),
            `${item.content} final ${split}`,
          ).not.toContain(secret);
        }
      }
    }
  });

  it("releases completed clean words while retaining an unfinished trailing token", () => {
    const projector = new ChatStreamSecretProjector();

    expect(projector.project(deltaChunk("hello "))).toMatchObject({ delta: "hello " });
    expect(projector.project(deltaChunk("world"))).toMatchObject({ delta: "" });
    expect(
      projector.project({
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "message-1",
        content: "hello world",
      } satisfies ChatStreamChunkDraft),
    ).toMatchObject({ content: "hello world" });
  });

  it("streams the retained trailing word before the terminal message so deltas match its content", () => {
    const projector = new ChatStreamSecretProjector();
    const content = "Verification stub reply.";

    const emitted = [
      ...projector.projectAll(deltaChunk("Verification")),
      ...projector.projectAll(deltaChunk(" stub reply.")),
      ...projector.projectAll({
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "message-1",
        content,
      } satisfies ChatStreamChunkDraft),
    ];

    expect(joinDeltas(emitted)).toBe(content);
    expect(emitted.at(-2)).toMatchObject({ type: "delta", messageId: "message-1", delta: "reply." });
    expect(emitted.at(-1)).toMatchObject({ type: "message_done", content });
  });

  it("reconciles non-ASCII streamed text against the terminal content without retaining it", () => {
    const projector = new ChatStreamSecretProjector();
    const content = "Grüße aus 東京 🐐 und tschüss.";

    const emitted = [
      ...projector.projectAll(deltaChunk("Grüße aus ")),
      ...projector.projectAll(deltaChunk("東京 🐐 und")),
      ...projector.projectAll(deltaChunk(" tschüss.")),
      ...projector.projectAll({
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "message-1",
        content,
      } satisfies ChatStreamChunkDraft),
    ];

    expect(joinDeltas(emitted)).toBe(content);
    expect(emitted.at(-1)).toMatchObject({ type: "message_done", content });
  });

  it("does not stream a terminal tail when the final content has the same length but different streamed text", () => {
    const projector = new ChatStreamSecretProjector();

    const emitted = [
      ...projector.projectAll(deltaChunk("Alpha beta ")),
      ...projector.projectAll({
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "message-1",
        content: "Gamma beta tail.",
      } satisfies ChatStreamChunkDraft),
    ];

    expect(joinDeltas(emitted)).toBe("Alpha beta ");
    expect(emitted.at(-1)).toMatchObject({ type: "message_done", content: "Gamma beta tail." });
  });

  it("streams only the redacted terminal remainder when a credential tail was retained", () => {
    const projector = new ChatStreamSecretProjector();
    const content = "Use Authorization: Bearer hunter2";

    const emitted = [
      ...projector.projectAll(deltaChunk("Use Authorization: Bearer hun")),
      ...projector.projectAll(deltaChunk("ter2")),
      ...projector.projectAll({
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "message-1",
        content,
      } satisfies ChatStreamChunkDraft),
    ];
    const done = emitted.at(-1);
    const terminalContent = done?.type === "message_done" ? done.content : "";

    expect(terminalContent).not.toContain("hunter2");
    expect(joinDeltas(emitted)).toBe(terminalContent);
    expect(JSON.stringify(emitted)).not.toContain("hunter2");
  });

  it("does not stream a terminal tail when the final content diverges from the streamed prefix", () => {
    const projector = new ChatStreamSecretProjector();

    const emitted = [
      ...projector.projectAll(deltaChunk("Draft answer that was")),
      ...projector.projectAll({
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "message-1",
        content: "Repaired final answer.",
      } satisfies ChatStreamChunkDraft),
    ];

    expect(joinDeltas(emitted)).toBe("Draft answer that ");
    expect(emitted.at(-1)).toMatchObject({ type: "message_done", content: "Repaired final answer." });
  });

  it("streams a single undelimited reply in full before the terminal message", () => {
    const projector = new ChatStreamSecretProjector();

    expect(projector.project(deltaChunk("Hello."))).toMatchObject({ delta: "" });
    expect(
      projector.projectAll({
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "message-1",
        content: "Hello.",
      } satisfies ChatStreamChunkDraft),
    ).toEqual([
      expect.objectContaining({ type: "delta", delta: "Hello." }),
      expect.objectContaining({ type: "message_done", content: "Hello." }),
    ]);
  });

  it("streams no terminal tail for suppressed resumed or overflowed assistant text", () => {
    const resumed = new ChatStreamSecretProjector();
    resumed.beginTurn("turn-1", { suppressTextUntilTerminal: true });
    resumed.project(deltaChunk("continued answer"));
    const overflowed = new ChatStreamSecretProjector();
    for (let index = 0; index < 30; index += 1) {
      overflowed.project(deltaChunk("abcdefghijklmnopqrst"));
    }

    for (const projector of [resumed, overflowed]) {
      expect(
        projector.projectAll({
          type: "message_done",
          sessionId: "session-1",
          turnId: "turn-1",
          messageId: "message-1",
          content: "Final answer",
        } satisfies ChatStreamChunkDraft),
      ).toEqual([expect.objectContaining({ type: "message_done", content: "Final answer" })]);
    }
  });

  it("drains the redacted assistant tail on done and flush without a terminal message", () => {
    const done = new ChatStreamSecretProjector();
    done.project(deltaChunk("Use Bearer hunter2"));
    const flushed = new ChatStreamSecretProjector();
    flushed.project(deltaChunk("The final word"));

    const doneChunks = done.projectAll({
      type: "done",
      sessionId: "session-1",
      turnId: "turn-1",
      messageId: "message-1",
    } satisfies ChatStreamChunkDraft);
    expect(doneChunks).toEqual([
      expect.objectContaining({ type: "delta", delta: redactSecretText("Bearer hunter2").value }),
      expect.objectContaining({ type: "done" }),
    ]);
    expect(JSON.stringify(doneChunks)).not.toContain("hunter2");
    expect(flushed.flushTurn("turn-1")).toEqual([expect.objectContaining({ type: "delta", delta: "word" })]);
  });

  it("suppresses resumed text until terminal content can be projected as a whole", () => {
    const projector = new ChatStreamSecretProjector();
    projector.beginTurn("turn-1", { suppressTextUntilTerminal: true });

    expect(projector.project(deltaChunk("r hunter2 and more text "))).toMatchObject({ delta: "" });
    expect(
      projector.project({
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "message-1",
        content: "Authorization: Bearer hunter2 and more text",
      } satisfies ChatStreamChunkDraft),
    ).toMatchObject({ content: "Authorization: [REDACTED]" });
  });

  it.each([false, true])("starts a new text when the shown text starts again (suppressed before: %s)", (resumed) => {
    const projector = new ChatStreamSecretProjector();
    projector.beginTurn("turn-1", { suppressTextUntilTerminal: resumed });
    projector.projectAll(deltaChunk("Use Authorization: Bearer hun"));

    const emitted = [
      { type: "message_start", sessionId: "session-1", turnId: "turn-1", messageId: "message-1", branchKind: "append" },
      deltaChunk("All tests"),
      deltaChunk(" pass now."),
      {
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "message-1",
        content: "All tests pass now.",
      },
    ].flatMap((chunk) => projector.projectAll(chunk as ChatStreamChunkDraft));

    expect(joinDeltas(emitted)).toBe("All tests pass now.");
    expect(JSON.stringify(emitted)).not.toContain("hun");
  });

  it("shows the last words of an answer while it is compared, and not a second time at its end", () => {
    const projector = new ChatStreamSecretProjector();
    const content = "The total is right. Use Bearer hunter2";

    expect(joinDeltas(projector.projectAll(deltaChunk(content)))).toBe("The total is right. Use ");
    expect(joinDeltas(projector.projectAll(traceUpdate("continuing")))).toBe("");
    const checking = projector.projectAll(traceUpdate("checking"));
    expect(checking).toEqual([
      expect.objectContaining({
        type: "delta",
        messageId: "message-1",
        delta: redactSecretText("Bearer hunter2").value,
      }),
      expect.objectContaining({ type: "trace_update" }),
    ]);
    expect(JSON.stringify(checking)).not.toContain("hunter2");
    const done = projector.projectAll({
      type: "message_done",
      sessionId: "session-1",
      turnId: "turn-1",
      messageId: "message-1",
      content,
    } satisfies ChatStreamChunkDraft);
    expect(done).toEqual([expect.objectContaining({ type: "message_done" })]);
  });

  it("keeps suppressed text hidden while the answer is compared", () => {
    const projector = new ChatStreamSecretProjector();
    projector.beginTurn("turn-1", { suppressTextUntilTerminal: true });
    projector.projectAll(deltaChunk("r hunter2 and more"));

    expect(projector.projectAll(traceUpdate("checking"))).toEqual([expect.objectContaining({ type: "trace_update" })]);
  });

  it("flushes the final safe thinking token before the terminal message", () => {
    const projector = new ChatStreamSecretProjector();

    expect(
      projector.project({
        type: "thinking_delta",
        sessionId: "session-1",
        turnId: "turn-1",
        delta: "Considering options.",
      } satisfies ChatStreamChunkDraft),
    ).toMatchObject({ type: "thinking_delta", delta: "Considering " });

    expect(
      projector.projectAll({
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "message-1",
        content: "Final answer",
      } satisfies ChatStreamChunkDraft),
    ).toEqual([
      expect.objectContaining({ type: "thinking_delta", delta: "options." }),
      expect.objectContaining({ type: "message_done", content: "Final answer" }),
    ]);
  });

  it("fails closed in bounded time for unbroken streamed tokens", () => {
    const projector = new ChatStreamSecretProjector();
    const startedAt = performance.now();

    for (let index = 0; index < 1_000; index += 1) {
      expect(projector.project(deltaChunk("abcdefghijklmnopqrst"))).toMatchObject({ delta: "" });
    }

    expect(performance.now() - startedAt).toBeLessThan(2_000);
    expect(
      projector.project({
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "message-1",
        content: "a".repeat(20_000),
      } satisfies ChatStreamChunkDraft),
    ).toMatchObject({ type: "message_done", content: "a".repeat(20_000) });
  });

  it("redacts a credential split across consecutive thinking_delta chunks", () => {
    const projector = new ChatStreamSecretProjector();
    const thinking = (delta: string) =>
      ({ type: "thinking_delta", sessionId: "session-1", turnId: "turn-1", delta }) satisfies ChatStreamChunkDraft;

    const projected = [
      ...projector.projectAll(thinking("Checking Authorization: Bearer hun")),
      ...projector.projectAll(thinking("ter2 before answering. ")),
      ...projector.projectAll({
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "message-1",
        content: "Final answer",
      } satisfies ChatStreamChunkDraft),
    ];

    const serialized = JSON.stringify(projected);
    expect(serialized).not.toContain("hunter2");
    expect(serialized).toContain("[REDACTED]");
    expect(projected.at(-1)).toMatchObject({ type: "message_done", content: "Final answer" });
  });

  it("emits a bounded redaction marker instead of dropping oversized thinking", () => {
    const projector = new ChatStreamSecretProjector();

    for (let index = 0; index < 100; index += 1) {
      projector.project({
        type: "thinking_delta",
        sessionId: "session-1",
        turnId: "turn-1",
        delta: "abcdefghijklmnopqrst",
      } satisfies ChatStreamChunkDraft);
    }

    expect(
      projector.projectAll({
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "message-1",
        content: "Final answer",
      } satisfies ChatStreamChunkDraft),
    ).toEqual([
      expect.objectContaining({ type: "thinking_delta", delta: "[REDACTED]" }),
      expect.objectContaining({ type: "message_done" }),
    ]);
  });

  it("retains an unsafe credential prefix across non-text stream chunks", () => {
    const projector = new ChatStreamSecretProjector();

    expect(projector.project(deltaChunk("Authorization: Bearer hun"))).toMatchObject({ delta: "" });
    expect(
      projector.projectAll({
        type: "usage",
        sessionId: "session-1",
        turnId: "turn-1",
        usage: { inputTokens: 1, outputTokens: 1 },
      } satisfies ChatStreamChunkDraft),
    ).toEqual([expect.objectContaining({ type: "usage" })]);
    expect(projector.project(deltaChunk("ter2 "))).toMatchObject({ delta: "" });
    expect(
      projector.project({
        type: "message_done",
        sessionId: "session-1",
        turnId: "turn-1",
        messageId: "message-1",
        content: "Authorization: Bearer hunter2",
      } satisfies ChatStreamChunkDraft),
    ).toMatchObject({ type: "message_done", content: "Authorization: [REDACTED]" });
  });

  it("releases completed credential expressions and code declarations before terminal", () => {
    const cases = [
      "password: string; ",
      "password: hunter2 okay ",
      "Authorization: Bearer hunter2\nsafe ",
      "{ token: token } ",
      "apiKey=hunter2\nsafe ",
      "tool --api-key hunter2 END ",
      "apiKey: |\n  yaml-secret\nnext ",
    ];

    for (const content of cases) {
      const projector = new ChatStreamSecretProjector();
      expect(projector.project(deltaChunk(content))).toMatchObject({ delta: redactSecretText(content).value });
    }
  });
});

function joinDeltas(chunks: ChatStreamChunkDraft[]): string {
  return chunks.map((chunk) => (chunk.type === "delta" ? chunk.delta : "")).join("");
}

function traceUpdate(phase: "checking" | "continuing"): ChatStreamChunkDraft {
  return {
    type: "trace_update",
    sessionId: "session-1",
    turnId: "turn-1",
    trace: { turnId: "turn-1", assistantMessageId: "message-1", routing: { finishedWork: { phase, things: [] } } },
  } as unknown as ChatStreamChunkDraft;
}

function deltaChunk(delta: string): ChatStreamChunkDraft {
  return {
    type: "delta",
    sessionId: "session-1",
    turnId: "turn-1",
    messageId: "message-1",
    delta,
  };
}
