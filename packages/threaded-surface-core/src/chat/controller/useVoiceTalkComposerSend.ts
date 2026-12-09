import { useCallback, useEffect, useRef, type MutableRefObject } from "react";

interface PendingSend {
  text: string;
  /** What the operator had typed; it comes back once the spoken message is sent. */
  saved: string;
  resolve: () => void;
  reject: (error: unknown) => void;
}

interface Input {
  draft: string;
  setDraft: React.Dispatch<React.SetStateAction<string>>;
  /** The composer's own send, which reads the committed draft. */
  sendHandlerRef: MutableRefObject<() => Promise<void>>;
}

/** Sends spoken text exactly as if it had been typed and sent, so every Chat governance path applies. */
export function useVoiceTalkComposerSend({ draft, setDraft, sendHandlerRef }: Input) {
  const pendingRef = useRef<PendingSend | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const run = useCallback(
    (pending: PendingSend) => {
      pendingRef.current = null;
      const restore = (current: string) => (current === "" || current === pending.text ? pending.saved : current);
      sendHandlerRef.current().then(
        () => {
          setDraft(restore);
          pending.resolve();
        },
        (error: unknown) => {
          setDraft(restore);
          pending.reject(error);
        },
      );
    },
    [sendHandlerRef, setDraft],
  );

  // The send handler reads the draft from its latest render, so it runs once the spoken text is committed.
  useEffect(() => {
    const pending = pendingRef.current;
    if (pending && draft === pending.text) run(pending);
  }, [draft, run]);

  return useCallback(
    (text: string) =>
      new Promise<void>((resolve, reject) => {
        pendingRef.current?.reject(new Error("A newer spoken message replaced this one."));
        const current = draftRef.current;
        const pending = { text, saved: current === text ? "" : current, resolve, reject };
        pendingRef.current = pending;
        if (current === text) run(pending);
        else setDraft(text);
      }),
    [run, setDraft],
  );
}
