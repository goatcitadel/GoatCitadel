/** Delivery uses existing host permission; it never prompts for permission from a runtime event. */
export function showBrowserNotification(
  message: string,
  tone: "info" | "success" | "warning" | "error",
  options?: { tag: string; onClick: () => void; title?: string },
): void {
  if (typeof window === "undefined" || !("Notification" in window)) return;
  const NotificationCtor = window.Notification;
  if (NotificationCtor.permission !== "granted") return;
  const title = options?.title ?? (tone === "error" ? "GoatCitadel needs attention" : "GoatCitadel");
  try {
    // Mission Control plays the chosen cue separately. Avoid a second, system-volume chime.
    const notification = new NotificationCtor(title, {
      body: message,
      silent: true,
      ...(options ? { tag: options.tag } : {}),
    });
    if (options)
      notification.onclick = () => {
        options.onClick();
        notification.close();
      };
  } catch {
    /* Optional host notifications may fail when permissions change after preferences are saved. */
  }
}
