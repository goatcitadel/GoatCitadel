import type { ChatGeneratedArtifactRecord, ChatUserInputPromptRecord } from "@goatcitadel/contracts";
import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AssistantMessageRenderer,
  copyTextToClipboard,
  parseWorkspaceFileDownloadHref,
  splitStreamingMarkdown,
} from "./AssistantMessageRenderer";
import { normalizeAssistantDisplayText, normalizeCitationDisplayText } from "./assistant-display-text";
import { resetAssistantCodeHighlighterForTests } from "./assistant-code-highlight";
import {
  ChatAttachmentActions,
  downloadChatAttachmentToDevice,
  openChatAttachmentInBrowser,
} from "./ChatAttachmentActions";
import { ChatAttachmentPreviewStack, resetAttachmentPreviewStateForTests } from "./ChatAttachmentPreviewStack";
import { ChatPendingUserInputPanel } from "./ChatPendingUserInputPanel";
import { GeneratedArtifactViewer } from "./GeneratedArtifactViewer";

const apiMocks = vi.hoisted(() => ({
  downloadChatAttachment: vi.fn(),
  downloadFile: vi.fn(),
  fetchChatAttachmentPreview: vi.fn(),
  getGatewayApiBaseUrl: vi.fn(() => "https://gateway-a.example"),
}));

const mermaidMocks = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(),
}));

const highlightLanguagesMocks = vi.hoisted(() => ({
  createAssistantHighlighter: vi.fn(() => ({
    highlight: (_language: string, code: string) => ({
      type: "root" as const,
      children: [{ type: "text" as const, value: code }],
    }),
    listLanguages: () => ["typescript", "javascript", "python"],
  })),
}));

vi.mock("../../api/client", () => ({
  downloadChatAttachment: apiMocks.downloadChatAttachment,
  downloadFile: apiMocks.downloadFile,
  fetchChatAttachmentPreview: apiMocks.fetchChatAttachmentPreview,
  getGatewayApiBaseUrl: apiMocks.getGatewayApiBaseUrl,
}));

vi.mock("mermaid", () => ({
  default: {
    initialize: mermaidMocks.initialize,
    render: mermaidMocks.render,
  },
}));

vi.mock("./assistant-code-highlight-languages", () => ({
  createAssistantHighlighter: highlightLanguagesMocks.createAssistantHighlighter,
}));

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

function normalizedTextOf(node: unknown): string {
  return textOf(node).replace(/\s+/g, " ").trim();
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function flushMacroTask(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
  });
}

async function waitForRenderedContent(renderer: ReactTestRenderer, expected: string): Promise<void> {
  let rendered = "";
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await flush();
    await flushMacroTask();
    const tree = renderer.toJSON();
    rendered = `${textOf(tree)} ${JSON.stringify(tree)}`;
    if (rendered.includes(expected)) {
      return;
    }
  }
  expect(rendered).toContain(expected);
}

function artifact(overrides: Partial<ChatGeneratedArtifactRecord> = {}): ChatGeneratedArtifactRecord {
  return {
    artifactId: "artifact-1",
    sessionId: "session-1",
    workspaceId: "default",
    turnId: "turn-1",
    title: "Generated plan",
    kind: "code",
    content: "console.log('ok')",
    language: "ts",
    sourceSurface: "chat",
    version: 2,
    providerId: "openai",
    model: "gpt-5.4",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:01.000Z",
    ...overrides,
  };
}

function prompt(overrides: Partial<ChatUserInputPromptRecord> = {}): ChatUserInputPromptRecord {
  return {
    promptId: "prompt-1",
    turnId: "turn-1",
    kind: "single_select",
    title: "Choose direction",
    question: "Which path should continue?",
    required: true,
    dismissible: true,
    submitLabel: "Continue",
    expiresAt: "2026-01-01T01:00:00.000Z",
    options: [
      { optionId: "fast", label: "Fast", description: "Prefer speed", helpText: "Useful for a quick pass." },
      { optionId: "deep", label: "Deep", description: "Prefer depth" },
    ],
    ...overrides,
  };
}

