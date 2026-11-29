import { useLayoutEffect, useRef, useState } from "react";
import { canReadChromeHandoff } from "@goatcitadel/mission-control-shared/api/browser-errands";
import { Button } from "../../ui/Button";
import { useActiveWorkspaceLabel } from "../../data/use-workspace-name";
import type { StartupDraftContext } from "./startup-draft-bridge";
import type { ComposerProps } from "./ChatTextComposer.types";

const messageType = "goatcitadel.chrome-share";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

interface Host {
  postMessage(message: object): void;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
}

export function getChromeShareHost() {
  if (typeof window === "undefined" || window.top !== window || !window.crypto.randomUUID) return;
  return (window as Window & { chrome?: { webview?: Host } }).chrome?.webview;
}

export function ChromeShareDraft({
  host,
  destination,
  allowed,
  onUploadFiles,
  onReturnToDraft,
}: {
  host: Host;
  destination: StartupDraftContext;
  allowed: boolean;
  onUploadFiles: ComposerProps["onUploadFiles"];
  onReturnToDraft?: () => void;
}) {
  const workspace = useActiveWorkspaceLabel();
  const live = useRef({ allowed, onUploadFiles, onReturnToDraft });
  const connection = useRef<{ post(action: string, details?: object): void } | null>(null);
  const requested = useRef<string | null>(null);
  const [offer, setOffer] = useState<string | null>(null);
  const [interruptedDestination, setInterruptedDestination] = useState<string | null>(null);
  const [attaching, setAttaching] = useState(false);
  const [error, setError] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const [readNotice, setReadNotice] = useState("");

  useLayoutEffect(() => {
    live.current = { allowed, onUploadFiles, onReturnToDraft };
  }, [allowed, onUploadFiles, onReturnToDraft]);

  useLayoutEffect(() => {
    const context = crypto.randomUUID();
    const post = (action: string, details?: object) =>
      host.postMessage({
        type: messageType,
        version: 1,
        context,
        action,
        ...details,
      });
    let mounted = true;
    connection.current = { post };

    async function attach(id: string, attachment: unknown, isRead: boolean) {
      let attached = false;
      try {
        if (
          live.current.allowed &&
          typeof attachment === "string" &&
          attachment.length > 0 &&
          attachment.length <= 19_000
        ) {
          const files = new DataTransfer();
          files.items.add(
            new File([attachment], isRead ? "Browser Errands Chrome read.txt" : "Chrome page.txt", {
              type: "text/plain",
            }),
          );
          attached = (await live.current.onUploadFiles(files.files)) === true;
        }
      } catch {
        // Keep the offer available when the browser could not stage the file.
      } finally {
        post("finish", { id, attached });
        if (mounted) {
          setAttaching(false);
          setError(!attached);
          if (isRead)
            setReadNotice(
              attached
                ? "Browser Errands read the Chrome tab. The text is attached to this draft."
                : "Couldn’t read or attach the Chrome tab. Open the extension to hand off the tab again.",
            );
          if (attached) {
            setOffer(null);
            live.current.onReturnToDraft?.();
          }
        }
      }
    }

    function receive(event: MessageEvent) {
      const value = event.data;
      if (
        value?.type !== messageType ||
        value.version !== 1 ||
        value.context !== context ||
        (event.origin && event.origin !== window.location.origin)
      )
        return;
      const id = typeof value.id === "string" && uuid.test(value.id) ? (value.id as string) : null;
      if (value.action === "offer") {
        if (!id && requested.current) {
          requested.current = null;
          setAttaching(false);
        }
        setReadOnly(id !== null && value.purpose === "errand-read");
        setOffer(id);
        setInterruptedDestination(
          id && typeof value.interruptedDestination === "string" && value.interruptedDestination.length <= 240
            ? value.interruptedDestination
            : null,
        );
      } else if (value.action === "attach" && id && id === requested.current) {
        requested.current = null;
        void attach(id, value.attachment, value.purpose === "errand-read");
      }
    }

    host.addEventListener("message", receive);
    post("ready");
    return () => {
      mounted = false;
      host.removeEventListener("message", receive);
      connection.current = null;
      if (requested.current) {
        post("finish", { id: requested.current, attached: false });
        requested.current = null;
      }
      post("unavailable");
    };
  }, [host, destination.key]);

  if (!offer)
    return readNotice ? (
      <p className="mb-2 text-sm text-fg-secondary" role="status">
        {readNotice}
      </p>
    ) : null;
  return (
    <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-line-subtle pb-3">
      <div className="min-w-0 grow">
        <p className="text-sm font-semibold text-fg">
          {interruptedDestination
            ? "Chrome attachment outcome unknown"
            : readOnly
              ? "Chrome tab ready for Browser Errands"
              : "Chrome page ready to attach"}
        </p>
        <p className="break-words text-sm text-fg-secondary">
          {interruptedDestination ? (
            <>Check the draft in {interruptedDestination} before sharing the page again.</>
          ) : (
            <>
              {workspace} · {destination.label}
            </>
          )}
        </p>
        {readOnly ? (
          <p className="text-sm text-fg-secondary">Read once and attach the visible text to this draft.</p>
        ) : null}
        {readNotice || error ? (
          <p className="text-sm text-fg-secondary" role="status">
            {readNotice || "Couldn’t attach the Chrome page. Try again."}
          </p>
        ) : null}
      </div>
      {!interruptedDestination ? (
        <Button
          size="sm"
          variant="primary"
          disabled={!allowed && !attaching}
          loading={attaching}
          loadingLabel={readOnly ? "Reading…" : "Attaching…"}
          onClick={async () => {
            if (requested.current || attaching) return;
            requested.current = offer;
            setAttaching(true);
            setError(false);
            setReadNotice("");
            const bridge = connection.current;
            if (readOnly) {
              const allowedByGateway = await canReadChromeHandoff().catch(() => false);
              if (connection.current !== bridge || requested.current !== offer) return;
              if (!allowedByGateway || !live.current.allowed) {
                requested.current = null;
                setAttaching(false);
                setReadNotice("The local Gateway didn’t allow the read. Check that Browser Errands is on.");
                return;
              }
            }
            bridge?.post("attach", { id: offer, destination: `${workspace} · ${destination.label}`.slice(0, 240) });
          }}
        >
          {readOnly ? "Read this tab" : "Attach to draft"}
        </Button>
      ) : null}
      <Button
        size="sm"
        disabled={attaching}
        onClick={() => {
          setReadNotice("");
          connection.current?.post("cancel", { id: offer });
          live.current.onReturnToDraft?.();
        }}
      >
        Dismiss
      </Button>
    </div>
  );
}
