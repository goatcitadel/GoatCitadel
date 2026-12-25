import { __resetApprovalOperationAttemptsForTests } from "../inbox/approval-operation-attempts";
import { __resetSessionViewStateForTests } from "../../../hooks/use-session-view-state";
// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fetchFilesList, uploadFile } from "@goatcitadel/mission-control-shared/api/operators-agents-files";
import { ApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";
import { __resetSessionDraftsForTests } from "../../../features/native-routes/library/session-drafts";
import { LibraryFileUpload } from "./LibraryFileUpload";
import { formatAbsoluteTime } from "@goatcitadel/mission-control-shared/content/format";
import { prepareReadyDialogFixture } from "../../../test/ready-dialog-fixture";

prepareReadyDialogFixture();
vi.mock("@goatcitadel/mission-control-shared/api/operators-agents-files", () => ({
  fetchFilesList: vi.fn(),
  uploadFile: vi.fn(),
}));
let root: Root, container: HTMLDivElement, client: QueryClient;
beforeEach(() => {
  vi.resetAllMocks();
  __resetApprovalOperationAttemptsForTests();
  __resetSessionViewStateForTests();
  __resetSessionDraftsForTests();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.mocked(fetchFilesList).mockResolvedValue({ items: [] });
});
afterEach(() => {
  act(() => root.unmount());
  client.clear();
  container.remove();
});
async function click(name: string) {
  const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (node) => !node.closest('[aria-hidden="true"]') && (node.getAttribute("aria-label") ?? node.textContent) === name,
  )!;
  expect(button).toBeTruthy();
  await act(async () => button.click());
}
async function setup(path = "proof.txt") {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <LibraryFileUpload workspaceId="one" citadelId="personal" />
      </QueryClientProvider>,
    ),
  );
  if (!container.querySelector("textarea")) await click("Upload text file");
  for (const [selector, value] of [
    ['input:not([type="file"])', path],
    ["textarea", "proof"],
  ]) {
    const input = container.querySelector(selector!)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        selector !== "textarea" ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype,
        "value",
      )!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  await click("Review upload");
  await vi.waitFor(() => {
    expect(fetchFilesList).toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("Checking");
  });
}
const cta = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((node) => node.textContent === name);
it("retains a successful owner receipt inside the actual portal after query invalidation settles", async () => {
  vi.mocked(uploadFile).mockResolvedValue({ relativePath: "proof.txt", fullPath: "private", bytes: 5 });
  await setup();
  await click("Upload file");
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["library", "resources", "files"] });
  });
  await vi.waitFor(() => expect(client.isFetching()).toBe(0));
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.closest('[aria-hidden="true"]')).toBeNull();
  expect(dialog.textContent).toContain("GoatCitadel accepted proof.txt (5 B)");
  expect(dialog.textContent).not.toContain("private");
  expect(uploadFile).toHaveBeenCalledExactlyOnceWith("proof.txt", "proof", { expectAbsent: true });
  expect(cta("Upload file")).toBeUndefined();
  await click("Close");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(uploadFile).toHaveBeenCalledTimes(1);
});
async function choose(file: File) {
  const chooser = container.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(chooser, "files", { value: [file], configurable: true });
  await act(async () => {
    chooser.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
const pathInput = () => container.querySelector<HTMLInputElement>('input:not([type="file"])')!;
async function renderForm() {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <LibraryFileUpload workspaceId="one" citadelId="personal" />
      </QueryClientProvider>,
    ),
  );
  await click("Upload text file");
}
it("fills the path and the text from a chosen file", async () => {
  await renderForm();
  await choose(new File(["hello"], "note.txt"));
  await vi.waitFor(() => expect(container.querySelector("textarea")?.value).toBe("hello"));
  expect(pathInput().value).toBe("note.txt");
  expect(container.textContent).toContain("Or type the path and paste the text below.");
});

it.each(["select another file", "edit the draft", "discard the draft"])(
  "ignores a slow read after you %s",
  async (action) => {
    await renderForm();
    const file = new File(["stale"], "stale.txt");
    let finishRead!: (value: string) => void;
    const read = new Promise<string>((resolve) => {
      finishRead = resolve;
    });
    vi.spyOn(file, "text").mockReturnValue(read);
    await choose(file);
    if (action === "select another file") {
      await choose(new File(["fresh"], "fresh.txt"));
    } else if (action === "edit the draft") {
      const textarea = container.querySelector("textarea")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "manual");
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      });
    } else {
      await click("Discard upload draft");
    }
    await act(async () => finishRead("stale"));
    expect(pathInput().value).toBe(action === "select another file" ? "fresh.txt" : "");
    expect(container.querySelector("textarea")?.value).toBe(
      action === "select another file" ? "fresh" : action === "edit the draft" ? "manual" : "",
    );
  },
);
it("keeps a path that was already typed when a file is chosen", async () => {
  await renderForm();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(pathInput(), "docs/mine.txt");
    pathInput().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await choose(new File(["hello"], "note.txt"));
  await vi.waitFor(() => expect(container.querySelector("textarea")?.value).toBe("hello"));
  expect(pathInput().value).toBe("docs/mine.txt");
});
it("says why a chosen file was refused and leaves the form alone", async () => {
  await renderForm();
  await choose(new File(["a\u0000b"], "x.bin"));
  await vi.waitFor(() => expect(container.textContent).toContain("isn't plain text"));
  expect(container.querySelector("textarea")?.value).toBe("");
});
it.each([
  ["./proof.txt", "proof.txt"],
  ["notes\\proof.txt", "notes/proof.txt"],
  ["notes//./old/../proof.txt", "notes/proof.txt"],
])("accepts the owner receipt for %s as %s", async (requested, reported) => {
  vi.mocked(uploadFile).mockResolvedValue({ relativePath: reported, fullPath: "private", bytes: 5 });
  await setup(requested);
  await click("Upload file");

  expect(uploadFile).toHaveBeenCalledExactlyOnceWith(requested, "proof", { expectAbsent: true });
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("GoatCitadel accepted " + reported + " (5 B)");
  expect(dialog.textContent).not.toContain("upload is not confirmed");
  await click("Close dialog");
  expect(container.querySelector("textarea")?.value).toBe("");
});