function installBrowserDownloadStubs(options: { openedWindow?: Record<string, unknown> | null } = {}) {
  const anchor = {
    href: "",
    download: "",
    rel: "",
    style: { display: "" },
    click: vi.fn(),
    remove: vi.fn(),
  };
  const appendChild = vi.fn();
  const createObjectURL = vi.fn(() => "blob:attachment");
  const revokeObjectURL = vi.fn();
  const openedWindow =
    options.openedWindow === undefined
      ? {
          closed: false,
          opener: {},
          document: { title: "", body: { textContent: "" } },
          location: { href: "" },
          close: vi.fn(),
        }
      : options.openedWindow;

  vi.stubGlobal("window", {
    open: vi.fn(() => openedWindow),
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  });
  vi.stubGlobal("document", {
    createElement: vi.fn(() => anchor),
    body: {
      appendChild,
      removeChild: vi.fn(),
    },
  });
  vi.stubGlobal("URL", {
    createObjectURL,
    revokeObjectURL,
  });
  return { anchor, appendChild, createObjectURL, revokeObjectURL, openedWindow };
}

describe("chat rendering tail coverage", () => {
  let renderer: ReactTestRenderer | null = null;

  beforeEach(() => {
    renderer = null;
    vi.useRealTimers();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    resetAttachmentPreviewStateForTests();
    resetAssistantCodeHighlighterForTests();
    apiMocks.downloadChatAttachment.mockResolvedValue({
      blob: new Blob(["hello"], { type: "text/plain" }),
      fileName: "result.txt",
    });
    apiMocks.downloadFile.mockResolvedValue({
      relativePath: "goatcitadel_out/research-deck.pptx",
      fullPath: "F:/code/personal-ai/workspace/goatcitadel_out/research-deck.pptx",
      size: 3,
      modifiedAt: "2026-08-06T00:00:00.000Z",
      contentType: "application/octet-stream",
      encoding: "base64",
      content: Buffer.from([1, 2, 3]).toString("base64"),
    });
    apiMocks.fetchChatAttachmentPreview.mockResolvedValue({
      attachmentId: "att-1",
      fileName: "notes.txt",
      mimeType: "text/plain",
      mediaType: "text",
      extractPreview: "Preview copy",
      analysisStatus: "ready",
    });
    mermaidMocks.render.mockResolvedValue({ svg: "<svg><text>diagram</text></svg>" });
  });

  afterEach(() => {
    renderer?.unmount();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetAssistantCodeHighlighterForTests();
  });

  it("strips raw html comments even when one pass reveals another comment marker", () => {
    const content = "<!<!-- hidden -->--><strong>Visible</strong>";

    expect(normalizeAssistantDisplayText(content)).toBe("Visible");
    expect(normalizeCitationDisplayText(content)).toBe("Visible");
  });

  it("preserves markdown indentation and fenced code while stripping html outside code", () => {
    const content = [
      "Plan:",
      "  - keep nested spacing",
      "    - keep child spacing",
      "",
      "```html",
      "<section>keep code html</section>",
      "```",
      "",
      "<aside>Visible note</aside>",
    ].join("\n");

    const normalized = normalizeAssistantDisplayText(content);

    expect(normalized).toContain("  - keep nested spacing");
    expect(normalized).toContain("    - keep child spacing");
    expect(normalized).toContain("```html\n<section>keep code html</section>\n```");
    expect(normalized).toContain("Visible note");
    expect(normalized).not.toContain("<aside>");
  });

  it.each([false, true])(
    "preserves HTML tag names inside inline code without rendering HTML (running=%s)",
    async (running) => {
      const content = "Use `<details>` and ``<script>`example</script>``.\n\n<aside>Note</aside>";
      expect(normalizeAssistantDisplayText(content)).toBe("Use `<details>` and ``<script>`example</script>``.\n\nNote");
      renderer = create(
        <AssistantMessageRenderer
          role="assistant"
          content={content}
          running={running}
          streamTurnId="inline-html-code"
        />,
      );
      await flush();
      expect(renderer.root.findAllByType("code").map((code) => textOf(code))).toEqual([
        "<details>",
        "<script>`example</script>",
      ]);
      expect(renderer.root.findAllByType("script")).toHaveLength(0);
      expect(renderer.root.findAllByType("details")).toHaveLength(0);
      expect(renderer.root.findAllByType("aside")).toHaveLength(0);
    },
  );

  it("keeps single-line fences from swallowing later streaming paragraphs", () => {
    const split = splitStreamingMarkdown('intro\n\n```json {"ok":true}```\n\noutro tail');

    expect(split.stable).toBe("intro\n\n");
    expect(split.tail).toBe('```json {"ok":true}```\n\noutro tail');
  });

  it("shows sentences in an untagged fence as wrapped text that still copies", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const draft = "Hi Sam,\n\nThanks for the update. I can make Tuesday at 3pm if that still works.";

    renderer = create(<AssistantMessageRenderer role="assistant" content={`\`\`\`\n${draft}\n\`\`\``} />);

    expect(renderer.root.findAllByProps({ className: "mc-assistant-code-shell" })).toHaveLength(0);
    expect(renderer.root.findAllByType("pre")).toHaveLength(0);
    const body = renderer.root.findByProps({ className: "mc-assistant-prose-fence-body" });
    expect(body.props.children).toBe(draft);
    expect(normalizedTextOf(renderer.toJSON())).toContain("text");
    const copyButton = renderer.root.findByProps({ className: "mc-assistant-code-copy" });
    expect(copyButton.props["aria-label"]).toBe("Copy text");

    await act(async () => {
      copyButton.props.onClick();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith(draft);

    renderer.update(<AssistantMessageRenderer role="assistant" content={`\`\`\`markdown\n${draft}\n\`\`\``} />);
    expect(renderer.root.findAllByProps({ className: "mc-assistant-prose-fence-body" })).toHaveLength(0);
    expect(renderer.root.findAllByType("pre")).toHaveLength(1);
  });

  it("renders empty fenced code blocks as block code, not inline ticks", () => {
    renderer = create(<AssistantMessageRenderer role="assistant" content={"```\n```"} />);

    expect(renderer.root.findAllByProps({ className: "mc-assistant-code-shell" })).toHaveLength(1);
    expect(normalizedTextOf(renderer.toJSON())).toContain("code");
  });

  it("renders decoded assistant text and copies exact source through clipboard APIs", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("window", {
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    });
    vi.stubGlobal("document", undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    renderer = create(
      <AssistantMessageRenderer role="assistant" content={String.raw`Hello \u0057orld`} className="custom" />,
    );
    expect(normalizedTextOf(renderer.toJSON())).toContain("Hello World");

    await act(async () => {
      renderer!.root.findByType("button").props.onClick();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith("Hello \\u0057orld");
    expect(renderer.root.findByType("button").props["aria-label"]).toBe("Response copied to clipboard");

    act(() => {
      vi.advanceTimersByTime(1800);
    });
    expect(renderer.root.findByType("button").props["aria-label"]).toBe("Copy response to clipboard");

    renderer.update(<AssistantMessageRenderer role="user" content="User copy" />);
    expect(renderer.root.findAllByType("button")).toHaveLength(0);
  });

  it("downloads exact workspace-file links through the authenticated API instead of navigating", async () => {
    vi.useFakeTimers();
    const browser = installBrowserDownloadStubs();
    const preventDefault = vi.fn();
    const href = "/api/v1/files/download?relativePath=goatcitadel_out%2Fresearch-deck.pptx";

    renderer = create(<AssistantMessageRenderer role="assistant" content={`[Download the PowerPoint](${href})`} />);
    const link = renderer.root.findByType("a");
    expect(link.props.href).toBe(href);
    const fileIcon = renderer.root.findByProps({ className: "mc-assistant-file-link-icon" });
    expect(fileIcon.props["aria-hidden"]).toBe("true");

    await act(async () => {
      link.props.onClick({ preventDefault });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(preventDefault).toHaveBeenCalledOnce();
    expect(apiMocks.downloadFile).toHaveBeenCalledWith("goatcitadel_out/research-deck.pptx");
    expect(browser.createObjectURL).toHaveBeenCalledWith(expect.any(Blob));
    expect(browser.anchor.download).toBe("research-deck.pptx");
    expect(browser.anchor.click).toHaveBeenCalledOnce();
    expect(browser.appendChild).toHaveBeenCalledWith(browser.anchor);

    renderer.update(<AssistantMessageRenderer role="user" content={`[Untrusted file link](${href})`} />);
    expect(renderer.root.findByType("a").props.onClick).toBeUndefined();
    expect(renderer.root.findAllByProps({ className: "mc-assistant-file-link-icon" })).toHaveLength(0);
  });

  it("recognizes only a single safe relativePath on the exact workspace-file route", () => {
    expect(
      parseWorkspaceFileDownloadHref("/api/v1/files/download?relativePath=goatcitadel_out%2Fresearch-deck.pptx"),
    ).toEqual({
      relativePath: "goatcitadel_out/research-deck.pptx",
      fileName: "research-deck.pptx",
    });
    expect(parseWorkspaceFileDownloadHref("/api/v1/files/download?relativePath=..%2Fsecrets.txt")).toBeUndefined();
    expect(
      parseWorkspaceFileDownloadHref("/api/v1/files/download?relativePath=goatcitadel_out%2Fdeck.pptx&raw=true"),
    ).toBeUndefined();
    expect(
      parseWorkspaceFileDownloadHref(
        "https://example.test/api/v1/files/download?relativePath=goatcitadel_out%2Fdeck.pptx",
      ),
    ).toBeUndefined();
  });

  it("copies the response so far while the assistant is still streaming", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    renderer = create(<AssistantMessageRenderer role="assistant" content="Partial response" running />);
    const copyButton = renderer.root.findByType("button");
    // Copying a long answer mid-stream is useful; the partialness must be stated
    // rather than the action being silently unavailable.
    expect(copyButton.props.disabled).toBe(false);
    expect(copyButton.props["aria-label"]).toBe("Copy the response so far; it is still being written");
    expect(copyButton.props.title).toBe("Copy so far");

    await act(async () => {
      copyButton.props.onClick();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith("Partial response");
    expect(copyButton.props["aria-label"]).toBe("Partial response copied to clipboard");
  });

  it("still refuses to copy an empty response", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    renderer = create(<AssistantMessageRenderer role="assistant" content="   " running />);
    const copyButton = renderer.root.findByType("button");
    expect(copyButton.props.disabled).toBe(true);

    await act(async () => {
      copyButton.props.onClick();
      await Promise.resolve();
    });
    expect(writeText).not.toHaveBeenCalled();
  });

  it("renders gated OpenUI assistant blocks and falls back safely", async () => {
    const openUiProgram = 'root = StatusCard("Renderer ready", "success", "Structured UI rendered.")';

    renderer = create(<AssistantMessageRenderer role="assistant" content={`\`\`\`openui\n${openUiProgram}\n\`\`\``} />);
    expect(renderer.root.findAllByProps({ className: "gc-openui-renderer" })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ className: "mc-assistant-code-shell" })).toHaveLength(1);

    vi.stubGlobal("__GOATCITADEL_OPENUI_RENDERER__", true);
    // Load the lazy renderer chunk up front: a cold import under coverage on CI outlasts the bounded wait below.
    await import("./OpenUiStructuredBlock");
    renderer.unmount();
    renderer = create(<AssistantMessageRenderer role="assistant" content={`\`\`\`openui\n${openUiProgram}\n\`\`\``} />);
    // The renderer loads lazily, and the program text already shows in the code fallback; wait for the renderer itself.
    await waitForRenderedContent(renderer, '"gc-openui-renderer"');
    expect(renderer.root.findAllByProps({ className: "gc-openui-renderer" })).toHaveLength(1);
    expect(normalizedTextOf(renderer.toJSON())).toContain("Renderer ready Success");
    expect(normalizedTextOf(renderer.toJSON())).toContain("Structured UI rendered.");

    renderer.update(
      <AssistantMessageRenderer role="assistant" content={'```openui\nroot = RawHtml("<b>no</b>")\n```'} />,
    );
    expect(renderer.root.findAllByProps({ className: "gc-openui-renderer" })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ className: "mc-assistant-code-shell" })).toHaveLength(1);

    renderer.update(<AssistantMessageRenderer role="user" content={`\`\`\`openui\n${openUiProgram}\n\`\`\``} />);
    expect(renderer.root.findAllByProps({ className: "gc-openui-renderer" })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ className: "mc-assistant-code-shell" })).toHaveLength(1);
  });

  it("keeps streaming markdown splits outside open fenced code blocks", () => {
    expect(splitStreamingMarkdown("foo\n```js\nbar\n```\n\nbaz")).toEqual({
      stable: "foo\n",
      tail: "```js\nbar\n```\n\nbaz",
    });
    expect(splitStreamingMarkdown("foo\n   ```js\nbar\n   ```   \n\nbaz")).toEqual({
      stable: "foo\n",
      tail: "   ```js\nbar\n   ```   \n\nbaz",
    });
    expect(splitStreamingMarkdown("intro\n\n```js\nbar\n\nbaz")).toEqual({
      stable: "intro\n\n",
      tail: "```js\nbar\n\nbaz",
    });
    expect(splitStreamingMarkdown("intro\n\n```js\n```not closed\n\nstill code")).toEqual({
      stable: "intro\n\n",
      tail: "```js\n```not closed\n\nstill code",
    });
    expect(splitStreamingMarkdown("intro\n\n~~~txt\n~~~not closed\n\nstill code")).toEqual({
      stable: "intro\n\n",
      tail: "~~~txt\n~~~not closed\n\nstill code",
    });
  });

  it("animates the streaming tail as one stable container instead of per-token spans", () => {
    renderer = create(
      <AssistantMessageRenderer
        role="assistant"
        content="Visible preview tail"
        running
        streamPresentationMode="smooth"
      />,
    );

    expect(renderer.root.findAllByProps({ className: "mc-assistant-stream-token" })).toHaveLength(0);
    expect(
      renderer.root.findByProps({
        className: "mc-assistant-streaming-tail mc-assistant-streaming-tail-smooth",
      }),
    ).toBeTruthy();
  });

  it("reports clipboard API unavailability without deprecated execCommand fallback", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    });
    vi.stubGlobal("document", undefined);
    vi.stubGlobal("navigator", {});

    await expect(copyTextToClipboard("Copy via textarea")).rejects.toThrow(
      "Clipboard API is unavailable in this environment.",
    );

    renderer = create(<AssistantMessageRenderer role="assistant" content="Copy via textarea" />);
    await act(async () => {
      renderer!.root.findByType("button").props.onClick();
      await Promise.resolve();
    });
    expect(renderer.root.findByType("button").props["aria-label"]).toBe("Copy unavailable from this browser");

    act(() => {
      vi.advanceTimersByTime(1800);
    });
    expect(renderer.root.findByType("button").props["aria-label"]).toBe("Copy response to clipboard");
  });

  it("renders generated artifact variants including Mermaid success and failure states", async () => {
    renderer = create(<GeneratedArtifactViewer artifact={artifact()} compact />);
    expect(textOf(renderer.toJSON())).toContain("Generated plan");
    expect(textOf(renderer.toJSON())).toContain("console.log");

    renderer.update(
      <GeneratedArtifactViewer
        artifact={artifact({
          kind: "text",
          language: undefined,
          content: "plain",
          createdAt: "not-a-date",
          providerId: undefined,
          model: "standalone-model",
          supersedesArtifactId: "artifact-previous",
        })}
      />,
    );
    expect(textOf(renderer.toJSON())).toContain("plain");
    expect(textOf(renderer.toJSON())).toContain("not-a-date");
    expect(textOf(renderer.toJSON())).toContain("standalone-model");
    expect(textOf(renderer.toJSON())).toContain("Supersedes prior version");

    renderer.update(<GeneratedArtifactViewer artifact={artifact({ kind: "html", content: "<strong>Hi</strong>" })} />);
    expect(renderer.root.findByType("iframe").props.srcDoc).toBe("<strong>Hi</strong>");

    renderer.update(<GeneratedArtifactViewer artifact={artifact({ kind: "markdown", content: "**Bold**" })} />);
    expect(textOf(renderer.toJSON())).toContain("Bold");

    renderer.unmount();
    const append = vi.fn();
    const remove = vi.fn();
    vi.stubGlobal("document", {
      createElement: () => ({ style: {}, remove }),
      body: { append },
    });
    renderer = create(<GeneratedArtifactViewer artifact={artifact({ kind: "mermaid", content: "graph TD; A-->B" })} />);
    expect(textOf(renderer.toJSON())).toContain("Rendering diagram");
    await waitForRenderedContent(renderer, "<svg><text>diagram</text></svg>");
    expect(append).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);

    mermaidMocks.render.mockRejectedValueOnce(new Error("bad diagram"));
    renderer.update(<GeneratedArtifactViewer artifact={artifact({ kind: "mermaid", content: "graph TD; bad" })} />);
    await waitForRenderedContent(renderer, "Mermaid render failed");
    expect(textOf(renderer.toJSON())).toContain("bad diagram");
    expect(textOf(renderer.toJSON())).toContain("graph TD; bad");
    expect(append).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenCalledTimes(2);
  });

  it("submits and dismisses pending user input prompts", () => {
    const onSubmit = vi.fn();
    const onDismiss = vi.fn();
    renderer = create(
      <ChatPendingUserInputPanel
        pendingUserInput={prompt()}
        pending={false}
        onSubmit={onSubmit}
        onDismiss={onDismiss}
      />,
    );
    expect(renderer.root.findByProps({ className: "gc-button chat-approval-allow" }).props.disabled).toBe(true);
    act(() => {
      renderer!.root.findAllByType("input")[0]!.props.onChange();
    });
    act(() => {
      renderer!.root.findByProps({ className: "gc-button chat-approval-allow" }).props.onClick();
    });
    expect(onSubmit).toHaveBeenCalledWith({ kind: "single_select", optionId: "fast" });
    act(() => {
      renderer!.root.findByProps({ className: "gc-button chat-approval-deny" }).props.onClick();
    });
    expect(onDismiss).toHaveBeenCalled();

    renderer.update(
      <ChatPendingUserInputPanel
        pendingUserInput={prompt({
          promptId: "prompt-2",
          kind: "text",
          options: undefined,
          multiline: true,
          placeholder: "Explain",
        })}
        pending={false}
        onSubmit={onSubmit}
      />,
    );
    act(() => {
      renderer!.root.findByType("textarea").props.onChange({ target: { value: "  typed answer  " } });
    });
    act(() => {
      renderer!.root.findByProps({ className: "gc-button chat-approval-allow" }).props.onClick();
    });
    expect(onSubmit).toHaveBeenCalledWith({ kind: "text", text: "typed answer" });

    renderer.update(
      <ChatPendingUserInputPanel
        pendingUserInput={prompt({ promptId: "prompt-3", kind: "text", multiline: false, options: undefined })}
        pending
        onSubmit={onSubmit}
        onDismiss={onDismiss}
      />,
    );
    expect(renderer.root.findByType("input").props.disabled).toBe(true);
    renderer.update(<ChatPendingUserInputPanel pendingUserInput={null} pending={false} onSubmit={onSubmit} />);
    expect(renderer.toJSON()).toBeNull();
  });

  it("opens, downloads, and reports attachment action outcomes", async () => {
    vi.useFakeTimers();
    const browser = installBrowserDownloadStubs();

    await expect(openChatAttachmentInBrowser({ attachmentId: "att-1", fileName: " " })).resolves.toBe("opened");
    expect((browser.openedWindow as { location: { href: string } }).location.href).toBe("blob:attachment");

    installBrowserDownloadStubs({ openedWindow: null });
    await expect(openChatAttachmentInBrowser({ attachmentId: "att-1", fileName: "fallback.txt" })).resolves.toBe(
      "downloaded",
    );

    await expect(
      downloadChatAttachmentToDevice({ attachmentId: "att-1", fileName: "fallback.txt" }),
    ).resolves.toBeUndefined();
    expect(apiMocks.downloadChatAttachment).toHaveBeenCalledWith("att-1");

    const onError = vi.fn();
    apiMocks.downloadChatAttachment.mockRejectedValueOnce(new Error("network down"));
    renderer = create(<ChatAttachmentActions attachmentId="att-1" fileName="notes.txt" onError={onError} />);
    await act(async () => {
      renderer!.root.findAllByType("button")[0]!.props.onClick();
      await Promise.resolve();
    });
    expect(textOf(renderer.toJSON())).toContain("network down");
    expect(onError).toHaveBeenCalledWith("network down");

    vi.stubGlobal("window", undefined);
    await expect(downloadChatAttachmentToDevice({ attachmentId: "att-1", fileName: "fallback.txt" })).rejects.toThrow(
      "Attachment downloads are only available",
    );
  });

  it("loads attachment previews, caches in-flight requests, and renders retryable states", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    });

    renderer = create(
      <ChatAttachmentPreviewStack
        attachments={[{ attachmentId: "att-1", fileName: "notes.txt", mimeType: "text/plain", sizeBytes: 1536 }]}
      />,
    );
    expect(textOf(renderer.toJSON())).toContain("Extraction is still preparing");
    await flush();
    expect(textOf(renderer.toJSON())).toContain("Preview copy");

    renderer.update(
      <ChatAttachmentPreviewStack
        attachments={[{ attachmentId: "att-1", fileName: "notes.txt", mimeType: "text/plain", sizeBytes: 1536 }]}
      />,
    );
    expect(apiMocks.fetchChatAttachmentPreview).toHaveBeenCalledTimes(1);

    apiMocks.fetchChatAttachmentPreview.mockResolvedValueOnce({
      attachmentId: "att-2",
      fileName: "audio.mp3",
      mimeType: "audio/mpeg",
      mediaType: "audio",
      transcriptText: "",
      analysisStatus: "queued",
    });
    renderer.update(
      <ChatAttachmentPreviewStack
        attachments={[{ attachmentId: "att-2", fileName: "audio.mp3", mimeType: "audio/mpeg", sizeBytes: 300 }]}
      />,
    );
    await flush();
    expect(textOf(renderer.toJSON())).toContain("queued");
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(apiMocks.fetchChatAttachmentPreview).toHaveBeenCalledWith("att-2");

    apiMocks.fetchChatAttachmentPreview.mockRejectedValueOnce(new Error("preview failed"));
    renderer.update(
      <ChatAttachmentPreviewStack
        attachments={[
          { attachmentId: "att-3", fileName: "bad.bin", mimeType: "application/octet-stream", sizeBytes: 1 },
        ]}
      />,
    );
    await flush();
    expect(textOf(renderer.toJSON())).toContain("Preview unavailable");
    expect(textOf(renderer.toJSON())).toContain("preview failed");

    renderer.update(<ChatAttachmentPreviewStack attachments={[]} />);
    expect(renderer.toJSON()).toBeNull();
  });

  it("never loads the highlighter for an open fence in the streaming tail, only after the message settles", async () => {
    const streamingContent = "Here is code:\n\n```typescript\nconst x: number = 1;\n";

    renderer = create(
      <AssistantMessageRenderer role="assistant" content={streamingContent} running streamTurnId="turn-highlight" />,
    );
    await flush();
    expect(highlightLanguagesMocks.createAssistantHighlighter).not.toHaveBeenCalled();

    renderer.update(
      <AssistantMessageRenderer
        role="assistant"
        content={`${streamingContent}\`\`\`\n\nDone.`}
        running={false}
        streamTurnId="turn-highlight"
      />,
    );
    await flush();
    expect(highlightLanguagesMocks.createAssistantHighlighter).toHaveBeenCalledTimes(1);
  });
});
