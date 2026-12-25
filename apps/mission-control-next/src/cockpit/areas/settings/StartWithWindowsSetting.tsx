import { useEffect, useRef } from "react";
import { useStartWithWindows } from "../../../features/desktop-startup/use-start-with-windows";
import { Button } from "../../ui/Button";
import { Switch } from "../../ui/Switch";

const LABEL = "Start GoatCitadel when I sign in to Windows";

/** Shown only in the installed Windows app. It applies right away, like the rest of this page. */
export function StartWithWindowsSetting() {
  const { state, error, pending, send } = useStartWithWindows();
  const row = useRef<HTMLElement>(null);
  const used = useRef(false);
  const blocked = state === "blocked";
  // The app answered, but Windows didn't let it read the setting.
  const unread = !state && Boolean(error);
  // The switch and the buttons replace each other, so focus moves to the one that took over from the one just used.
  useEffect(() => {
    if (used.current && document.activeElement === document.body) row.current?.querySelector("button")?.focus();
    used.current = false;
  }, [blocked, unread]);
  const request = (action: Parameters<typeof send>[0]) => {
    used.current = true;
    send(action);
  };
  if (!state && !unread) return null;
  return (
    <section
      ref={row}
      id="start-with-windows"
      aria-labelledby="start-with-windows-title"
      className="mt-6 border-t border-line-subtle pt-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-60 max-w-2xl flex-1">
          <h3 id="start-with-windows-title" className="text-md font-semibold text-fg">
            {LABEL}
          </h3>
          <p id="start-with-windows-description" className="mt-1 text-sm text-fg-secondary">
            {unread
              ? "Unavailable until this setting can be read."
              : blocked
                ? "Turned off in Windows. Turn it on under Startup apps in Windows Settings."
                : "It starts in the tray, without opening a window, so schedules and channels keep working."}
          </p>
        </div>
        {unread ? (
          <Button size="sm" aria-describedby="start-with-windows-description" onClick={() => request("status")}>
            Try again
          </Button>
        ) : blocked ? (
          <Button
            size="sm"
            aria-describedby="start-with-windows-description"
            onClick={() => request("open-windows-settings")}
          >
            Open Startup apps
          </Button>
        ) : (
          <Switch
            checked={state === "on"}
            label={LABEL}
            onText=""
            offText=""
            describedBy="start-with-windows-description"
            pending={pending}
            onCheckedChange={(next) => request(next ? "on" : "off")}
          />
        )}
      </div>
      {error ? (
        <p role="alert" className="mt-2 text-sm text-status-failed">
          {error}
        </p>
      ) : null}
    </section>
  );
}
