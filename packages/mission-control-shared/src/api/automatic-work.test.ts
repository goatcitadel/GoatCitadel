import { beforeEach, expect, it, vi } from "vitest";
import { previewAutomaticChanges, setAutomaticWorkPaused, undoAutomaticChanges } from "./automatic-work";
import { ApiRequestError } from "./http-internal";

const request = vi.hoisted(() => vi.fn());
vi.mock("./client-core.js", () => ({ request }));

const SWITCH = "/api/v1/admin/autonomy/kill-switch";
const refused = (status: number) =>
  new ApiRequestError("refused", { kind: "http", method: "POST", path: SWITCH, status, body: {}, bodyText: "" });
/** A Gateway whose settings version moves whenever something else is saved. */
function gateway(revisions: number[], answers: Array<number | Error>) {
  request.mockImplementation(async (path: string) => {
    if (path !== SWITCH) return { revision: revisions.shift() };
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return { revision: answer };
  });
}
const sent = () =>
  request.mock.calls.filter(([path]) => path === SWITCH).map(([, init]) => JSON.parse((init as { body: string }).body));

beforeEach(() => request.mockReset());

it("sends the switch with the settings version the Gateway has now", async () => {
  gateway([7], [8]);
  expect(await setAutomaticWorkPaused(true)).toEqual({ revision: 8 });
  expect(sent()).toEqual([{ disabled: true, expectedRevision: 7 }]);
});

it("sends it once more when another setting was saved in between", async () => {
  gateway([7, 9], [refused(409), 10]);
  expect(await setAutomaticWorkPaused(true)).toEqual({ revision: 10 });
  expect(sent()).toEqual([
    { disabled: true, expectedRevision: 7 },
    { disabled: true, expectedRevision: 9 },
  ]);
});

it("reports any other failure, and a second refusal, at once", async () => {
  gateway([7], [refused(500)]);
  await expect(setAutomaticWorkPaused(false)).rejects.toMatchObject({ status: 500 });
  expect(sent()).toHaveLength(1);
  request.mockReset();
  gateway([7, 8], [refused(409), refused(409)]);
  await expect(setAutomaticWorkPaused(false)).rejects.toMatchObject({ status: 409 });
  expect(sent()).toHaveLength(2);
});

it("asks what an undo would do, and undoes exactly what was shown", async () => {
  request.mockResolvedValue({});
  await previewAutomaticChanges("2026-12-24T00:00:00.000Z");
  expect(request).toHaveBeenLastCalledWith("/api/v1/admin/autonomy/revert-preview?since=2026-12-24T00%3A00%3A00.000Z");
  const change = { kind: "curator_archive" as const, targetKey: "self:idle", occurredAt: "2026-12-24T01:00:00.000Z" };
  await undoAutomaticChanges({
    since: "2026-12-24T00:00:00.000Z",
    changes: [
      { ...change, auditId: "aa_2" },
      { ...change, auditId: "aa_1" },
    ],
  });
  const [path, init] = request.mock.lastCall!;
  expect(path).toBe("/api/v1/admin/autonomy/revert");
  expect(init.method).toBe("POST");
  expect(JSON.parse(init.body)).toEqual({ since: "2026-12-24T00:00:00.000Z", expectedAuditIds: ["aa_2", "aa_1"] });
});
