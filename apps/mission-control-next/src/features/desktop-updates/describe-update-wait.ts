import type { DesktopUpdateWait } from "@goatcitadel/contracts";

const MAX_NAMED = 3;

/** The words both shells use while an update waits for running work. */
export function describeUpdateWait(wait: DesktopUpdateWait): { title: string; detail: string } {
  const title = "Updating when running work finishes";
  if (wait.state === "unknown") {
    return { title, detail: "GoatCitadel could not check what is running. It keeps waiting and will try again." };
  }
  if (wait.state === "finishing") {
    return { title, detail: `Running work has finished. Updating to ${wait.version} in a few seconds.` };
  }
  const named = wait.work.items.slice(0, MAX_NAMED).map((item) => item.title);
  const hidden = wait.work.total - named.length;
  return { title, detail: `Still running: ${named.join(", ")}${hidden > 0 ? `, and ${hidden} more` : ""}` };
}
