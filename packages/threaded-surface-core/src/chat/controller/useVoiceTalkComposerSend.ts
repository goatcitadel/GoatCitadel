import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from "react";

interface PendingSend {
  text: string;
  owner: unknown;
  retain: () => void;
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
  /** Changes when the operator switches conversations; the saved draft belongs to the one that sent. */
  ownerRef?: MutableRefObject<unknown>;
  /** Keep an unconsumed transcript separate from a pre-existing typed draft. */
  onUnconfirmed?: (text: string) => void;
}

/** Sends spoken text exactly as if it had been typed and sent, so every Chat governance path applies. */
export function useVoiceTalkComposerSend({ draft, setDraft, sendHandlerRef, ownerRef, onUnconfirmed }: Input) {
  const pendingRef = useRef<PendingSend | null>(null);
  const [restore, setRestore] = useState<{ pending: PendingSend; settled: boolean } | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const recoveryRef = useRef(onUnconfirmed);
  recoveryRef.current = onUnconfirmed;

  // Chat clears the composer before route preflight. Give the note back then, so
  // a conversation switch can save it while the send is still in progress.
  useLayoutEffect(() => {
    if (!restore) return;
    const { pending, settled } = restore;
    const current = () => ownerRef?.current === pending.owner;
    // Only a settled handler can tell us it left the speech in the composer.
    if (current() && draft === pending.text && !settled) return;
    setRestore(null);
    if (!current()) return;
    if (draft === pending.text) pending.retain();
    if (draft === "" || draft === pending.text) {
      setDraft((value) => (current() && value === draft ? pending.saved : value));
    }
  }, [draft, ownerRef, restore, setDraft]);

  const run = useCallback(
    (pending: PendingSend) => {
      pendingRef.current = null;
      if (pending.saved) setRestore({ pending, settled: false });
      const settle = () => {
        if (pending.saved) setRestore((state) => (state?.pending === pending ? { pending, settled: true } : state));
      };
      sendHandlerRef.current().then(
        () => {
          settle();
          pending.resolve();
        },
        (error: unknown) => {
          settle();
          pending.reject(error);
        },
      );
    },
    [sendHandlerRef],
  );

  // Check every commit. A conversation switch can leave the draft string unchanged.
  useEffect(() => {
    const pending = pendingRef.current;
    if (!pending) return;
    if (ownerRef?.current !== pending.owner || draft !== pending.text) {
      pendingRef.current = null;
      pending.retain();
      pending.reject(new Error("The conversation or draft changed before Chat could send the spoken message."));
      return;
    }
    run(pending);
  });

  return useCallback(
    (text: string) =>
      new Promise<void>((resolve, reject) => {
        pendingRef.current?.retain();
        pendingRef.current?.reject(new Error("A newer spoken message replaced this one."));
        const current = draftRef.current;
        // Talk may still hold the callback from before the first session was created.
        // Capture the conversation at invocation, before the draft commits.
        const retain = recoveryRef.current;
        const pending = {
          text,
          owner: ownerRef?.current,
          retain: () => retain?.(text),
          saved: current === text ? "" : current,
          resolve,
          reject,
        };
        pendingRef.current = pending;
        if (current === text) run(pending);
        else setDraft(text);
      }),
    [ownerRef, run, setDraft],
  );
}