it.each([
  ["./proof.txt", "other.txt"],
  ["./proof.txt", "Proof.txt"],
  ["notes\\old/../proof.txt", "notes/proof.txt"],
])("keeps %s uncertain when the receipt reports %s without a proven match", async (requested, reported) => {
  vi.mocked(uploadFile).mockResolvedValue({ relativePath: reported, fullPath: "private", bytes: 5 });
  await setup(requested);
  await click("Upload file");

  expect(uploadFile).toHaveBeenCalledExactlyOnceWith(requested, "proof", { expectAbsent: true });
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.querySelector('[role="alert"]')?.textContent).toContain("upload is not confirmed");
  expect(dialog.textContent).not.toContain("GoatCitadel accepted");
  await click("Close dialog");
  expect(container.querySelector("textarea")?.value).toBe("proof");
});

it("keeps uncertainty accessible and retains the draft on a failed write", async () => {
  vi.mocked(uploadFile).mockRejectedValue(new Error("Connection lost"));
  await setup();
  await click("Upload file");
  await act(async () => {
    await client.invalidateQueries();
  });
  expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain("upload is not confirmed");
  await click("Close dialog");
  expect(container.querySelector("textarea")?.value).toBe("proof");
});
it("refuses to replace a file that appeared after review and keeps the draft for a new review", async () => {
  const modifiedAt = "2026-01-01T00:00:00Z";
  vi.mocked(uploadFile).mockRejectedValue(
    new ApiRequestError("A file already exists", {
      kind: "http",
      method: "POST",
      path: "/api/v1/files/upload",
      status: 409,
    }),
  );
  await setup();
  vi.mocked(fetchFilesList).mockResolvedValue({ items: [{ relativePath: "proof.txt", size: 2048, modifiedAt }] });
  await click("Upload file");
  expect(uploadFile).toHaveBeenCalledExactlyOnceWith("proof.txt", "proof", { expectAbsent: true });
  await vi.waitFor(() => {
    const text = document.querySelector('[role="dialog"]')?.textContent ?? "";
    expect(text).toContain("A file now exists at this path, so nothing was written.");
    expect(text).toContain("This replaces proof.txt (2.0 KB");
  });
  expect(cta("Replace file")?.disabled).toBe(true);
  await click("Close dialog");
  expect(container.querySelector("textarea")?.value).toBe("proof");
});
it("closing review does not upload", async () => {
  await setup();
  await click("Close dialog");
  expect(uploadFile).not.toHaveBeenCalled();
});
it("checks the reviewed path and offers a primary upload when no file exists there", async () => {
  vi.mocked(fetchFilesList).mockResolvedValue({
    items: [{ relativePath: "nested/proof.txt", size: 10, modifiedAt: "2026-01-01T00:00:00Z" }],
  });
  await setup("notes/proof.txt");
  expect(fetchFilesList).toHaveBeenCalledExactlyOnceWith("notes", 1000);
  expect(cta("Upload file")?.className).toContain("bg-accent");
  expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("may replace");
});
it("names the replaced file with its size and date and makes the replace explicit", async () => {
  const modifiedAt = "2026-01-01T00:00:00Z";
  vi.mocked(fetchFilesList).mockResolvedValue({ items: [{ relativePath: "proof.txt", size: 2048, modifiedAt }] });
  await setup();
  expect(fetchFilesList).toHaveBeenCalledExactlyOnceWith(".", 1000);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
    `This replaces proof.txt (2.0 KB, modified ${formatAbsoluteTime(modifiedAt)}).`,
  );
  expect(cta("Replace file")?.className).toContain("border-status-failed");
  expect(cta("Upload file")).toBeUndefined();
});
it("treats a case-only name match as a replacement of the existing file", async () => {
  const modifiedAt = "2026-01-01T00:00:00Z";
  vi.mocked(fetchFilesList).mockResolvedValue({ items: [{ relativePath: "Proof.txt", size: 2048, modifiedAt }] });
  await setup();
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("This replaces Proof.txt (2.0 KB");
  expect(cta("Replace file")?.className).toContain("border-status-failed");
});
it("keeps the cautious wording when the file check cannot run or is still running", async () => {
  vi.mocked(fetchFilesList).mockReturnValue(new Promise(() => undefined));
  await renderForm();
  for (const [selector, value] of [
    ['input:not([type="file"])', "proof.txt"],
    ["textarea", "proof"],
  ]) {
    const input = container.querySelector(selector!)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        selector !== "textarea" ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype,
        "value",
      )!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  await click("Review upload");
  expect(cta("Checking file…")?.getAttribute("aria-busy")).toBe("true");
  await click("Checking file…");
  expect(uploadFile).not.toHaveBeenCalled();
  await click("Close dialog");
  client.removeQueries({ queryKey: ["library", "file-upload-target"] });
  vi.mocked(fetchFilesList).mockRejectedValue(new Error("offline"));
  await click("Review upload");
  await vi.waitFor(() =>
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("The file check could not run."),
  );
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("may replace existing content");
  expect(cta("Upload or replace file")?.className).toContain("border-status-failed");
});
it("shows its button while a form is open or a draft is kept, even where Add hides it", async () => {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <LibraryFileUpload workspaceId="one" citadelId="personal" triggerClassName="hidden-until-add" />
      </QueryClientProvider>,
    ),
  );
  const hidden = () => container.querySelector("button[aria-expanded]")!.classList.contains("hidden-until-add");
  expect(hidden()).toBe(true);
  await click("Upload text file");
  expect(hidden()).toBe(false);
  await choose(new File(["hello"], "note.txt"));
  await vi.waitFor(() => expect(container.querySelector("textarea")?.value).toBe("hello"));
  await click("Upload text file · Unsaved draft");
  expect(hidden()).toBe(false);
});
it("keeps an unsaved draft while the form is closed, and says so on its button", async () => {
  await renderForm();
  await choose(new File(["hello"], "note.txt"));
  await vi.waitFor(() => expect(container.querySelector("textarea")?.value).toBe("hello"));
  await click("Upload text file · Unsaved draft");
  expect(container.querySelector("textarea")).toBeNull();
  await click("Upload text file · Unsaved draft");
  expect(container.querySelector("textarea")?.value).toBe("hello");
  expect(pathInput().value).toBe("note.txt");
});
