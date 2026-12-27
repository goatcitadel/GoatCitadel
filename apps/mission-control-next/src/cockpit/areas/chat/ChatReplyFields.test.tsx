// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WORK_PASSPORT_SCHEMA_VERSION, type WorkPassportDomain, type WorkPassportRecord } from "@goatcitadel/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CockpitNavigationProvider } from "../../app/CockpitNavigationProvider";
import { ChatReplyFields } from "./ChatReplyFields";

const api = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/work-passport", () => ({ fetchChatTurnWorkPassport: api.read }));

let root: Root, container: HTMLDivElement, client: QueryClient;
beforeEach(() => {
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  client = new QueryClient();
});
afterEach(() => {
  act(() => root.unmount());
  client.clear();
  container.remove();
  vi.resetAllMocks();
});

const ASKED = "The model was asked to back up important facts and to say what it isn't sure of.";

function recorded(
  boundary: WorkPassportRecord["boundary"],
  asked: WorkPassportDomain[],
  posture: WorkPassportRecord["review"]["posture"] = "independent_review",
): WorkPassportRecord {
  return {
    passportId: "work-passport-1",
    schemaVersion: WORK_PASSPORT_SCHEMA_VERSION,
    classificationMode: "deterministic_local_v1",
    baseline: { configured: true, primaryDomains: ["sales"] },
    taskSignals: asked.map((domain) => ({ domain, strength: "low", reasons: ["cues"] })),
    boundary,
    consequence: "moderate",
    review: { posture, reason: "Outside the baseline.", requirements: ["Have it reviewed."] },
    evidenceRequirements: [
      "Check key facts.",
      "Back up important facts with a source or evidence the reader can check.",
    ],
    actionPosture: "ready_for_review",
    limitations: ["Local signals."],
    operatorCorrectionAllowed: true,
  };
}

async function show(workPassport: WorkPassportRecord | null) {
  api.read.mockResolvedValue({ sessionId: "chat-1", turnId: "turn-1", workspaceId: "shop", workPassport });
  await render();
  await settled("success");
}
/** The answer is in, and the page has had its turn to show it. */
async function settled(status: "success" | "error") {
  await vi.waitFor(() => expect(client.getQueryCache().getAll()[0]?.state.status).toBe(status));
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
}
const render = () =>
  act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <CockpitNavigationProvider>
          <ChatReplyFields sessionId="chat-1" turnId="turn-1" workspaceId="shop" />
        </CockpitNavigationProvider>
      </QueryClientProvider>,
    ),
  );

describe("a reply outside someone's usual fields", () => {
  it("names the field and what the model was asked to do about it", async () => {
    await show(recorded("cross_domain", ["legal"]));

    expect(api.read).toHaveBeenCalledWith("chat-1", "turn-1", "shop");
    expect(container.querySelector("h3")?.textContent).toBe("Your fields");
    expect(container.querySelector("p")?.textContent).toBe(`Outside your usual fields: legal. ${ASKED}`);
    const link = container.querySelector("a");
    expect(link?.textContent).toBe("Change your fields");
    expect(link?.getAttribute("href")).toBe("/settings/general?shell=cockpit#your-work");
  });

  it("names only the fields that aren't yours when the message touched both", async () => {
    await show(recorded("mixed", ["sales", "human_resources", "finance"]));

    expect(container.querySelector("p")?.textContent).toBe(
      `Partly outside your usual fields: human resources and finance. ${ASKED}`,
    );
  });

  it.each<[string, WorkPassportDomain[], string]>([
    ["healthcare", ["healthcare"], "someone who works in healthcare"],
    [
      "finance and legal",
      ["finance", "legal", "marketing"],
      "someone who works in finance and someone who works in legal",
    ],
  ])("asks for a person from each field where a wrong answer can do harm: %s", async (_fields, asked, people) => {
    await show(recorded("cross_domain", asked, "domain_expert_required"));

    expect(container.querySelector("p")?.textContent).toContain(
      `. ${ASKED} Have ${people} check the reply before you act on it.`,
    );
  });

  it("asks for nobody when the field that needs care is the person's own", async () => {
    const record = recorded("mixed", ["marketing", "finance"], "domain_expert_required");
    await show({ ...record, baseline: { configured: true, primaryDomains: ["finance"] } });

    expect(container.querySelector("p")?.textContent).toBe(`Partly outside your usual fields: marketing. ${ASKED}`);
  });

  it("doesn't say that the model was asked for sources when that wasn't recorded with the reply", async () => {
    await show({ ...recorded("cross_domain", ["marketing"]), evidenceRequirements: ["Check key facts."] });

    expect(container.querySelector("p")?.textContent).toBe(
      "Outside your usual fields: marketing. The model was asked to say what it isn't sure of.",
    );
  });

  it.each([
    ["nothing was recorded", null],
    ["the message was inside your fields", recorded("within_baseline", ["sales"])],
    ["no field was recognised in the message", recorded("generic_or_unclear", [])],
    [
      "you had not chosen any field",
      { ...recorded("baseline_not_configured", ["legal"]), baseline: { configured: false, primaryDomains: [] } },
    ],
  ])("says nothing when %s", async (_case, workPassport) => {
    await show(workPassport);
    expect(container.textContent).toBe("");
  });

  it("says nothing when the record can't be read, and doesn't keep asking", async () => {
    api.read.mockRejectedValue(new Error("offline"));
    await render();
    await settled("error");

    expect(container.textContent).toBe("");
    expect(api.read).toHaveBeenCalledTimes(1);
  });
});
