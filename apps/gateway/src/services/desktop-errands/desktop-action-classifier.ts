import type { ComputerAction } from "@goatcitadel/policy-engine";
import type { DesktopErrandLoopDeps } from "../browser-errands/errand-desktop-action.js";
import type { DesktopNativeReply } from "./desktop-surface-client.js";

type Verdict = Awaited<ReturnType<DesktopErrandLoopDeps["inspectAction"]>>;
type Category = Extract<Verdict, { kind: "ask" }>["category"];

const protectedApps = new Set([
  "consent",
  "credentialuibroker",
  "logonui",
  "lockapp",
  "lsass",
  "keepass",
  "keepassxc",
  "1password",
  "bitwarden",
]);
const deniedApps = new Set([
  "taskmgr",
  "regedit",
  "mmc",
  "cmd",
  "powershell",
  "pwsh",
  "windowsterminal",
  "openconsole",
  "conhost",
]);
const editors = new Set(["notepad", "wordpad"]);
const supportedApps = new Set([
  ...editors,
  "explorer",
  "outlook",
  "olk",
  "winword",
  "excel",
  "mspaint",
  "msedge",
  "chrome",
  "firefox",
  "systemsettings",
  "appinstaller",
  "desktopappinstaller",
  "winstore.app",
  "store",
]);
const keyAliases: Record<string, string> = {
  ctrl: "Control",
  control: "Control",
  shift: "Shift",
  return: "Enter",
  enter: "Enter",
  delete: "Delete",
  del: "Delete",
  backspace: "Backspace",
  tab: "Tab",
  home: "Home",
  end: "End",
  arrowleft: "ArrowLeft",
  left: "ArrowLeft",
  arrowright: "ArrowRight",
  right: "ArrowRight",
  arrowup: "ArrowUp",
  up: "ArrowUp",
  arrowdown: "ArrowDown",
  down: "ArrowDown",
  pageup: "PageUp",
  pagedown: "PageDown",
};
const navigationKeys = new Set([
  "Tab",
  "Home",
  "End",
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
]);
const settingsControls = new Set([
  "ControlType.CheckBox",
  "ControlType.RadioButton",
  "ControlType.Slider",
  "ControlType.Spinner",
  "ControlType.ComboBox",
]);
const descriptions: Record<Category, string> = {
  send: "Send or submit in the selected app",
  spend: "Confirm a purchase in the selected app",
  delete: "Delete or discard in the selected app",
  settings: "Change settings in the selected app",
  install_program: "Install a program in the selected app",
  run_program: "Run a program in the selected app",
};

/** All keys outside the finite native input set, including clipboard shortcuts, fail closed. */
export function desktopInputKey(keys: readonly string[]): string | undefined {
  const canonical = keys
    .flatMap((key) => key.split("+"))
    .map((key) =>
      Object.hasOwn(keyAliases, key.trim().toLowerCase()) ? keyAliases[key.trim().toLowerCase()] : undefined,
    );
  if (canonical.length === 1 && canonical[0] !== "Control" && canonical[0] !== "Shift") return canonical[0];
  if (canonical.length === 2 && canonical.includes("Control") && canonical.includes("Enter")) return "Control+Enter";
  if (canonical.length === 2 && canonical.includes("Shift") && canonical.includes("Delete")) return "Shift+Delete";
  return undefined;
}

const handover = (reason: string): Verdict => ({ kind: "handover", reason });
const refuse = (reason: string): Verdict => ({ kind: "refuse", reason });

export function unsupportedDesktopInput(action: ComputerAction): string | undefined {
  if (action.type === "keypress" && !desktopInputKey(action.keys))
    return "Desktop clipboard and unsupported shortcuts are blocked.";
  if (action.type === "drag" || (action.type === "scroll" && action.scrollX !== 0))
    return "This pointer action is unavailable on the desktop.";
  if (action.type === "type" && (!action.text || action.text.length > 256 || /[\p{Cc}]/u.test(action.text)))
    return "The desktop accepts only short plain-text input.";
  return undefined;
}

export function classifyDesktopErrandAction(
  action: ComputerAction,
  inspected: DesktopNativeReply | undefined,
  declared: Parameters<DesktopErrandLoopDeps["inspectAction"]>[1],
): Verdict {
  const app = typeof inspected?.app === "string" ? inspected.app.toLowerCase().replace(/\.exe$/u, "") : "";
  if (
    inspected?.status === "human_has_control" ||
    inspected?.status === "protected_surface" ||
    inspected?.isPassword ||
    inspected?.elevated ||
    protectedApps.has(app)
  )
    return handover("The operator needs to take control of this protected desktop surface.");
  const unsupported = unsupportedDesktopInput(action);
  if (unsupported) return refuse(unsupported);
  if (action.type === "wait" || action.type === "screenshot") return { kind: "go" };
  if (deniedApps.has(app) || !supportedApps.has(app))
    return refuse("This Windows app is unavailable for desktop input.");
  if (
    inspected?.status !== "inspected" ||
    !inspected.binding ||
    !inspected.inspectionId ||
    inspected.isPassword !== false ||
    inspected.elevated !== false ||
    !Number.isInteger(inspected.processId) ||
    inspected.processId! <= 0
  )
    return refuse("Windows could not verify an authorized desktop target.");

  const key = action.type === "keypress" ? desktopInputKey(action.keys) : undefined;
  const activate =
    (action.type === "click" && action.button !== "right" && action.button !== "middle") ||
    action.type === "double_click" ||
    key === "Enter";
  if (activate && inspected.effect === "clipboard") return refuse("Desktop clipboard access is blocked.");
  const email = app === "outlook" || app === "olk";
  const settingsChange =
    app === "systemsettings" &&
    settingsControls.has(inspected.role ?? "") &&
    (activate || action.type === "scroll" || (key !== undefined && key !== "Tab" && navigationKeys.has(key)));
  const category =
    email && key === "Control+Enter"
      ? "send"
      : app === "explorer" && (key === "Delete" || key === "Shift+Delete")
        ? "delete"
        : activate && inspected.effect && Object.hasOwn(descriptions, inspected.effect)
          ? (inspected.effect as Category)
          : settingsChange
            ? "settings"
            : undefined;
  if (key?.includes("+") && !category) return refuse("This shortcut is unavailable in the selected app.");

  const editor =
    editors.has(app) && (inspected.role === "ControlType.Edit" || inspected.role === "ControlType.Document");
  const editingKey = inspected.role === "ControlType.Document" && (key === "Enter" || key === "Backspace");
  const lowRisk =
    action.type === "move" ||
    action.type === "scroll" ||
    (key !== undefined && navigationKeys.has(key)) ||
    (editor && (action.type === "type" || editingKey || (action.type === "click" && action.button !== "middle")));
  if (!category && !lowRisk) return handover("Windows could not verify the effect of this action. Take over locally.");
  const risk = category ?? declared;
  if (!risk) return { kind: "go" };
  return {
    kind: "ask",
    category: risk,
    binding: inspected.binding,
    app,
    title: descriptions[risk],
    reason:
      category && declared && category !== declared
        ? `Review the selected app before allowing this action. The model also flagged this risk: ${descriptions[declared]}.`
        : "Review the selected app before allowing this exact action.",
  };
}
