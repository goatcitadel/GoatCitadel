import React, { useLayoutEffect, useRef, useState } from "react";
import { act, create } from "react-test-renderer";
import { describe, expect, it } from "vitest";
import { useVoiceTalkComposerSend } from "./useVoiceTalkComposerSend";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Api {
  sendVoiceText: (text: string) => Promise<void>;
  draft: string;
  sent: string[];
  retained?: string[];
  edit?: (text: string) => void;
}

function Harness(props: { initialDraft: string; fail?: boolean | "retained"; api: { current?: Api } }) {
  const [draft, setDraft] = useState(props.initialDraft);
  const sent = useRef<string[]>([]);
  const retained = useRef<string[]>([]);
  const sendHandlerRef = useRef<() => Promise<void>>(async () => undefined);
  // Mirrors the Host: the composer send reads the draft of the latest committed render.
  useLayoutEffect(() => {
    sendHandlerRef.current = async () => {
      if (props.fail === "retained") return;
      if (props.fail) throw new Error("Send refused.");
      sent.current.push(draft);
      setDraft((current) => (current === draft ? "" : current));
    };
  });
  const sendVoiceText = useVoiceTalkComposerSend({
    draft,
    setDraft,
    sendHandlerRef,
    onUnconfirmed: (text) => retained.current.push(text),
  });
  props.api.current = { sendVoiceText, draft, sent: sent.current, retained: retained.current };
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

async function render(initialDraft: string, fail: boolean | "retained" = false) {
  const api: { current?: Api } = {};
  await act(async () => {
    create(<Harness initialDraft={initialDraft} fail={fail} api={api} />);
  });
  return api;
}

describe("useVoiceTalkComposerSend", () => {
  it.each([true, "retained"] as const)("keeps an unconsumed transcript available for review (%s)", async (fail) => {
    const api = await render("", fail);
    await speak(api, "what is two plus three");
    expect(api.current!.sent).toEqual([]);
    expect(api.current!.draft).toBe("what is two plus three");
  });

  it("sends the spoken words through the composer and gives back what was typed", async () => {
    const api = await render("half-typed note");
    expect(await speak(api, "what is on my calendar")).toBeUndefined();
    expect(api.current!.sent).toEqual(["what is on my calendar"]);
    expect(api.current!.draft).toBe("half-typed note");
    expect(api.current!.retained).toEqual([]);
  });

  it.each([true, "retained"] as const)(
    "recovers the speech separately when a typed draft exists (%s)",
    async (fail) => {
      const api = await render("private draft", fail);
      await speak(api, "spoken question");
      expect(api.current!.draft).toBe("private draft");
      expect(api.current!.retained).toEqual(["spoken question"]);
      expect(api.current!.sent).toEqual([]);
    },
  );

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
    refuse?: boolean;
  }) {
    const [draft, setDraft] = useState("note for A");
    const ownerRef = useRef(1);
    const retained = useRef<string[]>([]);
    const originalOwner = ownerRef.current;
    const sendHandlerRef = useRef<() => Promise<void>>(async () => undefined);
    useLayoutEffect(() => {
      if (props.refuse) return;
      sendHandlerRef.current = () =>
        new Promise<void>((resolve) => {
          setDraft("");
          props.release.current = resolve;
        });
    });
    const sendVoiceText = useVoiceTalkComposerSend({
      draft,
      setDraft,
      sendHandlerRef,
      ownerRef,
      onUnconfirmed: (text) => retained.current.push(`${originalOwner}:${text}`),
    });
    props.api.current = {
      sendVoiceText,
      draft,
      sent: [],
      retained: retained.current,
      edit: setDraft,
      switchTo: (next: string) => {
        ownerRef.current += 1;
        setDraft(next);
      },
    };
    return null;
  }

  it("uses the adopted conversation for a later refusal through the original Talk callback", async () => {
    const api: { current?: Api & { switchTo: (draft: string) => void } } = {};
    await act(async () => {
      create(<Switching api={api} release={{}} refuse />);
    });
    const sendVoiceText = api.current!.sendVoiceText;
    await act(async () => api.current!.switchTo("note in the new conversation"));
    await speak({ current: { ...api.current!, sendVoiceText } }, "second question");
    expect(api.current!.draft).toBe("note in the new conversation");
    expect(api.current!.retained).toEqual(["2:second question"]);
  });

  it("does not send a pending transcript from A after a switch to B with the same text", async () => {
    const api: { current?: Api & { switchTo: (draft: string) => void } } = {};
    const release: { current?: () => void } = {};
    await act(async () => {
      create(<Switching api={api} release={release} />);
    });
    let pending!: Promise<unknown>;
    await act(async () => {
      pending = api.current!.sendVoiceText("spoken in A").catch((error: unknown) => error);
      api.current!.switchTo("spoken in A");
    });
    expect(release.current).toBeUndefined();
    expect(await pending).toBeInstanceOf(Error);
    expect(api.current!.draft).toBe("spoken in A");
    expect(api.current!.retained).toEqual(["1:spoken in A"]);
  });

  it("does not resurrect a restored note the operator cleared while waiting for the response", async () => {
    const api: { current?: Api & { switchTo: (draft: string) => void } } = {};
    const release: { current?: () => void } = {};
    await act(async () => {
      create(<Switching api={api} release={release} />);
    });
    let pending!: Promise<void>;
    await act(async () => {
      pending = api.current!.sendVoiceText("spoken in A");
    });
    expect(api.current!.draft).toBe("note for A");
    await act(async () => api.current!.edit!(""));
    await act(async () => {
      release.current!();
      await pending;
    });
    expect(api.current!.draft).toBe("");
  });

  it("restores A's typed note before a switch during preflight without copying it into B", async () => {
    const api: { current?: Api & { switchTo: (draft: string) => void } } = {};
    const release: { current?: () => void } = {};
    await act(async () => {
      create(<Switching api={api} release={release} />);
    });
    let pending!: Promise<void>;
    await act(async () => {
      pending = api.current!.sendVoiceText("spoken in A");
    });
    expect(api.current!.draft).toBe("note for A");
    await act(async () => api.current!.switchTo(""));
    await act(async () => {
      release.current!();
      await pending;
    });
    expect(api.current!.draft).toBe("");
    expect(api.current!.retained).toEqual([]);
  });
});
