// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { CockpitNavigationProvider } from "../../app/CockpitNavigationProvider";
import { __resetSessionDraftsForTests } from "../../../features/native-routes/library/session-drafts";
import { getDirtySectionActions, getDirtySectionKeys } from "../../../features/native-routes/library/use-form-dirty";
import { YourWorkSettings } from "./YourWorkSettings";

const api = vi.hoisted(() => ({ read: vi.fn(), save: vi.fn(), settings: vi.fn() }));
vi.mock("@goatcitadel/mission-control-shared/api/work-passport", () => ({
  fetchWorkPassportBaseline: api.read,
  updateWorkPassportBaseline: api.save,
}));
vi.mock("@goatcitadel/mission-control-shared/api/client", () => ({ fetchSettings: api.settings }));

let root: Root, container: HTMLDivElement, client: QueryClient;
const saved = (primaryDomains: string[], roleLabel?: string, revision = 3) => ({
  workspaceId: "shop",
  baseline: { configured: primaryDomains.length > 0, roleLabel, primaryDomains, revision },
});

beforeEach(() => {
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  api.settings.mockResolvedValue({ features: { chatWorkPassportV1Enabled: true } });
  api.read.mockResolvedValue(saved(["sales"], "Runs an online shop"));
  api.save.mockImplementation(async (input: { roleLabel?: string; primaryDomains: string[] }) =>
    saved(input.primaryDomains, input.roleLabel, 4),
  );
});
afterEach(() => {
  act(() => root.unmount());
  client.clear();
  container.remove();
  __resetSessionDraftsForTests();
  vi.resetAllMocks();
});

