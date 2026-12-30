// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatUserInputPromptRecord } from "@goatcitadel/contracts";
import { clearHeldDrafts } from "../../lib/use-held-draft";
import { ChatPendingQuestion } from "./ChatPendingQuestion";

const prompt: ChatUserInputPromptRecord = {
  promptId: "optional-one",
  turnId: "turn-one",
  kind: "text",
  title: "Style",
  question: "Which style?",
  required: false,
  delivery: "background",
};

afterEach(() => clearHeldDrafts());

/** Types into a question, takes it off the page, and returns what it shows when it comes back. */
async function typeLeaveAndReturn(shown: ChatUserInputPromptRecord, text: string) {
  const container = document.createElement("div");
  const open = async (record: ChatUserInputPromptRecord) => {
    const root = createRoot(container);
    await act(async () =>
      root.render(
        <ChatPendingQuestion draftKey={record.promptId} prompt={record} pending={false} onSubmit={vi.fn()} />,
      ),
    );
    return { input: container.querySelector("input")!, close: () => act(async () => root.unmount()) };
  };
  const first = await open(shown);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(first.input, text);
    first.input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(first.input.value).toBe(text);
  await first.close();
  const other = await open({ ...shown, promptId: "another" });
  expect(other.input.value).toBe("");
  await other.close();
  const again = await open(shown);
  const { value } = again.input;
  await again.close();
  return value;
}

describe("an answer that was typed but not sent", () => {
  it("is still there when the question returns, and stays with its own question", async () => {
    expect(await typeLeaveAndReturn(prompt, "concise")).toBe("concise");
  });

  it("is never held when it is a secret", async () => {
    const secret = {
      ...prompt,
      secureConfiguration: { secretFieldLabel: "API key" },
    } as ChatUserInputPromptRecord;
    expect(await typeLeaveAndReturn(secret, "not-a-real-key")).toBe("");
    // Nor does it reach an ordinary question with the same id.
    expect(await typeLeaveAndReturn(prompt, "")).toBe("");
  });
});

describe("Cockpit optional question", () => {
  it("announces continuing work and submits an ordinary response while active", async () => {
    const container = document.createElement("div"),
      root = createRoot(container),
      submit = vi.fn();
    try {
      await act(async () => {
        root.render(<ChatPendingQuestion draftKey="one" prompt={prompt} pending={false} onSubmit={submit} />);
      });
      expect(container.querySelector('[role="status"]')?.textContent).toContain("Work continues");
      expect(container.textContent).toContain("Do not enter credentials");
      const field = container.querySelector('input[type="text"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "  concise  ");
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      expect(submit).toHaveBeenCalledWith({ kind: "text", text: "concise" });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("offers Skip question for an optional background prompt and calls onSkip", async () => {
    const container = document.createElement("div"),
      root = createRoot(container),
      skip = vi.fn();
    try {
      await act(async () => {
        root.render(
          <ChatPendingQuestion draftKey="one" prompt={prompt} pending={false} onSubmit={vi.fn()} onSkip={skip} />,
        );
      });
      const button = [...container.querySelectorAll("button")].find((b) => b.textContent === "Skip question");
      expect(button).toBeDefined();
      expect(button!.getAttribute("type")).toBe("button");
      await act(async () => button!.click());
      expect(skip).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("offers no Skip question for a blocking prompt", async () => {
    const container = document.createElement("div"),
      root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <ChatPendingQuestion
            draftKey="one"
            prompt={{ ...prompt, required: true, delivery: undefined }}
            pending={false}
            onSubmit={vi.fn()}
            onSkip={vi.fn()}
          />,
        );
      });
      expect(container.textContent).not.toContain("Skip question");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each([true, undefined])("does not label required or legacy input as background (%s)", async (required) => {
    const container = document.createElement("div"),
      root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <ChatPendingQuestion
            draftKey="one"
            prompt={{
              ...prompt,
              required: required ?? false,
              delivery: required === undefined ? undefined : "background",
            }}
            pending={false}
            onSubmit={vi.fn()}
          />,
        );
      });
      expect(container.querySelector('[role="status"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });
});
