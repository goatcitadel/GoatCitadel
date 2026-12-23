import { afterEach, describe, expect, it } from "vitest";
import type {
  ChatDelegateResponse,
  ChatDelegateSuggestResponse,
  ChatDelegationRunDetail,
  DurableChildWatcherRecord,
  DurableRunRecord,
} from "@goatcitadel/contracts";
import { buildApp } from "./app.js";
import { startFakeOpenAiCompatibleServer, type FakeOpenAiServer } from "./test/fake-openai-server.js";
import {
  configureGateway,
  createDeferred,
  mutationHeaders,
  operatorHeaders,
  pollFor,
  readDurableRun,
  readThread,
  restoreGatewayEnvironment,
  routePreflight,
  sendPayload,
  successfulStreamResponse,
} from "./test/local-delegation-gateway.js";

let fakeProvider: FakeOpenAiServer | undefined;
let releaseChild: (() => void) | undefined;

describe("supervised profile-free local delegation public admission", { timeout: 180_000 }, () => {
  afterEach(async () => {
    releaseChild?.();
    releaseChild = undefined;
    await fakeProvider?.close();
    fakeProvider = undefined;
    await restoreGatewayEnvironment();
  });

  it.each([false, true])(
    "preserves one real local child across observation and acceptance replay (cancel=%s)",
    async (cancel) => {
      const held = createDeferred<void>();
      releaseChild = () => held.resolve();
      let childDispatches = 0;
      fakeProvider = await startFakeOpenAiCompatibleServer(async (request) => {
        if (request.method === "GET" && request.path === "/v1/models") {
          return { body: { data: [{ id: "fake-chat", object: "model", owned_by: "test" }] } };
        }
        if (request.method !== "POST" || request.path !== "/v1/chat/completions") {
          return { status: 404, body: { error: "Unknown fixture endpoint" } };
        }
        const requestBody = (request.body ?? {}) as Record<string, unknown>;
        if (requestBody.stream === true && JSON.stringify(requestBody).includes("LOCAL_CHILD_HOLD")) {
          childDispatches += 1;
          await held.promise;
        }
        return successfulStreamResponse(request, childDispatches ? "CHILD_OK" : "PARENT_OK");
      });
      configureGateway(fakeProvider.baseUrl);
      const app = await buildApp();
      try {
        const created = await app.inject({
          method: "POST",
          url: "/api/v1/chat/sessions",
          headers: mutationHeaders("local-parent"),
          payload: { title: "Supervised local parent" },
        });
        expect(created.statusCode, created.body).toBe(201);
        const sessionId = created.json<{ sessionId: string }>().sessionId;
        const preflight = await routePreflight(app, sessionId, "Reply PARENT_OK", "local-parent-preflight");
        const sent = await app.inject({
          method: "POST",
          url: `/api/v1/chat/sessions/${sessionId}/agent-send/stream`,
          headers: mutationHeaders("local-parent-send"),
          payload: sendPayload("Reply PARENT_OK", preflight),
        });
        expect(sent.statusCode, sent.body).toBe(200);
        const thread = await readThread(app, sessionId);
        const parentRunId = thread.turns.find((turn) => turn.trace.status === "completed")?.trace.durable?.runId;
        expect(parentRunId).toBeTruthy();
        const parentRun = await readDurableRun(app, parentRunId!);
        expect(parentRun.payload).not.toHaveProperty("capabilityProfileId");
        const objective = "LOCAL_CHILD_HOLD: produce one short analysis";
        const suggestion = await app.inject({
          method: "POST",
          url: `/api/v1/chat/sessions/${sessionId}/delegate/suggest`,
          headers: mutationHeaders("local-suggest"),
          payload: { objective, roles: ["Researcher"], mode: "sequential" },
        });
        expect(suggestion.statusCode, suggestion.body).toBe(200);
        const payload = {
          objective,
          roles: ["Researcher"],
          mode: "sequential",
          policyRunId: parentRunId,
          suggestionId: suggestion.json<ChatDelegateSuggestResponse>().suggestion.suggestionId,
        };
        const acceptance = app.inject({
          method: "POST",
          url: `/api/v1/chat/sessions/${sessionId}/delegate/accept`,
          headers: mutationHeaders("local-accept"),
          payload,
        });
        void acceptance.catch(() => undefined);
        const watchers = await pollFor(
          async () => {
            const result = await app.inject({
              method: "GET",
              url: `/api/v1/durable/runs/${parentRunId}/child-watchers`,
              headers: operatorHeaders(),
            });
            expect(result.statusCode, result.body).toBe(200);
            const items = result.json<{ items: DurableChildWatcherRecord[] }>().items;
            if (items[0]) {
              const child = await readDurableRun(app, items[0].childRunId);
              if (["failed", "dead_letter", "cancelled"].includes(child.status))
                throw new Error(
                  "Child failed: " +
                    JSON.stringify({ runId: child.runId, status: child.status, lastError: child.lastError }),
                );
            }
            return items;
          },
          (items) => items.length === 1 && childDispatches === 1,
          "one bound child and one live provider dispatch",
        );
        const watcher = watchers[0]!;
        expect(watcher.source).toBe("chat_delegation");
        const runId = String(watcher.metadata.delegationRunId);
        const detail = await app.inject({
          method: "GET",
          url: `/api/v1/chat/sessions/${sessionId}/delegations/${runId}`,
          headers: operatorHeaders(),
        });
        expect(detail.statusCode, detail.body).toBe(200);
        const step = detail.json<ChatDelegationRunDetail>().steps[0]!;
        expect(step).toMatchObject({
          status: "running",
          durableRunId: watcher.childRunId,
          childSessionId: watcher.metadata.childSessionId,
        });
        const child = await readDurableRun(app, watcher.childRunId);
        expect(child.status).toBe("running");
        expect(child.payload).toMatchObject({
          version: "chat.turn.execute.v2",
          sessionId: step.childSessionId,
          turnId: watcher.metadata.childTurnId,
          request: { parentDelegationStepId: step.stepId, policyRunId: runId },
        });
        expect(child.payload).not.toHaveProperty("capabilityProfileId");
        expect(child.metadata).not.toHaveProperty("remoteWorkerChatContextSha256");
        for (const action of ["detach", "reattach"]) {
          const result = await app.inject({
            method: "POST",
            url: `/api/v1/durable/child-watchers/${watcher.watcherId}/${action}`,
            headers: mutationHeaders(`local-${action}`),
            payload: {},
          });
          expect(result.statusCode, result.body).toBe(200);
          expect((await readDurableRun(app, watcher.childRunId)).status).toBe("running");
          expect(childDispatches).toBe(1);
        }
        if (cancel) {
          const cancellation = await app.inject({
            method: "POST",
            url: `/api/v1/durable/runs/${child.runId}/cancel`,
            headers: mutationHeaders("local-cancel"),
            payload: {},
          });
          expect(cancellation.statusCode, cancellation.body).toBe(200);
          expect(cancellation.json<DurableRunRecord>()).toMatchObject({ runId: child.runId, status: "cancelled" });
        } else {
          releaseChild();
          releaseChild = undefined;
        }
        const accepted = await acceptance;
        expect(accepted.statusCode, accepted.body).toBe(200);
        expect(accepted.json<ChatDelegateResponse>()).toMatchObject({ runId, status: cancel ? "failed" : "completed" });
        if (cancel) {
          expect((await readDurableRun(app, child.runId)).status).toBe("cancelled");
          const cancelledDetail = await app.inject({
            method: "GET",
            url: `/api/v1/chat/sessions/${sessionId}/delegations/${runId}`,
            headers: operatorHeaders(),
          });
          expect(cancelledDetail.json<ChatDelegationRunDetail>().steps[0]).toMatchObject({
            stepId: step.stepId,
            childTurnId: step.childTurnId,
            durableRunId: child.runId,
            status: "cancelled",
          });
        }
        const replay = await app.inject({
          method: "POST",
          url: `/api/v1/chat/sessions/${sessionId}/delegate/accept`,
          headers: mutationHeaders("local-accept-replay"),
          payload,
        });
        expect(replay.statusCode, replay.body).toBe(200);
        expect(replay.json<ChatDelegateResponse>()).toMatchObject({ runId, status: cancel ? "failed" : "completed" });
        expect(childDispatches).toBe(1);
        const other = await app.inject({
          method: "POST",
          url: "/api/v1/chat/sessions",
          headers: mutationHeaders("local-other"),
          payload: { title: "Foreign parent" },
        });
        const foreign = await app.inject({
          method: "POST",
          url: `/api/v1/chat/sessions/${other.json<{ sessionId: string }>().sessionId}/delegate/accept`,
          headers: mutationHeaders("local-foreign"),
          payload,
        });
        expect(foreign.statusCode, foreign.body).toBe(409);
        expect(childDispatches).toBe(1);
      } finally {
        releaseChild?.();
        releaseChild = undefined;
        await app.close();
      }
    },
  );
});
