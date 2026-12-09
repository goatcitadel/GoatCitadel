// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AssistantMessageRenderer } from "./AssistantMessageRenderer";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TAGGED = "[[tts]] Pasta tonight.\n\n[[tts:text]]We're having pasta.[[/tts:text]]";

describe("spoken-reply tags in an assistant reply", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function render(content: string, running: boolean, role: "assistant" | "user" = "assistant") {
    act(() => {
      root.render(<AssistantMessageRenderer role={role} content={content} running={running} streamTurnId="t1" />);
    });
  }

  it("never shows the tags or the hidden spoken words", () => {
    render(TAGGED, false);
    expect(container.textContent).toContain("Pasta tonight.");
    expect(container.textContent).not.toContain("[[");
    expect(container.textContent).not.toContain("We're having pasta.");
  });

  it("hides a tag that is still arriving while the reply streams", () => {
    render("Pasta tonight. [[tts:te", true);
    expect(container.textContent).toContain("Pasta tonight.");
    expect(container.textContent).not.toContain("[[");
  });

  it("keeps a marker written inside code", () => {
    render("Write `[[tts]]` to have a reply read aloud.", false);
    expect(container.querySelector("code")?.textContent).toBe("[[tts]]");
  });

  it("leaves a person's own message as they wrote it", () => {
    render("What does [[tts]] do?", false, "user");
    expect(container.textContent).toContain("[[tts]]");
  });
});