async function render(workspaceId = "shop") {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <CockpitNavigationProvider>
          <YourWorkSettings key={workspaceId} workspaceId={workspaceId} />
        </CockpitNavigationProvider>
      </QueryClientProvider>,
    ),
  );
}
async function shown() {
  await render();
  await vi.waitFor(() => expect(role()).toBeTruthy());
}
const role = () => container.querySelector<HTMLInputElement>('input:not([type="checkbox"])')!;
const boxes = () => [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
const nameOf = (input: HTMLInputElement) => input.closest("label")!.textContent!.trim();
const box = (name: string) => boxes().find((input) => nameOf(input) === name)!;
const chosen = () =>
  boxes()
    .filter((input) => input.checked)
    .map(nameOf);
const button = (name: string) =>
  [...container.querySelectorAll("button")].find((item) => item.textContent?.trim() === name);
const press = async (element: HTMLElement) => act(async () => element.click());
async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(role(), value);
    role().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("Your work", () => {
  it("shows what is saved for this workspace and saves what was changed", async () => {
    await shown();
    expect(api.read).toHaveBeenCalledWith("shop");
    expect(role().value).toBe("Runs an online shop");
    expect(role().maxLength).toBe(120);
    expect(boxes()).toHaveLength(16);
    expect(chosen()).toEqual(["Sales"]);
    expect(nameOf(boxes()[1]!)).toBe("Customer experience");
    expect(button("Save")!.disabled).toBe(true);

    await press(box("Design"));
    await type("  Runs a small online shop ");
    expect(container.textContent).toContain("Unsaved changes");
    expect(button("Save")!.disabled).toBe(false);
    await press(button("Save")!);

    expect(api.save).toHaveBeenCalledWith({
      workspaceId: "shop",
      roleLabel: "Runs a small online shop",
      primaryDomains: ["design", "sales"],
      expectedBaseline: { roleLabel: "Runs an online shop", primaryDomains: ["sales"] },
    });
    await vi.waitFor(() => expect(container.textContent).toContain("Saved. It applies from your next message."));
    expect(role().value).toBe("Runs a small online shop");
    expect(chosen()).toEqual(["Design", "Sales"]);
    expect(button("Save")!.disabled).toBe(true);
    expect(container.textContent).not.toContain("Unsaved changes");
  });

  it("doesn't ask the page to scroll to it: its address is the tab's own, and the tabs would be hidden", async () => {
    await shown();
    expect(container.querySelector("[data-cockpit-scroll-target]")).toBeNull();
  });

  it("removes the description and every field when both are cleared, and says nothing is compared then", async () => {
    await shown();
    expect(container.textContent).not.toContain("Without a field");
    await type("");
    await press(box("Sales"));
    expect(container.textContent).toContain("Without a field, GoatCitadel has nothing to compare your messages with.");
    await press(button("Save")!);
    expect(api.save).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "shop", roleLabel: undefined, primaryDomains: [] }),
    );
  });

  it("takes up to eight fields, and says why the rest can't be chosen", async () => {
    const eight = ["administration", "design", "engineering", "finance", "legal", "marketing", "research", "sales"];
    api.read.mockResolvedValue(saved(eight));
    await shown();
    expect(boxes().filter((input) => input.disabled)).toHaveLength(8);
    const group = container.querySelector("fieldset")!;
    const help = () => document.getElementById(group.getAttribute("aria-describedby")!)!.textContent;
    expect(help()).toContain("That's all eight. Clear one to choose another.");
    await press(box("Legal"));
    expect(boxes().some((input) => input.disabled)).toBe(false);
    expect(help()).not.toContain("That's all eight.");
  });

  it("says the fields aren't compared while that feature is off, with the way to its switch", async () => {
    api.settings.mockResolvedValue({ features: { chatWorkPassportV1Enabled: false } });
    await shown();
    await vi.waitFor(() => expect(container.textContent).toContain("aren't compared with your messages"));
    const link = container.querySelector<HTMLAnchorElement>("a")!;
    expect(new URL(link.href).hash).toBe("#feature-switch-chat-work-passport");
    // The model is still told both, so they stay editable.
    expect(role().disabled).toBe(false);
  });

  it("offers another try when the saved entries can't be read, and never an empty form in their place", async () => {
    api.read.mockRejectedValueOnce(new Error("Request failed"));
    await render();
    await vi.waitFor(() => expect(button("Try again")).toBeTruthy());
    expect(role()).toBeNull();
    expect(button("Save")).toBeUndefined();
    await press(button("Try again")!);
    await vi.waitFor(() => expect(role().value).toBe("Runs an online shop"));
  });

  it("keeps the button, and the keyboard's place on it, while it tries again", async () => {
    let answer!: (value: unknown) => void;
    api.read.mockRejectedValueOnce(new Error("Request failed"));
    api.read.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await render();
    await vi.waitFor(() => expect(button("Try again")).toBeTruthy());
    const again = button("Try again")!;
    again.focus();
    await press(again);
    await vi.waitFor(() => expect(container.querySelector("[aria-busy]")).toBe(again));
    expect(document.activeElement).toBe(again);
    await act(async () => answer(saved(["sales"])));
    await vi.waitFor(() => expect(chosen()).toEqual(["Sales"]));
  });

  it("keeps the edits and shows why when saving is refused", async () => {
    const reason = "The description of what you do looks like a password or key, so nothing was saved.";
    api.save.mockRejectedValueOnce(
      new ApiRequestError("API error 400", {
        kind: "http",
        method: "PUT",
        path: "/api/v1/work-passport/baseline",
        status: 400,
        body: { error: reason, code: "FIELD_INVALID", details: { field: "roleLabel" } },
        bodyText: "",
      }),
    );
    await shown();
    await type("sk-abcdef");
    await press(button("Save")!);
    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toBe(reason));
    expect(role().value).toBe("sk-abcdef");
    expect(button("Save")!.disabled).toBe(false);
    await press(button("Save")!);
    await vi.waitFor(() => expect(container.textContent).toContain("Saved."));
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("keeps unsaved edits for a review before leaving, where they can be saved or dropped", async () => {
    await shown();
    await press(box("Design"));
    const key = getDirtySectionKeys().find((item) => item.includes("your-work"))!;
    expect(key).toContain("shop");
    expect(getDirtySectionActions(key)?.label).toBe("Your work");
    await act(async () => expect(await getDirtySectionActions(key)!.onSave!()).toBe(true));
    expect(api.save).toHaveBeenCalledTimes(1);

    await press(box("Legal"));
    await press(button("Undo changes")!);
    expect(chosen()).toEqual(["Design", "Sales"]);
    expect(button("Undo changes")).toBeUndefined();
  });

  it("asks before replacing what was saved somewhere else in the meantime", async () => {
    await shown();
    await press(box("Design"));
    api.read.mockResolvedValue(saved(["legal"], "Runs an online shop", 9));
    await act(async () => client.invalidateQueries());
    await vi.waitFor(() => expect(container.textContent).toContain("Your work was changed somewhere else"));
    expect(chosen()).toEqual(["Design", "Sales"]);
    await press(button("Show what's saved now")!);
    expect(chosen()).toEqual(["Legal"]);
    expect(container.textContent).not.toContain("somewhere else");
  });

  it("says nothing about a change when only the version it was saved under is a new one", async () => {
    // The first message in Chat gives a workspace its profile, and with it a version. Nobody saved anything here.
    api.read.mockResolvedValue({ workspaceId: "shop", baseline: { configured: false, primaryDomains: [] } });
    await shown();
    await type("Runs an online shop");
    api.read.mockResolvedValue(saved([], undefined, 1));
    await act(async () => {
      await client.invalidateQueries();
      // The page hears about a read a moment after it ended.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(api.read).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain("somewhere else");
    expect(role().value).toBe("Runs an online shop");
  });

  it("finds out about a change it hasn't seen when it saves, and asks before replacing it", async () => {
    api.save.mockRejectedValueOnce(
      new ApiRequestError("API error 409", {
        kind: "http",
        method: "PUT",
        path: "/api/v1/work-passport/baseline",
        status: 409,
        body: { error: "Your work was changed somewhere else, so nothing was saved.", code: "WRITE_CONFLICT" },
        bodyText: "",
      }),
    );
    await shown();
    await press(box("Design"));
    api.read.mockResolvedValue(saved(["legal"], "Runs a law firm", 9));
    const key = getDirtySectionKeys().find((item) => item.includes("your-work"))!;
    // Leaving the page with "Save" stays here too: there is something to decide now.
    await act(async () => expect(await getDirtySectionActions(key)!.onSave!()).toBe(false));

    await vi.waitFor(() => expect(container.textContent).toContain("Your work was changed somewhere else"));
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0);
    expect(container.textContent).not.toContain("Saved.");
    expect(chosen()).toEqual(["Design", "Sales"]);
    await press(button("Save")!);
    expect(api.save).toHaveBeenLastCalledWith({
      workspaceId: "shop",
      roleLabel: "Runs an online shop",
      primaryDomains: ["design", "sales"],
      expectedBaseline: { roleLabel: "Runs a law firm", primaryDomains: ["legal"] },
    });
    await vi.waitFor(() => expect(container.textContent).toContain("Saved. It applies from your next message."));
    expect(container.textContent).not.toContain("somewhere else");
  });

  it("doesn't call it saved when what somebody else saved is kept instead", async () => {
    api.save.mockRejectedValueOnce(
      new ApiRequestError("API error 409", { kind: "http", method: "PUT", path: "/x", status: 409 }),
    );
    await shown();
    await press(box("Design"));
    api.read.mockResolvedValue(saved(["legal"], "Runs a law firm", 9));
    await press(button("Save")!);
    await vi.waitFor(() => expect(button("Show what's saved now")).toBeTruthy());
    await press(button("Show what's saved now")!);
    expect(role().value).toBe("Runs a law firm");
    expect(chosen()).toEqual(["Legal"]);
    expect(container.textContent).not.toContain("Saved.");
  });
});
