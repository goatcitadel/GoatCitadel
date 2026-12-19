import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from "react";

interface PendingSend {
  text: string;
  owner: unknown;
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
  onUnconfirmed?: (text: string, current: () => boolean) => void;
}

/** Sends spoken text exactly as if it had been typed and sent, so every Chat governance path applies. */
export function useVoiceTalkComposerSend({ draft, setDraft, sendHandlerRef, ownerRef, onUnconfirmed }: Input) {
  const pendingRef = useRef<PendingSend | null>(null);
  const [restore, setRestore] = useState<PendingSend | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  // A resolved handler can still have refused the send. Read the committed draft
  // after its updates, and never mix speech into a note or replace newer typing.
  useLayoutEffect(() => {
    if (!restore) return;
    setRestore(null);
    const current = () => ownerRef?.current === restore.owner;
    if (!current()) return;
    if (draft === restore.text) onUnconfirmed?.(restore.text, current);
    if (draft === "" || draft === restore.text) {
      setDraft((value) => (current() && value === draft ? restore.saved : value));
    }
  }, [draft, onUnconfirmed, ownerRef, restore, setDraft]);

  const run = useCallback(
    (pending: PendingSend) => {
      pendingRef.current = null;
      const restoreIfStillOwner = () => {
        if (pending.saved && ownerRef?.current === pending.owner) setRestore(pending);
      };
      sendHandlerRef.current().then(
        () => {
          restoreIfStillOwner();
          pending.resolve();
        },
        (error: unknown) => {
          restoreIfStillOwner();
          pending.reject(error);
        },
      );
    },
    [ownerRef, sendHandlerRef],
  );

  // The send handler reads the draft from its latest render, so it runs once the spoken text is committed.
  useEffect(() => {
    const pending = pendingRef.current;
    if (!pending) return;
    if (ownerRef?.current !== pending.owner || draft !== pending.text) {
      pendingRef.current = null;
      pending.reject(new Error("The conversation or draft changed before Chat could send the spoken message."));
      return;
    }
    run(pending);
  }, [draft, ownerRef, run]);

  return useCallback(
    (text: string) =>
      new Promise<void>((resolve, reject) => {
        pendingRef.current?.reject(new Error("A newer spoken message replaced this one."));
        const current = draftRef.current;
        const pending = { text, owner: ownerRef?.current, saved: current === text ? "" : current, resolve, reject };
        pendingRef.current = pending;
        if (current === text) run(pending);
        else setDraft(text);
      }),
    [ownerRef, run, setDraft],
  );
}
