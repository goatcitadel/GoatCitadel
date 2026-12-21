import React from "react";
import { act, create } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";

const monacoMocks = vi.hoisted(() => ({
  loadMonacoEditorRuntime: vi.fn(),
  normalizeMonacoLoaderLanguage: vi.fn((language?: string) => language?.trim().toLowerCase() || "plaintext"),
  shouldRenderMonacoRuntime: vi.fn(() => false),
  stopTheme: vi.fn(),
}));

vi.mock("./monaco-loader", () => ({
  loadMonacoEditorRuntime: monacoMocks.loadMonacoEditorRuntime,
  normalizeMonacoLoaderLanguage: monacoMocks.normalizeMonacoLoaderLanguage,
}));

vi.mock("./monaco-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./monaco-runtime")>();
  return {
    ...actual,
    shouldRenderMonacoRuntime: monacoMocks.shouldRenderMonacoRuntime,
    observeMonacoTheme: vi.fn((apply: (theme: "vs" | "vs-dark") => void) => {
      apply(actual.resolveMonacoTheme());
      return monacoMocks.stopTheme;
    }),
  };
});

import { ChatQueueBar, buildVisibleQueueItems, type ChatQueueItemView } from "./chat/ChatQueueBar";
import { ChatExecutionPlanSummary } from "./chat/ChatExecutionPlanSummary";
import { ConfigFormBuilder } from "./ConfigFormBuilder";
import { GCSegmentedControl } from "./ui/GCSegmentedControl";
import { WorkbenchMonacoEditor } from "./WorkbenchMonacoEditor";

function textOf(node: unknown): string {
  if (node == null) {
    return "";
  }
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(textOf).join(" ");
  }
  if (typeof node === "object" && "children" in node) {
    return ((node as { children?: unknown[] }).children ?? []).map(textOf).join(" ");
  }
  return "";
}

function queueItem(id: string, action: ChatQueueItemView["action"], paused = false): ChatQueueItemView {
  return {
    id,
    action,
    paused,
    label: `Queued ${id}`,
    createdAt: `2026-05-15T00:0${id}.000Z`,
  };
}

function keyEvent(key: string) {
  return { key, preventDefault: vi.fn() };
}

