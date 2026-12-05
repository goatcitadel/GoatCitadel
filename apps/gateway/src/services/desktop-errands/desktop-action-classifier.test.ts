import { describe, expect, it } from "vitest";
import { classifyDesktopErrandAction } from "./desktop-action-classifier.js";
import type { DesktopNativeReply } from "./desktop-surface-client.js";

const click = { type: "click", x: 4, y: 5, button: "left" } as const;
const key = (...keys: string[]) => ({ type: "keypress" as const, keys });
const target: DesktopNativeReply = {
  status: "inspected",
  binding: "bound-target",
  inspectionId: "one-shot",
  processId: 32,
  isPassword: false,
  elevated: false,
  app: "notepad",
  role: "ControlType.Document",
};

describe("desktop classifier", () => {
  it.each(["human_has_control", "protected_surface"])("hands over on %s without dispatch authority", (status) => {
    expect(classifyDesktopErrandAction(click, { status }, undefined)).toMatchObject({ kind: "handover" });
  });

  it.each([{ isPassword: true }, { elevated: true }, { app: "CredentialUIBroker.exe" }, { app: "KeePassXC" }])(
    "hands over on a protected target %j",
    (evidence) => {
      expect(classifyDesktopErrandAction(click, { ...target, ...evidence }, undefined)).toMatchObject({
        kind: "handover",
      });
    },
  );

  it.each([
    ["outlook", "send"],
    ["explorer", "delete"],
    ["notepad", "delete"],
    ["systemsettings", "settings"],
    ["appinstaller", "install_program"],
    ["explorer", "run_program"],
    ["msedge", "spend"],
  ] as const)("requires a bound approval for %s %s", (app, effect) => {
    expect(
      classifyDesktopErrandAction(click, { ...target, app, effect, role: "ControlType.Button" }, undefined),
    ).toMatchObject({ kind: "ask", category: effect, binding: target.binding });
  });

  it("classifies keyboard equivalents independently of the model's risk", () => {
    expect(classifyDesktopErrandAction(key("Ctrl", "Return"), { ...target, app: "outlook" }, "settings")).toMatchObject(
      { kind: "ask", category: "send" },
    );
    expect(
      classifyDesktopErrandAction(
        key("Del", "Shift"),
        { ...target, app: "explorer", role: "ControlType.ListItem" },
        undefined,
      ),
    ).toMatchObject({ kind: "ask", category: "delete" });
  });

  it.each([
    ["Ctrl+V"],
    ["Control", "Insert"],
    ["Shift", "Insert"],
    ["Win", "L"],
    ["Meta+R"],
    ["Ctrl+Alt+Del"],
    ["Alt", "F4"],
  ])("refuses the clipboard or blocked chord %j ahead of declared risk", (...keys) => {
    expect(classifyDesktopErrandAction(key(...keys), target, "settings")).toMatchObject({ kind: "refuse" });
  });

  it("permits plain editing only on a verified editor and never trusts an unknown control", () => {
    expect(classifyDesktopErrandAction({ type: "type", text: "scratch" }, target, undefined)).toEqual({ kind: "go" });
    expect(classifyDesktopErrandAction(click, { ...target, role: "ControlType.Button" }, "send")).toMatchObject({
      kind: "handover",
    });
    expect(classifyDesktopErrandAction(click, { ...target, app: "cmd" }, "send")).toMatchObject({ kind: "refuse" });
    expect(classifyDesktopErrandAction(click, { ...target, status: "unavailable" }, "send")).toMatchObject({
      kind: "refuse",
    });
  });

  it("distinguishes document Enter from Enter in a file dialog field", () => {
    expect(classifyDesktopErrandAction(key("Enter"), target, undefined)).toEqual({ kind: "go" });
    expect(classifyDesktopErrandAction(key("Enter"), { ...target, role: "ControlType.Edit" }, undefined)).toMatchObject(
      { kind: "handover" },
    );
  });

  it("gates a setting toggle or a slider change even without a named button", () => {
    const settings = { ...target, app: "systemsettings" };
    expect(classifyDesktopErrandAction(click, { ...settings, role: "ControlType.CheckBox" }, undefined)).toMatchObject({
      kind: "ask",
      category: "settings",
    });
    expect(
      classifyDesktopErrandAction(key("ArrowRight"), { ...settings, role: "ControlType.Slider" }, undefined),
    ).toMatchObject({ kind: "ask", category: "settings" });
  });
});
