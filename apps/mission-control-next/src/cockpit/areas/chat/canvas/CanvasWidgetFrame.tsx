import { useEffect, useRef, useState } from "react";
import { Button } from "../../../ui/Button";

interface FrameProps {
  document: string;
  title: string;
  enabled: boolean;
  allowPrompt: boolean;
  onPrompt: (text: string) => boolean | void;
}

export function CanvasWidgetFrame({ enabled, ...props }: FrameProps) {
  const [attempt, retry] = useState(0);
  return enabled ? (
    <ActiveFrame
      key={JSON.stringify([props.document, props.allowPrompt, attempt])}
      {...props}
      onRetry={() => retry((value) => value + 1)}
    />
  ) : (
    <>
      <iframe title={props.title} sandbox="" hidden />
      <p>HTML widgets are off.</p>
    </>
  );
}

function ActiveFrame({
  document: widget,
  title,
  allowPrompt,
  onPrompt,
  onRetry,
}: Omit<FrameProps, "enabled"> & { onRetry: () => void }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(180);
  const [pending, setPending] = useState("");
  const [draftBusy, setDraftBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let port: MessagePort | undefined;
    const timeout = window.setTimeout(() => setFailed(true), 8000);
    function adopt(event: MessageEvent) {
      if (
        port ||
        event.source !== frame.current?.contentWindow ||
        event.origin !== "null" ||
        event.data !== "canvas:offer" ||
        event.ports.length !== 1
      )
        return;
      const offered = event.ports[0];
      if (!offered) return;
      port = offered;
      offered.onmessage = ({ data }) => {
        if (typeof data?.height === "number" && Number.isFinite(data.height)) {
          window.clearTimeout(timeout);
          setHeight(Math.min(640, Math.max(56, data.height)));
          setReady(true);
        }
        if (data?.failure === true) setFailed(true);
        if (allowPrompt && typeof data?.prompt === "string" && data.prompt.length <= 2000) {
          setPending(data.prompt.trim());
          setDraftBusy(false);
        }
      };
      offered.postMessage({ document: widget, allowPrompt, theme: document.documentElement.dataset.theme });
    }
    window.addEventListener("message", adopt);
    return () => {
      window.clearTimeout(timeout);
      window.removeEventListener("message", adopt);
      port?.close();
    };
  }, [widget, allowPrompt]);
  return (
    <>
      {failed && (
        <div>
          <p role="status">Widget couldn’t load.</p>
          <Button size="sm" variant="secondary" onClick={onRetry}>
            Try again
          </Button>
        </div>
      )}
      {!failed && !ready && <p>Loading widget…</p>}
      <iframe
        ref={frame}
        title={title}
        src="/canvas-widget-frame.html"
        sandbox="allow-scripts"
        hidden={failed}
        referrerPolicy="no-referrer"
        style={{ width: "100%", height, border: 0 }}
        onLoad={() => frame.current?.contentWindow?.postMessage("canvas:hello", "*")}
      />
      {allowPrompt && pending && !failed && (
        <div className="canvas-prompt">
          <p>{pending}</p>
          <Button
            size="sm"
            onClick={() => {
              if (onPrompt(pending) === false) setDraftBusy(true);
              else setPending("");
            }}
          >
            Add to draft
          </Button>
          {draftBusy && <p role="status">The composer already has work in progress.</p>}
        </div>
      )}
    </>
  );
}