describe("shared loop 24 component tails", () => {
  it("handles segmented-control disabled and keyboard navigation branches", () => {
    const onChange = vi.fn();
    const disabled = create(
      <GCSegmentedControl
        value="alpha"
        ariaLabel="Mode"
        onChange={onChange}
        options={[
          { value: "alpha", label: "Alpha", disabled: true },
          { value: "beta", label: "Beta", disabled: true },
        ]}
      />,
      { createNodeMock: () => ({ focus: vi.fn() }) },
    );
    act(() => {
      disabled.root.findAllByType("button")[0]!.props.onKeyDown(keyEvent("ArrowRight"));
    });
    expect(onChange).not.toHaveBeenCalled();

    const enabled = create(
      <GCSegmentedControl
        value="alpha"
        ariaLabel="Mode"
        onChange={onChange}
        className="extra"
        options={[
          { value: "alpha", label: "Alpha" },
          { value: "beta", label: "Beta", disabled: true },
          { value: "gamma", label: "Gamma" },
        ]}
      />,
      { createNodeMock: () => ({ focus: vi.fn() }) },
    );
    const [alpha, beta, gamma] = enabled.root.findAllByType("button");
    act(() => {
      beta!.props.onKeyDown(keyEvent("ArrowRight"));
    });
    expect(onChange).not.toHaveBeenCalled();
    for (const [button, key, value] of [
      [alpha, "ArrowRight", "gamma"],
      [gamma, "ArrowLeft", "alpha"],
      [alpha, "ArrowDown", "gamma"],
      [gamma, "ArrowUp", "alpha"],
      [gamma, "Home", "alpha"],
      [alpha, "End", "gamma"],
    ] as const) {
      const event = keyEvent(key);
      act(() => {
        button!.props.onKeyDown(event);
      });
      expect(event.preventDefault).toHaveBeenCalled();
      expect(onChange).toHaveBeenLastCalledWith(value);
    }
  });

  it("summarizes queue overflow and exposes queue actions without rendering an empty bar", () => {
    expect(buildVisibleQueueItems([])).toEqual([]);
    const items = [
      queueItem("1", "send"),
      queueItem("2", "edit"),
      queueItem("3", "retry", true),
      queueItem("4", "send"),
    ];
    expect(buildVisibleQueueItems(items)).toMatchObject([
      { id: "1" },
      { id: "2" },
      { id: "__overflow__", label: "+2 more queued", paused: true, createdAt: items[2]!.createdAt },
    ]);

    const onResumeAll = vi.fn();
    const onRemove = vi.fn();
    expect(create(<ChatQueueBar items={[]} onResumeAll={onResumeAll} onRemove={onRemove} />).toJSON()).toBeNull();

    const renderer = create(
      <ChatQueueBar items={items} title="Queued messages" onResumeAll={onResumeAll} onRemove={onRemove} />,
    );
    const text = textOf(renderer.toJSON());
    expect(text).toMatch(/4\s+pending/);
    expect(text).toContain("Resume queued messages");
    expect(text).toContain("Edit queued");
    expect(text).toContain("Additional queued work stays staged");

    act(() => {
      renderer.root
        .findAllByType("button")
        .find((button) => textOf(button.props.children).includes("Resume queued messages"))!
        .props.onClick();
      renderer.root
        .findAllByType("button")
        .find((button) => textOf(button.props.children).includes("Remove"))!
        .props.onClick();
    });
    expect(onResumeAll).toHaveBeenCalled();
    expect(onRemove).toHaveBeenCalledWith("1");
  });

  it("renders config fields and handles number, boolean, and circular-value input branches", () => {
    const onChange = vi.fn();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const renderer = create(
      <ConfigFormBuilder
        value={{ payload: circular, count: 2, enabled: false }}
        onChange={onChange}
        schema={
          {
            catalogId: "integration.loop24",
            title: "Loop 24 config",
            fields: [
              { key: "payload", label: "Payload", type: "text" },
              { key: "count", label: "Count", type: "number" },
              { key: "enabled", label: "Enabled", type: "boolean", advanced: true },
            ],
          } as any
        }
      />,
    );

    expect(renderer.root.findAllByType("input")[0]!.props.value).toBe("");
    act(() => {
      renderer.root.findByType("button").props.onClick();
    });
    const inputs = renderer.root.findAllByType("input");
    act(() => {
      inputs[0]!.props.onChange({ target: { value: "plain" } });
      inputs[1]!.props.onChange({ target: { value: "not-a-number" } });
      inputs[1]!.props.onChange({ target: { value: "42" } });
      inputs[2]!.props.onChange({ target: { checked: true } });
    });
    expect(onChange).toHaveBeenCalledTimes(3);
    expect(onChange).toHaveBeenNthCalledWith(1, { payload: "plain", count: 2, enabled: false });
    expect(onChange).toHaveBeenNthCalledWith(2, { payload: circular, count: 42, enabled: false });
    expect(onChange).toHaveBeenNthCalledWith(3, { payload: circular, count: 2, enabled: true });
  });

  it("renders compact execution plan delegation notes without raw lineage ids", () => {
    const basePlan = {
      planId: "plan-1",
      mode: "chat",
      objective: "Ship loop 24 tests",
      status: "running",
      summary: "Coverage run active",
      source: "operator",
      planningMode: "adaptive",
      advisoryOnly: true,
      steps: [
        {
          stepId: "step-1",
          objective: "Run coverage",
          status: "running",
          summary: "In progress",
          childRunId: "legacy-child-run",
        },
      ],
    } as any;

    const withChildRun = textOf(create(<ChatExecutionPlanSummary plan={basePlan} />).toJSON());
    expect(withChildRun).toContain("Delegated to a child session");
    expect(withChildRun).not.toContain("legacy-child-run");
    expect(withChildRun).not.toContain("deprecated");
    const withoutDelegation = textOf(
      create(
        <ChatExecutionPlanSummary
          plan={{
            ...basePlan,
            steps: [{ ...basePlan.steps[0], childRunId: undefined, status: "pending" }],
          }}
        />,
      ).toJSON(),
    );
    expect(withoutDelegation).toMatch(/Status:\s+pending/);
    expect(withoutDelegation).not.toContain("Delegated to a child session");
  });

  it("renders WorkbenchMonacoEditor fallback and runtime update paths", async () => {
    monacoMocks.shouldRenderMonacoRuntime.mockReset();
    monacoMocks.shouldRenderMonacoRuntime.mockReturnValue(false);
    monacoMocks.loadMonacoEditorRuntime.mockReset();
    monacoMocks.normalizeMonacoLoaderLanguage.mockClear();

    const onFallbackChange = vi.fn();
    const readOnlyFallback = create(<WorkbenchMonacoEditor value="read only source" readOnly />);
    expect(textOf(readOnlyFallback.toJSON())).toContain("read only source");
    const fallback = create(<WorkbenchMonacoEditor value="editable source" height={140} onChange={onFallbackChange} />);
    act(() => {
      fallback.root.findByType("textarea").props.onChange({ target: { value: "typed fallback" } });
    });
    expect(onFallbackChange).toHaveBeenCalledWith("typed fallback");
    expect(fallback.root.findByType("textarea").props.style).toEqual({ minHeight: "140px" });
    readOnlyFallback.unmount();
    fallback.unmount();

    monacoMocks.shouldRenderMonacoRuntime.mockReturnValue(true);
    let changeHandler: (() => void) | undefined;
    let modelValue = "source";
    const model = {
      dispose: vi.fn(),
      getValue: vi.fn(() => modelValue),
      setValue: vi.fn((next: string) => {
        modelValue = next;
        changeHandler?.();
      }),
    };
    const editor = {
      addCommand: vi.fn(),
      dispose: vi.fn(),
      getValue: vi.fn(() => "typed runtime"),
      onDidChangeModelContent: vi.fn((handler: () => void) => {
        changeHandler = handler;
      }),
      updateOptions: vi.fn(),
    };
    const monaco = {
      KeyMod: {
        CtrlCmd: 2048,
        Shift: 1024,
        Alt: 512,
        WinCtrl: 256,
      },
      KeyCode: {
        KeyS: 49,
        KeyP: 46,
      },
      editor: {
        create: vi.fn(() => editor),
        createModel: vi.fn(() => model),
        setModelLanguage: vi.fn(),
        setTheme: vi.fn(),
      },
    };
    const onRuntimeChange = vi.fn();
    monacoMocks.loadMonacoEditorRuntime.mockResolvedValue(monaco);

    let runtime = create(<WorkbenchMonacoEditor value="source" language="diff" onChange={onRuntimeChange} />, {
      createNodeMock: () => ({}),
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(monacoMocks.loadMonacoEditorRuntime).toHaveBeenCalledWith("plaintext");
    expect(monaco.editor.setTheme).toHaveBeenCalledWith("vs-dark");
    act(() => {
      changeHandler?.();
    });
    expect(onRuntimeChange).toHaveBeenCalledWith("typed runtime");

    onRuntimeChange.mockClear();
    model.getValue.mockReturnValueOnce("old source");
    await act(async () => {
      runtime.update(
        <WorkbenchMonacoEditor value="updated source" language="diff" readOnly onChange={onRuntimeChange} />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(monaco.editor.setModelLanguage).toHaveBeenCalledWith(model, "plaintext");
    expect(editor.updateOptions).toHaveBeenCalledWith(
      expect.objectContaining({ readOnly: true, renderLineHighlight: "none", wordWrap: "off" }),
    );
    expect(model.setValue).toHaveBeenCalledWith("updated source");
    expect(onRuntimeChange).not.toHaveBeenCalled();
    runtime.unmount();
    expect(editor.dispose).toHaveBeenCalled();
    expect(model.dispose).toHaveBeenCalled();
    expect(monacoMocks.stopTheme).toHaveBeenCalled();

    let resolveRuntime!: (value: typeof monaco) => void;
    monacoMocks.loadMonacoEditorRuntime.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRuntime = resolve;
      }),
    );
    runtime = create(<WorkbenchMonacoEditor value="late source" />, { createNodeMock: () => ({}) });
    runtime.unmount();
    await act(async () => {
      resolveRuntime(monaco);
      await Promise.resolve();
    });
    expect(monaco.editor.create).toHaveBeenCalledTimes(1);
  });
});
