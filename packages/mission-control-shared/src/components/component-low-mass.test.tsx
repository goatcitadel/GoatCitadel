import React from "react";
import { act, create } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";

import { EmbeddedPageChromeProvider } from "./EmbeddedPageChrome";
import { HelpHint } from "./HelpHint";
import { PageHeader } from "./PageHeader";
import { ShellDetailPanelProvider, useShellDetailPanel } from "./ShellDetailPanelContext";
import { IDLE_ACTION_STATE, isPending } from "../state/action-state";

function textOf(node: unknown): string {
  if (node == null) {
    return "";
  }
  if (typeof node === "string") {
    return node;
  }
  if (Array.isArray(node)) {
    return node.map(textOf).join(" ");
  }
  if (typeof node === "object" && "children" in node) {
    return ((node as { children?: unknown[] }).children ?? []).map(textOf).join(" ");
  }
  return "";
}

function ShellDetailHarness({
  entries,
  onSnapshot,
}: {
  entries: Array<{ id: string; title: string; priority?: number }>;
  onSnapshot: (value: ReturnType<typeof useShellDetailPanel>) => void;
}) {
  const context = useShellDetailPanel();
  const { registerEntry } = context;
  React.useEffect(() => {
    const cleanups = entries.map((entry) =>
      registerEntry({
        ...entry,
        body: <span>{entry.title} body</span>,
      }),
    );
    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  }, [entries, registerEntry]);
  onSnapshot(context);
  return <button onClick={context.openPanel}>{context.activeEntry?.title ?? "none"}</button>;
}

describe("small shared shell components", () => {
  it("renders page headers and help hints", () => {
    const header = create(
      <PageHeader
        title="Mission Control"
        subtitle={<span>Surface status</span>}
        hint={<span>Trust signals</span>}
        actions={<button type="button">Refresh</button>}
        className="custom-header"
        variant="hero"
        density="standard"
      />,
    );
    expect(textOf(header.toJSON())).toContain("Mission Control");
    expect(JSON.stringify(header.toJSON())).toContain("custom-header");

    const hiddenHeader = create(
      <EmbeddedPageChromeProvider>
        <PageHeader title="Hidden" />
      </EmbeddedPageChromeProvider>,
    );
    expect(hiddenHeader.toJSON()).toBeNull();
    hiddenHeader.update(
      <EmbeddedPageChromeProvider>
        <PageHeader title="Forced" forceVisible />
      </EmbeddedPageChromeProvider>,
    );
    expect(textOf(hiddenHeader.toJSON())).toContain("Forced");

    const hint = create(<HelpHint label="Explain" text="Detailed help" symbol="i" className="hint-extra" />);
    const hintButton = hint.root.findByType("button");
    const hintWrap = hint.root.findByProps({ className: "help-hint-wrap" });
    const tooltip = () => hint.root.findByProps({ role: "tooltip" });
    expect(hintButton.props["aria-label"]).toBe("Explain");
    expect(hintButton.props["aria-describedby"]).toBe(tooltip().props.id);
    expect(tooltip().props.hidden).toBe(true);
    act(() => {
      hintWrap.props.onMouseEnter();
    });
    expect(tooltip().props.hidden).toBe(false);
    expect(tooltip().children).toContain("Detailed help");
    act(() => {
      hintWrap.props.onMouseLeave({
        currentTarget: { contains: () => false, ownerDocument: { activeElement: null } },
      });
    });
    expect(tooltip().props.hidden).toBe(true);
    act(() => {
      hintButton.props.onFocus();
    });
    expect(tooltip().props.hidden).toBe(false);
    act(() => {
      hintButton.props.onBlur();
    });
    expect(tooltip().props.hidden).toBe(true);
    act(() => {
      hintButton.props.onClick();
    });
    expect(tooltip().props.hidden).toBe(false);
  });

  it("detects pending actions", () => {
    expect(isPending(IDLE_ACTION_STATE)).toBe(false);
    expect(isPending({ state: "pending", startedAt: "2026-05-14T00:00:00.000Z" })).toBe(true);
  });

  it("selects shell detail entries by priority, order, and unregister callbacks", () => {
    const onOpen = vi.fn();
    const onClose = vi.fn();
    const onActiveEntryChange = vi.fn();
    const snapshots: Array<ReturnType<typeof useShellDetailPanel>> = [];
    const renderer = create(
      <ShellDetailPanelProvider
        isOpen={false}
        onOpenPanel={onOpen}
        onClosePanel={onClose}
        onActiveEntryChange={onActiveEntryChange}
      >
        <ShellDetailHarness
          entries={[
            { id: "low", title: "Low", priority: 1 },
            { id: "high-a", title: "High A", priority: 5 },
            { id: "high-b", title: "High B", priority: 5 },
          ]}
          onSnapshot={(snapshot) => snapshots.push(snapshot)}
        />
      </ShellDetailPanelProvider>,
    );

    expect(textOf(renderer.toJSON())).toContain("High B");
    act(() => {
      renderer.root.findByType("button").props.onClick();
    });
    expect(onOpen).toHaveBeenCalled();
    act(() => {
      snapshots.at(-1)?.closePanel();
    });
    expect(onClose).toHaveBeenCalled();
    expect(onActiveEntryChange).toHaveBeenCalledWith(expect.objectContaining({ id: "high-b" }));

    renderer.update(
      <ShellDetailPanelProvider
        isOpen
        onOpenPanel={onOpen}
        onClosePanel={onClose}
        onActiveEntryChange={onActiveEntryChange}
      >
        <ShellDetailHarness entries={[{ id: "low", title: "Low", priority: 1 }]} onSnapshot={() => undefined} />
      </ShellDetailPanelProvider>,
    );
    expect(textOf(renderer.toJSON())).toContain("Low");
  });
});
