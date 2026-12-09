import React, { useLayoutEffect, useRef, useState } from "react";
import { act, create } from "react-test-renderer";
import { describe, expect, it } from "vitest";
import { useVoiceTalkComposerSend } from "./useVoiceTalkComposerSend";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Api {
  sendVoiceText: (text: string) => Promise<void>;
  draft: string;
  sent: string[];
}

function Harness(props: { initialDraft: string; fail?: boolean; api: { current?: Api } }) {
  const [draft, setDraft] = useState(props.initialDraft);
  const sent = useRef<string[]>([]);
  const sendHandlerRef = useRef<() => Promise<void>>(async () => undefined);
  // Mirrors the Host: the composer send reads the draft of the latest committed render.
  useLayoutEffect(() => {
    sendHandlerRef.current = async () => {
      if (props.fail) throw new Error("Send refused.");
      sent.current.push(draft);
      setDraft((current) => (current === draft ? "" : current));
    };
  });
  const sendVoiceText = useVoiceTalkComposerSend({ draft, setDraft, sendHandlerRef });
  props.api.current = { sendVoiceText, draft, sent: sent.current };
  return null;
}

/** Starts the send inside act so React commits the draft, then waits for it outside. */
async function speak(api: { current?: Api }, text: string): Promise<unknown> {
  let pending!: Promise<unknown>;
  await act(async () => {
    pending = api.current!.sendVoiceText(text).catch((error: unknown) => error);
  });
  let outcome: unknown;
  await act(async () => {
    outcome = await pending;
  });
  return outcome;
}

async function render(initialDraft: string, fail = false) {
  const api: { current?: Api } = {};
  await act(async () => {
    create(<Harness initialDraft={initialDraft} fail={fail} api={api} />);
  });
  return api;
}

describe("useVoiceTalkComposerSend", () => {
  it("sends the spoken words through the composer and gives back what was typed", async () => {
    const api = await render("half-typed note");
    expect(await speak(api, "what is on my calendar")).toBeUndefined();
    expect(api.current!.sent).toEqual(["what is on my calendar"]);
    expect(api.current!.draft).toBe("half-typed note");
  });

  it("sends when the message box already holds the same words", async () => {
    const api = await render("hello");
    expect(await speak(api, "hello")).toBeUndefined();
    expect(api.current!.sent).toEqual(["hello"]);
    expect(api.current!.draft).toBe("");
  });

  it("reports a refused send and still gives back what was typed", async () => {
    const api = await render("typed", true);
    const failure = await speak(api, "spoken");
    expect((failure as Error).message).toBe("Send refused.");
    expect(api.current!.draft).toBe("typed");
  });
});

describe("useVoiceTalkComposerSend across conversations", () => {
  function Switching(props: {
    api: { current?: Api & { switchTo: (draft: string) => void } };
    release: { current?: () => void };
  }) {
    const [draft, setDraft] = useState("note for A");
    const ownerRef = useRef(1);
    const sendHandlerRef = useRef<() => Promise<void>>(async () => undefined);
    useLayoutEffect(() => {
      sendHandlerRef.current = () =>
        new Promise<void>((resolve) => {
          setDraft("");
          props.release.current = resolve;
        });
    });
    const sendVoiceText = useVoiceTalkComposerSend({ draft, setDraft, sendHandlerRef, ownerRef });
    props.api.current = {
      sendVoiceText,
      draft,
      sent: [],
      switchTo: (next: string) => {
        ownerRef.current += 1;
        setDraft(next);
      },
    };
    return null;
  }

  it("does not put conversation A's typed note into conversation B", async () => {
    const api: { current?: Api & { switchTo: (draft: string) => void } } = {};
    const release: { current?: () => void } = {};
    await act(async () => {
      create(<Switching api={api} release={release} />);
    });
    let pending!: Promise<void>;
    await act(async () => {
      pending = api.current!.sendVoiceText("spoken in A");
    });
    await act(async () => api.current!.switchTo(""));
    await act(async () => {
      release.current!();
      await pending;
    });
    expect(api.current!.draft).toBe("");
  });
});
