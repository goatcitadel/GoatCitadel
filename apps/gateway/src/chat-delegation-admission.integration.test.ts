import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BUILTIN_AGENT_PROFILES,
  type AgentProfileRecord,
  type ChatDelegateResponse,
  type ChatDelegationRunDetail,
  type ChatThreadResponse,
} from "@goatcitadel/contracts";
import { buildApp } from "./app.js";
import {
  startFakeOpenAiCompatibleServer,
  type FakeOpenAiRequest,
  type FakeOpenAiResponse,
  type FakeOpenAiServer,
} from "./test/fake-openai-server.js";
import {
  configureGateway,
  mutationHeaders,
  operatorHeaders,
  pollFor,
  readThread,
  restoreGatewayEnvironment,
  routePreflight,
  sendPayload,
  successfulStreamResponse,
} from "./test/local-delegation-gateway.js";

/** Requests here carry only what Mission Control sends. In particular, no test hands the Gateway a durable parent id. */
describe("delegation started from an ordinary Chat", { timeout: 60_000 }, () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let fakeProvider: FakeOpenAiServer;
  let workspaceRoot: string;
  let nextKey = 0;
  const key = (label: string) => `${label}-${(nextKey += 1)}`;

  beforeAll(async () => {
    fakeProvider = await startFakeOpenAiCompatibleServer(answerAsModel);
    configureGateway(fakeProvider.baseUrl);
    workspaceRoot = path.join(process.env.GOATCITADEL_ROOT_DIR!, "workspace");
    app = await buildApp();
  }, 90_000);

  afterAll(async () => {
    await app?.close();
    await fakeProvider?.close();
    await restoreGatewayEnvironment();
  });

  it("runs under the chat's latest turn, and again with a different plan from the same turn", async () => {
    const sessionId = await createChat();
    const parentRunId = await sendTurn(sessionId);

    const first = await delegate(sessionId, { objective: "Draft the release notes", roles: ["Coder"] });
    expectCompleted(first);
    const coder = BUILTIN_AGENT_PROFILES.find((profile) => profile.roleId === "coder")!;
    expect(fakeProvider.requests.some((request) => request.rawBody.includes(coder.specialist.verification))).toBe(true);
    expect(await readDelegation(sessionId, first.runId)).toMatchObject({ parentRunId });

    const second = await delegate(sessionId, { objective: "Review the release notes", roles: ["Reviewer"] });
    expectCompleted(second);
    expect(second.runId).not.toBe(first.runId);
    expect(await readDelegation(sessionId, second.runId)).toMatchObject({ parentRunId });
  });

  it("uses only the chosen profile in the provider task and keeps prior step instructions after an edit", async () => {
    const sessionId = await createChat();
    await sendTurn(sessionId);
    const specialist = { ...BUILTIN_AGENT_PROFILES[0]!.specialist, handoff: "Include a dependency matrix." };
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/agents",
      headers: mutationHeaders(key("create-role")),
      payload: {
        roleId: "integration-designer",
        name: "Integration designer",
        title: "Designer",
        summary: "Plans integrations",
        defaultTools: ["invented.tool"],
        specialist,
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const profile = created.json<AgentProfileRecord>();
    const payload = { roles: [profile.roleId], objective: "Compare integration approaches." };
    const selectedSpecialist = { agentId: profile.agentId, roleId: profile.roleId, updatedAt: profile.updatedAt };
    const suggestion = await post(`${sessionId}/delegate/suggest`, { ...payload, selectedSpecialist });
    expect(suggestion.statusCode, suggestion.body).toBe(200);
    expect(suggestion.json().suggestion).toMatchObject({ ...payload, selectedSpecialist });
    const start = fakeProvider.requests.length;
    const first = await delegate(sessionId, { ...payload, selectedSpecialist });
    expectCompleted(first);
    const requests = fakeProvider.requests
      .slice(start)
      .map((request) => request.rawBody)
      .join("\n");
    expect(requests).toContain(specialist.handoff);
    expect(requests).not.toContain("invented.tool");
    const url = `/api/v1/agents/${profile.agentId}`;
    const next = { ...specialist, handoff: "Provide a diagram of the interfaces." };
    const edit = await app.inject({
      method: "PATCH",
      url,
      headers: mutationHeaders(key("edit-role")),
      payload: { specialist: next, expectedUpdatedAt: profile.updatedAt },
    });
    expect(edit.statusCode, edit.body).toBe(200);
    const again = fakeProvider.requests.length;
    const stale = await post(`${sessionId}/delegate`, { ...payload, selectedSpecialist });
    expect(stale.statusCode, stale.body).toBe(409);
    const wrongPlan = await post(`${sessionId}/delegate/accept`, { ...payload, selectedSpecialist, roles: ["coder"] });
    expect(wrongPlan.statusCode, wrongPlan.body).toBe(409);
    const invalid = await post(`${sessionId}/delegate/suggest`, {
      ...payload,
      selectedSpecialist: { ...selectedSpecialist, instructions: next },
    });
    expect(invalid.statusCode).toBe(400);
    expect(fakeProvider.requests.slice(again).some((request) => request.rawBody.includes("[Subagent Task]"))).toBe(
      false,
    );
    expectCompleted(await delegate(sessionId, payload));
    const later = fakeProvider.requests
      .slice(again)
      .map((request) => request.rawBody)
      .join("\n");
    expect(later).toContain(next.handoff);
    expect(later).not.toContain(specialist.handoff);
    const original = await app.inject({
      method: "GET",
      url: `/api/v1/chat/sessions/${sessionId}/delegations/${first.runId}`,
      headers: operatorHeaders(),
    });
    expect(original.statusCode, original.body).toBe(200);
    const snapshot = original.json<ChatDelegationRunDetail>().steps[0]?.instructionSnapshot;
    expect(snapshot?.specialist?.instructions).toEqual(specialist);
    const version = await app.inject({ method: "GET", url: `${url}/revisions/1`, headers: operatorHeaders() });
    const db = new DatabaseSync(path.join(process.env.GOATCITADEL_ROOT_DIR!, "data", "index.db"), { readOnly: true });
    try {
      const row = db
        .prepare(
          "SELECT agent_id, agent_revision, config_sha256, origin, session_id FROM agent_executions WHERE step_id = ?",
        )
        .get(original.json<ChatDelegationRunDetail>().steps[0]!.stepId);
      expect({ ...row }).toEqual({
        agent_id: profile.agentId,
        agent_revision: 1,
        config_sha256: version.json<{ sha256: string }>().sha256,
        origin: "delegated",
        session_id: sessionId,
      });
    } finally {
      db.close();
    }
    const archive = await app.inject({
      method: "POST",
      url: `${url}/archive`,
      headers: mutationHeaders(key("archive-role")),
      payload: {},
    });
    expect(archive.statusCode).toBe(200);
    const afterArchiving = fakeProvider.requests.length;
    const refused = await post(`${sessionId}/delegate/accept`, payload);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(fakeProvider.requests.slice(afterArchiving).some((request) => request.rawBody.includes(next.handoff))).toBe(
      false,
    );
  });

  it("keeps the roles of a sequential plan separate in the model requests", async () => {
    const sessionId = await createChat();
    await sendTurn(sessionId);
    const start = fakeProvider.requests.length;
    const result = await delegate(sessionId, { objective: "Assess the proposed update.", roles: ["QA", "Ops"] });
    expect(result.steps.map((step) => [step.role, step.status])).toEqual([
      ["qa", "completed"],
      ["ops", "completed"],
    ]);
    const requests = fakeProvider.requests.slice(start).map((request) => request.rawBody);
    for (const [role, other] of [
      ["qa", "ops"],
      ["ops", "qa"],
    ]) {
      const own = BUILTIN_AGENT_PROFILES.find((seed) => seed.roleId === role)!.specialist;
      const unrelated = BUILTIN_AGENT_PROFILES.find((seed) => seed.roleId === other)!.specialist;
      const calls = requests.filter((body) => body.includes(`Assigned role: ${role}`));
      expect(calls.join("\n")).toContain(own.verification);
      expect(calls.join("\n")).not.toContain(unrelated.verification);
    }
  });

  it("gives a worker its own role, not the agent of the chat that delegated", async () => {
    const sessionId = await createChat();
    const ops = BUILTIN_AGENT_PROFILES.find((seed) => seed.roleId === "ops")!;
    const qa = BUILTIN_AGENT_PROFILES.find((seed) => seed.roleId === "qa")!;
    const prefsUrl = `/api/v1/chat/sessions/${sessionId}/prefs`;
    const prefs = await app.inject({ method: "GET", url: prefsUrl, headers: operatorHeaders() });
    const chosen = await app.inject({
      method: "PATCH",
      url: prefsUrl,
      headers: mutationHeaders(key("choose-agent")),
      payload: { agentId: ops.agentId, expectedRevision: prefs.json<{ revision: number }>().revision },
    });
    expect(chosen.statusCode, chosen.body).toBe(200);
    const start = fakeProvider.requests.length;
    await sendTurn(sessionId);
    expect(fakeProvider.requests.slice(start).some(({ rawBody }) => rawBody.includes(ops.specialist.approach))).toBe(
      true,
    );
    const delegated = fakeProvider.requests.length;
    expectCompleted(await delegate(sessionId, { objective: "Check the release", roles: ["QA"] }));
    const worker = fakeProvider.requests
      .slice(delegated)
      .map(({ rawBody }) => rawBody)
      .filter((body) => body.includes("[Subagent Task]"))
      .join("\n");
    expect(worker).toContain(qa.specialist.approach);
    expect(worker).not.toContain(ops.specialist.approach);
  });

  it("runs when the request is scoped to the chat's previous delegation", async () => {
    const sessionId = await createChat();
    const parentRunId = await sendTurn(sessionId);
    const first = await delegate(sessionId, { objective: "Implement it", roles: ["Coder"] });

    const next = await delegate(sessionId, {
      objective: "Test it",
      roles: ["QA"],
      policyRunId: first.runId,
      policyTaskId: first.taskId,
    });

    expectCompleted(next);
    expect(await readDelegation(sessionId, next.runId)).toMatchObject({ parentRunId });
  });

  it("runs from the /delegate command", async () => {
    const sessionId = await createChat();
    await sendTurn(sessionId);

    const response = await post(`${sessionId}/commands/parse`, {
      commandText: "/delegate researcher :: Summarise the options",
      surface: "chat",
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json<{ message: string }>().message).toMatch(/completed with 1 steps/u);
  });

  it("asks for a first message when the chat has no turn to delegate from", async () => {
    const sessionId = await createChat();

    const response = await post(`${sessionId}/delegate`, { objective: "Do it", roles: ["Coder"], mode: "sequential" });

    expect(response.statusCode, response.body).toBe(409);
    expect(response.body).toContain("Send a message in this chat first");
  });

  it.each(["Researcher", "Coder"])("runs a %s in a project that is a Git repository", async (role) => {
    const projectPath = path.join(workspaceRoot, `git-${role}`);
    writeProjectFile(projectPath);
    initializeRepository(projectPath);
    const sessionId = await createChat();
    await bindProject(sessionId, `git-${role}`);
    await sendTurn(sessionId);

    const result = await delegate(sessionId, { objective: "Look at the project", roles: [role] });

    expectCompleted(result);
    expect(result.steps[0]).toMatchObject({
      scopeControl: { workingPath: ".", approvedPaths: ["."] },
      workResult: { disposition: "completed" },
    });
  });

  it("asks before delegating, then runs the plan the operator confirms", async () => {
    const sessionId = await createChat();
    const content = "Ask the researcher agent to summarise the migration options.";
    const researcher = BUILTIN_AGENT_PROFILES.find((seed) => seed.roleId === "researcher")!;
    const start = fakeProvider.requests.length;
    const preflight = await routePreflight(app, sessionId, content, key("preflight"), "ask_when_useful");
    // The stream stays open while the turn waits for an answer, so it is collected at the end.
    const stream = post(`${sessionId}/agent-send/stream`, sendPayload(content, preflight, "ask_when_useful"));
    const waiting = latestTrace(
      await pollFor(
        () => readThread(app, sessionId),
        (thread) => thread.turns.at(-1)?.trace.status === "waiting_for_user_input",
        "the delegation question",
        15_000,
      ),
    );
    expect(waiting.pendingUserInput).toMatchObject({ title: "Delegate this task?" });
    const receivedInstructions = () =>
      fakeProvider.requests
        .slice(start)
        .some((request) => request.rawBody.includes(researcher.specialist.verification));
    expect(receivedInstructions()).toBe(false);

    const answered = await post(
      `${sessionId}/turns/${waiting.turnId}/user-input/${waiting.pendingUserInput!.promptId}/respond`,
      { response: { kind: "single_select", optionId: "run_plan" } },
    );
    expect(answered.statusCode, answered.body).toBe(200);

    const settled = await pollFor(
      () => readThread(app, sessionId),
      (thread) => ["completed", "failed", "cancelled"].includes(latestTrace(thread).status),
      "the confirmed delegation to finish",
      30_000,
    );
    expect((await stream).statusCode).toBe(200);
    expect(latestTrace(settled)).toMatchObject({ status: "completed" });
    expect(settled.turns.at(-1)?.assistantMessage?.content).toContain("CHILD_OK");
    expect(receivedInstructions()).toBe(true);
  });

  // Last: it turns the whole Gateway root into a repository, as in a source checkout.
  it("runs in a project that only sits inside someone else's repository", async () => {
    initializeRepository(process.env.GOATCITADEL_ROOT_DIR!);
    writeProjectFile(path.join(workspaceRoot, "nested"));
    const sessionId = await createChat();
    await bindProject(sessionId, "nested");
    await sendTurn(sessionId);

    expectCompleted(await delegate(sessionId, { objective: "Look at the project", roles: ["Researcher"] }));
  });

  async function post(pathname: string, payload: Record<string, unknown>) {
    return await app.inject({
      method: "POST",
      url: `/api/v1/chat/sessions/${pathname}`,
      headers: mutationHeaders(key("post")),
      payload,
    });
  }

  async function createChat(): Promise<string> {
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/chat/sessions",
      headers: mutationHeaders(key("chat")),
      payload: { title: "Delegation admission" },
    });
    expect(created.statusCode, created.body).toBe(201);
    return created.json<{ sessionId: string }>().sessionId;
  }

  async function bindProject(sessionId: string, workspacePath: string): Promise<void> {
    const project = await app.inject({
      method: "POST",
      url: "/api/v1/chat/projects",
      headers: mutationHeaders(key("project")),
      payload: { name: workspacePath, workspacePath },
    });
    expect(project.statusCode, project.body).toBe(201);
    const { projectId } = project.json<{ projectId: string }>();
    const refused = await post(`${sessionId}/project`, { projectId, expectedRevision: 1_000_000 });
    const expectedRevision = refused.json<{ details: { currentRevision: number } }>().details.currentRevision;
    const bound = await post(`${sessionId}/project`, { projectId, expectedRevision });
    expect(bound.statusCode, bound.body).toBe(200);
  }

  async function sendTurn(sessionId: string): Promise<string> {
    const content = "Reply PARENT_OK";
    const preflight = await routePreflight(app, sessionId, content, key("preflight"));
    const sent = await post(`${sessionId}/agent-send/stream`, sendPayload(content, preflight));
    expect(sent.statusCode, sent.body).toBe(200);
    const runId = latestTrace(await readThread(app, sessionId)).durable?.runId;
    expect(runId).toBeTruthy();
    return runId!;
  }

  async function delegate(sessionId: string, payload: Record<string, unknown>): Promise<ChatDelegateResponse> {
    const response = await post(`${sessionId}/delegate/accept`, { mode: "sequential", ...payload });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<ChatDelegateResponse>();
  }

  async function readDelegation(sessionId: string, runId: string): Promise<ChatDelegationRunDetail["run"]> {
    const response = await app.inject({
      method: "GET",
      url: `/api/v1/chat/sessions/${sessionId}/delegations/${runId}`,
      headers: operatorHeaders(),
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<ChatDelegationRunDetail>().run;
  }
});

function expectCompleted(result: ChatDelegateResponse): void {
  expect(result.steps.map((step) => ({ status: step.status, error: step.error }))).toEqual([{ status: "completed" }]);
  expect(result.status).toBe("completed");
}

function latestTrace(thread: ChatThreadResponse) {
  return thread.turns.at(-1)!.trace;
}

function writeProjectFile(projectPath: string): void {
  fs.mkdirSync(projectPath, { recursive: true });
  fs.writeFileSync(path.join(projectPath, "readme.md"), "Fixture\n", "utf8");
}

function initializeRepository(cwd: string): void {
  execFileSync("git", ["init"], { cwd, windowsHide: true, stdio: "ignore" });
}

/** A child reports its work only when its task tells it to, as a real model would. */
function answerAsModel(request: FakeOpenAiRequest): FakeOpenAiResponse {
  if (request.method === "GET" && request.path === "/v1/models") {
    return { body: { data: [{ id: "fake-chat", object: "model", owned_by: "test" }] } };
  }
  if (request.method !== "POST" || request.path !== "/v1/chat/completions") {
    return { status: 404, body: { error: "Unknown fixture endpoint" } };
  }
  const body = (request.body ?? {}) as {
    stream?: boolean;
    messages?: Array<{ role: string; content?: unknown }>;
    tools?: Array<{ function?: { name?: string } }>;
  };
  const task = body.messages
    ?.map((message) => (message.role === "user" ? JSON.stringify(message.content) : ""))
    .find((content) => content.includes("[Subagent Task]"));
  const canReport = body.tools?.some((tool) => tool.function?.name === "submit_work_result");
  const reported = body.messages?.some((message) => message.role === "tool");
  if (body.stream && task?.includes("submit_work_result") && canReport && !reported) return reportWork();
  return successfulStreamResponse(request, task ? "CHILD_OK" : "PARENT_OK");
}

function reportWork(): FakeOpenAiResponse {
  const args = { disposition: "completed", summary: "Looked at the project.", changedFiles: [], evidenceRefs: [] };
  return {
    sseFrames: [
      JSON.stringify({
        id: "report-work",
        model: "fake-chat",
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call-report",
                  type: "function",
                  function: { name: "submit_work_result", arguments: JSON.stringify(args) },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
      }),
      "[DONE]",
    ],
  };
}
