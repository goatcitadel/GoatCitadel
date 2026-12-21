import React from "react";
import { act, create } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ConfigFormBuilder } from "./ConfigFormBuilder";
import { SelectOrCustom } from "./SelectOrCustom";
import { ShellDetailPanelProvider, useShellDetailPanel, type ShellDetailPanelEntry } from "./ShellDetailPanelContext";
import { ChatQueueBar, buildVisibleQueueItems } from "./chat/ChatQueueBar";
import { SurfaceReconnectBanner } from "./chat/SurfaceReconnectBanner";

function findText(node: { children?: unknown[] }, text: string): boolean {
  return JSON.stringify(node).includes(text);
}

describe("shared component tail coverage", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T12:00:00.000Z"));
    vi.stubGlobal("window", {
      matchMedia: vi.fn(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      globalThis.setTimeout(() => callback(0), 0),
    );
    vi.stubGlobal("cancelAnimationFrame", (id: number) => globalThis.clearTimeout(id));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("builds configurable integration forms and emits typed field changes", () => {
    const onChange = vi.fn();
    const renderer = create(<ConfigFormBuilder value={{ enabled: false }} onChange={onChange} />);
    expect(findText(renderer.toJSON() as never, "No guided schema")).toBe(true);

    const schema = {
      title: "Slack",
      description: "Connect Slack",
      fields: [
        { key: "enabled", label: "Enabled", type: "boolean", required: true },
        {
          key: "channel",
          label: "Channel",
          type: "select",
          options: [
            { value: "ops", label: "Ops" },
            { value: "ops", label: "Duplicate" },
            { value: "dev", label: "Dev" },
          ],
          placeholder: "Choose channel",
        },
        { key: "payload", label: "Payload", type: "json", defaultValue: { ok: true }, description: "JSON body" },
        { key: "count", label: "Count", type: "number", advanced: true, secretRef: true },
        { key: "token", label: "Token", type: "password", advanced: true },
        { key: "notes", label: "Notes", type: "textarea" },
      ],
    };
    renderer.update(
      <ConfigFormBuilder schema={schema as never} value={{ enabled: false, channel: "custom" }} onChange={onChange} />,
    );

    expect(findText(renderer.toJSON() as never, "Connect Slack")).toBe(true);
    act(() => {
      renderer.root.findByProps({ id: "integration-field-enabled" }).props.onChange({ target: { checked: true } });
      renderer.root.findAllByType("textarea")[0]!.props.onChange({ target: { value: '{"ok":false}' } });
      renderer.root.findAllByType("textarea")[1]!.props.onChange({ target: { value: "notes" } });
      renderer.root.findAllByType("button")[0]!.props.onClick();
    });
    expect(onChange).toHaveBeenCalledWith({ enabled: true, channel: "custom" });
    expect(onChange).toHaveBeenCalledWith({ enabled: false, channel: "custom", payload: '{"ok":false}' });
    expect(onChange).toHaveBeenCalledWith({ enabled: false, channel: "custom", notes: "notes" });

    const numberInput = renderer.root.findByProps({ id: "integration-field-count" });
    act(() => {
      numberInput.props.onChange({ target: { value: "5" } });
      numberInput.props.onChange({ target: { value: "not-a-number" } });
    });
    expect(onChange).toHaveBeenCalledTimes(4);
    expect(onChange).toHaveBeenCalledWith({ enabled: false, channel: "custom", count: 5 });
  });

  it("switches select-or-custom modes and auto-selects suggested values", () => {
    const onChange = vi.fn();
    const onCustomModeChange = vi.fn();
    const renderer = create(
      <SelectOrCustom
        value="unknown"
        onChange={onChange}
        onCustomModeChange={onCustomModeChange}
        autoSelectFirstOption
        customLabel="Custom value"
        inputType="password"
        options={[
          { value: "", label: "Blank" },
          { value: "alpha", label: "Alpha" },
          { value: "alpha", label: "Duplicate" },
          { value: "beta", label: "Beta" },
        ]}
      />,
    );

    expect(onChange).toHaveBeenCalledWith("alpha");
    const buttons = renderer.root.findAllByType("button");
    act(() => {
      buttons[1]!.props.onClick();
    });
    expect(onCustomModeChange).toHaveBeenCalledWith(true);
    expect(renderer.root.findByType("input").props.type).toBe("password");
    act(() => {
      renderer.root.findByType("input").props.onChange({ target: { value: "manual" } });
      buttons[0]!.props.onClick();
    });
    expect(onChange).toHaveBeenCalledWith("manual");
    expect(onCustomModeChange).toHaveBeenCalledWith(false);

    renderer.update(<SelectOrCustom value="alpha" onChange={onChange} options={[]} allowCustom={false} />);
    expect(renderer.root.findAllByType("button")).toHaveLength(0);
  });

  it("registers shell detail panel entries", () => {
    const activeEntries: Array<ShellDetailPanelEntry | null> = [];
    const onOpen = vi.fn();
    const onClose = vi.fn();

    function EntryControls() {
      const { activeEntry, closePanel, openPanel, registerEntry } = useShellDetailPanel();
      React.useEffect(
        () =>
          registerEntry({
            id: "low",
            title: "Low",
            body: "Low body",
            priority: 1,
          }),
        [registerEntry],
      );
      React.useEffect(
        () =>
          registerEntry({
            id: "high",
            title: "High",
            body: "High body",
            priority: 30,
          }),
        [registerEntry],
      );
      return (
        <>
          <button type="button" onClick={openPanel}>
            Open
          </button>
          <button type="button" onClick={closePanel}>
            Close
          </button>
          <span>{activeEntry?.title ?? "none"}</span>
        </>
      );
    }

    const renderer = create(
      <ShellDetailPanelProvider
        isOpen={false}
        onOpenPanel={onOpen}
        onClosePanel={onClose}
        onActiveEntryChange={(entry) => activeEntries.push(entry)}
      >
        <EntryControls />
      </ShellDetailPanelProvider>,
    );

    expect(activeEntries.at(-1)?.title).toBe("High");
    const buttons = renderer.root.findAllByType("button");
    act(() => {
      buttons.find((button) => button.children.join("") === "Open")!.props.onClick();
      buttons.find((button) => button.children.join("") === "Close")!.props.onClick();
    });
    expect(onOpen).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("renders queues and reconnect banners", () => {
    const queueItems = [
      { id: "1", action: "send", label: "First", createdAt: "2026-01-01T12:00:00.000Z" },
      { id: "2", action: "edit", label: "Second", createdAt: "2026-01-01T12:01:00.000Z", paused: true },
      { id: "3", action: "retry", label: "Third", createdAt: "2026-01-01T12:02:00.000Z" },
      { id: "4", action: "send", label: "Fourth", createdAt: "2026-01-01T12:03:00.000Z", paused: true },
    ] as const;
    expect(buildVisibleQueueItems(queueItems as never).at(-1)).toMatchObject({ id: "__overflow__", paused: true });
    const onResumeAll = vi.fn();
    const onRemove = vi.fn();
    const queue = create(
      <ChatQueueBar
        items={queueItems as never}
        title="Queued messages"
        onResumeAll={onResumeAll}
        onRemove={onRemove}
      />,
    );
    act(() => {
      queue.root.findAllByType("button")[0]!.props.onClick();
      queue.root.findAllByType("button")[1]!.props.onClick();
    });
    expect(onResumeAll).toHaveBeenCalled();
    expect(onRemove).toHaveBeenCalledWith("1");
    expect(
      create(<ChatQueueBar items={[]} onResumeAll={() => undefined} onRemove={() => undefined} />).toJSON(),
    ).toBeNull();

    const onRefresh = vi.fn();
    const banner = create(
      <SurfaceReconnectBanner status={{ state: "connecting", reconnectAttempts: 0 }} onRefresh={onRefresh} />,
    );
    expect(findText(banner.toJSON() as never, "Opening the live event stream")).toBe(true);
    banner.update(
      <SurfaceReconnectBanner status={{ state: "retrying", reconnectAttempts: 3 }} onRefresh={onRefresh} />,
    );
    expect(findText(banner.toJSON() as never, "Retry 3 is in progress")).toBe(true);
    banner.update(
      <SurfaceReconnectBanner
        mode="cowork"
        status={{ state: "connecting", reconnectAttempts: 0 }}
        onRefresh={onRefresh}
      />,
    );
    expect(findText(banner.toJSON() as never, "Run events reconnecting")).toBe(true);
    banner.update(<SurfaceReconnectBanner status={{ state: "error", reconnectAttempts: 2 }} onRefresh={onRefresh} />);
    expect(findText(banner.toJSON() as never, "Live updates interrupted")).toBe(true);
    banner.update(
      <SurfaceReconnectBanner mode="cowork" status={{ state: "error", reconnectAttempts: 2 }} onRefresh={onRefresh} />,
    );
    act(() => {
      banner.root.findByType("button").props.onClick();
    });
    expect(onRefresh).toHaveBeenCalled();
    banner.update(
      <SurfaceReconnectBanner mode="cowork" status={{ state: "open", reconnectAttempts: 0 }} onRefresh={onRefresh} />,
    );
    expect(findText(banner.toJSON() as never, "Run events restored")).toBe(true);
    // D-Low: the 1s ticker must tear itself down once the 4s restored-banner
    // window elapses, not keep firing for the surface lifetime.
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(banner.toJSON()).toBeNull();
    expect(clearIntervalSpy).toHaveBeenCalled();
    clearIntervalSpy.mockClear();
    // Further ticks do nothing: the interval is gone, so no pending timers fire.
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(clearIntervalSpy).not.toHaveBeenCalled();
    clearIntervalSpy.mockRestore();
    banner.update(<SurfaceReconnectBanner status={{ state: "error", reconnectAttempts: 1 }} onRefresh={onRefresh} />);
    banner.update(<SurfaceReconnectBanner status={{ state: "open", reconnectAttempts: 0 }} onRefresh={onRefresh} />);
    expect(findText(banner.toJSON() as never, "Live updates restored")).toBe(true);
  });
});
