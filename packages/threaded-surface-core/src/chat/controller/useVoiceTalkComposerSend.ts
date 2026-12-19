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
  const [restore, setRestore] = useState<PendingSend | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const recoveryRef = useRef(onUnconfirmed);
  recoveryRef.current = onUnconfirmed;

  // A resolved handler can still have refused the send. Read the committed draft
  // after its updates, and never mix speech into a note or replace newer typing.
  useLayoutEffect(() => {
    if (!restore) return;
    setRestore(null);
    const current = () => ownerRef?.current === restore.owner;
    if (!current()) return;
    if (draft === restore.text) restore.retain();
    if (draft === "" || draft === restore.text) {
      setDraft((value) => (current() && value === draft ? restore.saved : value));
    }
  }, [draft, ownerRef, restore, setDraft]);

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
