import React from "react";
import { act, create } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NotificationStack, upsertNotificationItem, type NotificationItem } from "./NotificationStack";
import { OfficeCanvasErrorBoundary } from "./OfficeCanvasErrorBoundary";
import { isModuleLoadError, PageErrorBoundary } from "./PageErrorBoundary";
import { ChatStreamStatusBar } from "./chat/ChatStreamStatusBar";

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

function ThrowWhen({ active }: { active: boolean }) {
  if (active) {
    throw new Error("render failed");
  }
  return <span>Recovered child</span>;
}

function ThrowModuleError({ error }: { error: Error }) {
  throw error;
}

describe("shared boundary and presentation tail components", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("does not promise Chat navigation without its navigation callback", () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const renderer = create(
      <PageErrorBoundary resetKey="local" pageLabel="Setup review">
        <ThrowWhen active />
      </PageErrorBoundary>,
    );
    try {
      const copy = textOf(renderer.toJSON());
      expect(copy).toContain("Retry this surface while Mission Control recovers.");
      expect(copy).not.toContain("return to Chat");
      expect(renderer.root.findAllByType("button").map((button) => button.children.join(""))).toEqual(["Retry page"]);
    } finally {
      act(() => renderer.unmount());
      consoleSpy.mockRestore();
    }
  });

  it("recovers page render failures through retry and reset-key changes", () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const onReturnToChat = vi.fn();
    let shouldThrow = true;
    const renderer = create(
      <PageErrorBoundary resetKey="one" pageLabel="Tasks" onReturnToChat={onReturnToChat}>
        <ThrowWhen active={shouldThrow} />
      </PageErrorBoundary>,
    );

    expect(textOf(renderer.toJSON())).toContain("hit a render failure");
    // The heading says what happened; no "Page unavailable" kicker above it (craft floor: no eyebrows).
    expect(textOf(renderer.toJSON())).not.toContain("Page unavailable");
    expect(consoleSpy).toHaveBeenCalledWith(
      "[PageErrorBoundary] page render failed",
      expect.objectContaining({ pageLabel: "Tasks" }),
    );

    const buttons = renderer.root.findAllByType("button");
    act(() => {
      buttons.find((button) => textOf(button.props.children).includes("Return to Chat"))!.props.onClick();
    });
    expect(onReturnToChat).toHaveBeenCalled();

    shouldThrow = false;
    renderer.update(
      <PageErrorBoundary resetKey="one" pageLabel="Tasks" onReturnToChat={onReturnToChat}>
        <ThrowWhen active={shouldThrow} />
      </PageErrorBoundary>,
    );
    act(() => {
      renderer.root
        .findAllByType("button")
        .find((button) => textOf(button.props.children).includes("Retry page"))!
        .props.onClick();
    });
    expect(textOf(renderer.toJSON())).toContain("Recovered child");

    shouldThrow = true;
    renderer.update(
      <PageErrorBoundary resetKey="one" pageLabel="Tasks" onReturnToChat={onReturnToChat}>
        <ThrowWhen active={shouldThrow} />
      </PageErrorBoundary>,
    );
    shouldThrow = false;
    renderer.update(
      <PageErrorBoundary resetKey="two" pageLabel="Tasks" onReturnToChat={onReturnToChat}>
        <ThrowWhen active={shouldThrow} />
      </PageErrorBoundary>,
    );
    expect(textOf(renderer.toJSON())).toContain("Recovered child");
  });

  it("reloads the document when React has cached a failed lazy module import", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const reload = vi.fn();
    vi.stubGlobal("location", { reload });
    const moduleError = new TypeError(
      "Failed to fetch dynamically imported module: http://localhost:5173/ThreadedSurfaceRoute.tsx",
    );

    expect(isModuleLoadError(null)).toBe(false);
    expect(isModuleLoadError(new Error("ordinary render failure"))).toBe(false);
    expect(isModuleLoadError(moduleError)).toBe(true);
    expect(isModuleLoadError(Object.assign(new Error("chunk unavailable"), { name: "ChunkLoadError" }))).toBe(true);
    expect(isModuleLoadError(new Error("Importing a module script failed"))).toBe(true);
    expect(isModuleLoadError(new Error("Loading chunk vendor-react failed"))).toBe(true);

    const renderer = create(
      <PageErrorBoundary resetKey="one" pageLabel="Work" onReturnToChat={vi.fn()}>
        <ThrowModuleError error={moduleError} />
      </PageErrorBoundary>,
    );

    act(() => {
      renderer.root
        .findAllByType("button")
        .find((button) => textOf(button.props.children).includes("Retry page"))!
        .props.onClick();
    });

    expect(reload).toHaveBeenCalledOnce();
    expect(textOf(renderer.toJSON())).toContain("hit a render failure");
  });

  // What each engine's dynamic import() rejects with when a deployed chunk is gone.
  it.each([
    ["Chromium", "Failed to fetch dynamically imported module: http://localhost:5173/assets/InboxArea-3f2a91.js"],
    ["Safari", "Importing a module script failed."],
    ["Firefox", "error loading dynamically imported module: http://localhost:5173/assets/InboxArea-3f2a91.js"],
  ])("recognizes a stale chunk from %s's import failure", (_engine, message) => {
    expect(isModuleLoadError(new TypeError(message))).toBe(true);
  });

  it("reports office canvas failures and resets on a new scene key", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let shouldThrow = true;
    const renderer = create(
      <OfficeCanvasErrorBoundary resetKey="scene-a">
        <ThrowWhen active={shouldThrow} />
      </OfficeCanvasErrorBoundary>,
    );
    expect(textOf(renderer.toJSON())).toContain("Office scene failed to render");

    shouldThrow = false;
    renderer.update(
      <OfficeCanvasErrorBoundary resetKey="scene-b">
        <ThrowWhen active={shouldThrow} />
      </OfficeCanvasErrorBoundary>,
    );
    expect(textOf(renderer.toJSON())).toContain("Recovered child");
  });

  it("renders notifications and stream status", () => {
    const now = new Date(2026, 0, 1, 9, 30).getTime();
    const incoming: NotificationItem = { id: "n1", tone: "warning", message: "Retry needed", timestamp: now };
    const grouped = upsertNotificationItem([incoming], {
      id: "n2",
      tone: "warning",
      message: "Retry needed",
      timestamp: now + 1,
    });
    expect(grouped[0]).toMatchObject({ id: "n1", count: 2 });
    const replacedGroup = upsertNotificationItem(grouped, {
      id: "n3",
      tone: "error",
      message: "Different",
      groupKey: "deploy",
      timestamp: now + 2,
    });
    expect(
      upsertNotificationItem(replacedGroup, {
        id: "n4",
        tone: "success",
        message: "Sent",
        groupKey: "deploy",
        timestamp: now + 3,
      })[0],
    ).toMatchObject({
      id: "n3",
      count: 1,
      message: "Sent",
    });

    const onDismiss = vi.fn();
    let stack!: ReturnType<typeof create>;
    act(() => {
      stack = create(<NotificationStack items={grouped} onDismiss={onDismiss} />);
    });
    expect(textOf(stack.toJSON())).toContain("x 2");
    act(() => {
      stack.root.findByType("button").props.onClick();
    });
    expect(onDismiss).toHaveBeenCalledWith("n1");
    stack.update(<NotificationStack items={[]} onDismiss={onDismiss} />);
    expect(stack.toJSON()).toBeNull();

    // The enter animation must run only on an item's FIRST mount. Grouped
    // upserts move items to the front of the list, which re-inserts their DOM
    // nodes; re-applying the animation class there restarts the keyframe
    // animation from opacity 0 and makes the whole stack flicker translucent
    // during event bursts.
    const itemClasses = (renderer: ReturnType<typeof create>): Map<string, string> => {
      const map = new Map<string, string>();
      for (const node of renderer.root.findAll((candidate) => candidate.type === "div")) {
        const className = String(node.props.className ?? "");
        if (!className.split(" ").includes("notification-item")) {
          continue;
        }
        const message = textOf(node.children as unknown);
        map.set(message, className);
      }
      return map;
    };
    const first: NotificationItem = { id: "e1", tone: "info", message: "First", timestamp: now };
    const second: NotificationItem = { id: "e2", tone: "info", message: "Second", timestamp: now + 1 };
    let enterStack!: ReturnType<typeof create>;
    act(() => {
      enterStack = create(<NotificationStack items={[first]} onDismiss={onDismiss} />);
    });
    expect([...itemClasses(enterStack).values()][0]).toContain("notification-item-enter");
    act(() => {
      enterStack.update(<NotificationStack items={[second, { ...first, count: 2 }]} onDismiss={onDismiss} />);
    });
    const classesAfterReorder = itemClasses(enterStack);
    expect([...classesAfterReorder.entries()].find(([text]) => text.includes("Second"))?.[1]).toContain(
      "notification-item-enter",
    );
    expect([...classesAfterReorder.entries()].find(([text]) => text.includes("First"))?.[1]).not.toContain(
      "notification-item-enter",
    );

    expect(create(<ChatStreamStatusBar status="idle" queuedCount={0} error={null} />).toJSON()).toBeNull();
    expect(textOf(create(<ChatStreamStatusBar status="connecting" queuedCount={0} error={null} />).toJSON())).toContain(
      "Connecting...",
    );
    expect(
      textOf(create(<ChatStreamStatusBar mode="cowork" status="streaming" queuedCount={2} error={null} />).toJSON()),
    ).toContain("Run response streaming (2 queued messages)");
    expect(textOf(create(<ChatStreamStatusBar status="queued" queuedCount={1} error={null} />).toJSON())).toContain(
      "1 message queued",
    );
    expect(
      textOf(create(<ChatStreamStatusBar mode="cowork" status="error" queuedCount={0} error="boom" />).toJSON()),
    ).toContain("Run response error boom");
  });
});
