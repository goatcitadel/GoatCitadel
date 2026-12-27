import { beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("./client-core.js", () => ({ request: api.request }));

import { fetchChatTurnWorkPassport } from "./work-passport.js";

beforeEach(() => {
  api.request.mockReset();
});

it("reads what was recorded with one reply, in its own workspace", async () => {
  const answer = { sessionId: "chat/1", turnId: "turn 1", workspaceId: "shop", workPassport: null };
  api.request.mockResolvedValue(answer);

  await expect(fetchChatTurnWorkPassport("chat/1", "turn 1", "shop")).resolves.toEqual(answer);

  expect(api.request.mock.calls).toEqual([
    ["/api/v1/chat/sessions/chat%2F1/turns/turn%201/work-passport?workspaceId=shop"],
  ]);
});
