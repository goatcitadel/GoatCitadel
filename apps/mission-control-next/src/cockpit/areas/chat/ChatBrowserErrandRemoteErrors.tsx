const ERROR_LINE = "mt-1.5 text-xs text-status-failed";

/**
 * Why the errand page's last input was refused, or why its picture could not be read. The refused input is an
 * always-present live region, visually hidden but never display:none while empty, so it is announced while focus stays on
 * the page. The picture is read again and again, so its error is shown without being announced.
 */
export function ChatBrowserErrandRemoteErrors({ input, screen }: { input?: string; screen?: string }) {
  return (
    <>
      <p aria-live="polite" className={`${ERROR_LINE} empty:sr-only`}>
        {input}
      </p>
      {screen && !input ? <p className={ERROR_LINE}>{screen}</p> : null}
    </>
  );
}
