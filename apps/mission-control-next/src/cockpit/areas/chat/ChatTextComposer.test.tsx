// @vitest-environment happy-dom
import { act, createRef, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WHATSAPP_REPLY_WINDOW_CLOSED } from "@goatcitadel/contracts";
import type { MissionThreadedActiveSessionSurfaceProps } from "@goatcitadel/threaded-surface-core";
import { ChatTextComposer, ROUTE_CHECK_HINT_DELAY_MS, type ComposerProps } from "./ChatTextComposer";
import { composerSendBlock } from "./composer-send-block";
import { setRunningChatGoal } from "./chat-goal-ui";
import { withoutFileInput } from "./channel-file-input";
type SourcesCode = typeof import("../../../features/threaded-surface/ThreadedExternalSourceStrip");
const cockpitSendBlockReason = (props: ComposerProps) => composerSendBlock(props)?.message ?? null;
const sourcesCode = vi.hoisted(() => ({
  starts: 0,
  held: undefined as Promise<void> | undefined,
  override: undefined as (() => Promise<SourcesCode>) | undefined,
}));
vi.mock(import("./load-chat-composer-sources"), async (importOriginal) => {
  const actual = await importOriginal();
  return { loadChatComposerSources: () => sourcesCode.override?.() ?? actual.loadChatComposerSources() };
});
vi.mock(import("../../../features/threaded-surface/ThreadedExternalSourceStrip"), async (importOriginal) => {
  sourcesCode.starts++;
  await sourcesCode.held;
  return importOriginal();
});

// Catalog labels read the query cache; these tests exercise the controls, so the model id stands in for its name.
vi.mock("../../data/use-model-label", () => ({
  useModelLabel: (_providerId?: string, modelId?: string) => modelId ?? "Unknown model",
  useProviderLabelLookup: () => () => undefined,
}));
vi.mock("./use-chat-model-labels", () => ({ useChatModelLabels: () => (modelId: string) => modelId }));
vi.mock(import("../../data/use-workspace-name"), async (importOriginal) => ({
  ...(await importOriginal()),
  useActiveWorkspaceLabel: () => "Test workspace",
}));
// Width and pointer are off by default (a desktop with a keyboard); the phone and touch tests switch them on.
const media = vi.hoisted(() => ({ phone: false, short: false, coarse: false }));
const phoneOptions = vi.hoisted(() => ({ load: vi.fn<() => Promise<void> | undefined>() }));
const controlWave = vi.hoisted(() => ({ play: vi.fn(), stop: vi.fn() }));
vi.mock("../../ui/use-control-wave", () => ({
  useControlWave: () => controlWave,
  warmControlWave: vi.fn(),
}));
vi.mock(import("./ChatComposerPhoneOptions"), async (importOriginal) => {
  await phoneOptions.load();
  return importOriginal();
});
vi.mock("@goatcitadel/mission-control-shared/hooks/useMediaQuery", () => ({
  useMediaQuery: (query: string) =>
    (media.phone && query === "(width < 640px)") ||
    (media.short && query === "(height <= 480px)") ||
    (media.coarse && query === "(pointer: coarse)"),
}));
vi.mock("../../ui/Sheet", () => ({
  Sheet: ({
    open,
    onOpenChange,
    title,
    children,
  }: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    title: string;
    children: ReactNode;
  }) =>
    open ? (
      <section role="dialog" aria-label={title}>
        <button type="button" aria-label="Close sheet" onClick={() => onOpenChange(false)} />
        {children}
      </section>
    ) : null,
}));

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  media.phone = false;
  media.short = false;
  media.coarse = false;
  controlWave.play.mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function sendButton(): HTMLButtonElement {
  const button = [...container.querySelectorAll("button")].find((element) => element.textContent?.trim() === "Send");
  if (!(button instanceof HTMLButtonElement)) throw new Error("Missing Send button");
  return button;
}

it.each([false, true])("sends immediately with a text-preserving control wave (phone: %s)", async (phone) => {
  media.phone = phone;
  const props = composerProps({ draft: "A message" });
  await act(async () => root.render(<ChatTextComposer props={props} />));
  const button = sendButton();
  await act(async () => {
    button.click();
    expect(props.onSend).toHaveBeenCalledOnce();
  });
  expect(controlWave.play).not.toHaveBeenCalled();
  await act(async () => root.render(<ChatTextComposer props={{ ...props, hasActiveStream: true }} />));
  expect(controlWave.play).toHaveBeenCalledWith(button, button, undefined, {
    preserveText: true,
    stopOnContentChange: true,
  });
  expect(document.activeElement).toBe(props.composerRef.current);
});

it("sends immediately on Enter with a centered wave", async () => {
  const props = composerProps({ draft: "A message" });
  await act(async () => root.render(<ChatTextComposer props={props} />));
  const draft = props.composerRef.current!;
  await act(async () => draft.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  const button = sendButton();
  expect(props.onSend).toHaveBeenCalledOnce();
  await act(async () => root.render(<ChatTextComposer props={{ ...props, hasActiveStream: true }} />));
  expect(controlWave.play).toHaveBeenCalledWith(button, button, undefined, {
    preserveText: true,
    stopOnContentChange: true,
  });
});

it("loads phone options only on request and leaves a dismissed sheet closed when loading completes", async () => {
  let finishLoading!: () => void;
  phoneOptions.load.mockReturnValueOnce(new Promise<void>((resolve) => (finishLoading = resolve)));
  try {
    const props = composerProps();
    await act(async () => root.render(<ChatTextComposer props={props} />));
    media.phone = true;
    await act(async () => root.render(<ChatTextComposer props={props} />));
    expect(phoneOptions.load).not.toHaveBeenCalled();

    const options = container.querySelector<HTMLButtonElement>('button[aria-label="Options"]')!;
    const sheet = () => container.querySelector('[role="dialog"][aria-label="Message options"]');
    const attachButton = () => sheet()?.querySelector('button[aria-label="Attach files"]');
    await act(async () => options.click());
    await vi.waitFor(() => expect(phoneOptions.load).toHaveBeenCalledOnce());
    expect(sheet()?.querySelector('[aria-busy="true"]')?.textContent).toContain("Loading message options");
    expect(attachButton()).toBeNull();
    expect(sheet()?.textContent).toContain("Commands and context");
    await act(async () => sheet()?.querySelector<HTMLButtonElement>('button[aria-label="Close sheet"]')?.click());
    await act(async () => {
      finishLoading();
      await import("./ChatComposerPhoneOptions");
    });
    expect(options.getAttribute("aria-expanded")).toBe("false");
    expect(sheet()).toBeNull();

    await act(async () => options.click());
    await vi.waitFor(() => expect(attachButton()).toBeTruthy());
  } finally {
    finishLoading();
  }
});

it("optional background input preserves the composer while required input and approvals block it", () => {
  const prompt = {
    promptId: "optional",
    turnId: "turn",
    kind: "text" as const,
    title: "Style",
    question: "Which style?",
    required: false,
    delivery: "background" as const,
  };
  expect(cockpitSendBlockReason(composerProps({ pendingUserInput: prompt }))).toBeNull();
  expect(cockpitSendBlockReason(composerProps({ pendingUserInput: { ...prompt, required: true } }))).toContain(
    "decision",
  );
  expect(cockpitSendBlockReason(composerProps({ pendingUserInput: { ...prompt, delivery: undefined } }))).toContain(
    "decision",
  );
  expect(
    cockpitSendBlockReason(
      composerProps({
        pendingUserInput: prompt,
        pendingApproval: {} as MissionThreadedActiveSessionSurfaceProps["pendingApproval"],
      }),
    ),
  ).toContain("decision");
});

function composerProps(overrides: Partial<ComposerProps> = {}): ComposerProps {
  return {
    queueItems: [],
    onResumeAll: vi.fn(),
    onRemoveQueuedItem: vi.fn(),
    draft: "Hello",
    onDraftChange: vi.fn(),
    onSend: vi.fn(),
    onStopActiveTurn: vi.fn(),
    canSend: true,
    sending: false,
    hasActiveStream: false,
    historicalReadOnly: false,
    onReturnToLatest: vi.fn(),
    sessionControlBanner: null,
    pendingApproval: null,
    pendingUserInput: null,
    pendingAttachments: [],
    editingTurnId: null,
    onCancelEdit: vi.fn(),
    routeBoundaryAckRequired: false,
    routeBoundaryAcknowledged: false,
    routePreflight: null,
    routePreflightError: null,
    routePreflightLoading: false,
    providerOptions: [],
    selectedProviderId: undefined,
    selectedModel: undefined,
    modelSwitchDisabled: false,
    onRequestProviderChange: vi.fn(),
    onRequestModelChange: vi.fn(),
    currentThinkingLevel: "standard",
    onSetThinkingLevel: vi.fn(),
    activePersonality: null,
    onOpenPersonalitiesSettings: vi.fn(),
    planningMode: "off",
    onTogglePlanningMode: vi.fn(),
    currentWebMode: "off",
    onSetWebMode: vi.fn(),
    currentReviewDepth: "off",
    onToggleReviewMode: vi.fn(),
    onToggleWorkspaceSnapshot: vi.fn(),
    onRemoveAttachment: vi.fn(),
    fileInputRef: createRef<HTMLInputElement>(),
    onAttachFiles: vi.fn(),
    onUploadFiles: vi.fn(),
    onAcknowledgeRouteBoundary: vi.fn(),
    commandSuggestions: [],
    commandIndex: 0,
    onApplyDraftCommand: vi.fn(),
    onComposerKeyDown: vi.fn(),
    onComposerPaste: vi.fn(),
    onDragEnter: vi.fn(),
    onDragOver: vi.fn(),
    onDragLeave: vi.fn(),
    onDrop: vi.fn(),
    isDragActive: false,
    composerRef: createRef<HTMLTextAreaElement>(),
    selectedSessionId: "session-1",
    ...overrides,
  };
}

/** Opens the composer's + panel; it renders in a portal, so it is found on the document. */
async function openPlusPanel(): Promise<HTMLElement> {
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Add and options"]')!.click());
  await act(async () => vi.dynamicImportSettled());
  const panel = await vi.waitFor(() => {
    const panel = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Add and options"]');
    expect(panel).not.toBeNull();
    expect(buttonIn(panel!, "Commands and context")).toBeDefined();
    return panel!;
  });
  return panel;
}
/** Matches a button's text, or a + panel row's label (its first span; the row also shows a shortcut hint). */
const buttonIn = (scope: ParentNode, label: string) =>
  [...scope.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === label || button.getAttribute("aria-label") === label,
  );

describe("cockpit text composer", () => {
  it("accepts a native startup draft when Chat is ready and the composer has no send warning", async () => {
    const postMessage = vi.fn<(message: Record<string, unknown>) => void>();
    const webview = Object.assign(new EventTarget(), { postMessage });
    vi.stubGlobal("chrome", { webview });
    const props = composerProps({ draft: "" });
    function ReadyComposer() {
      const [draft, onDraftChange] = useState("");
      return (
        <ChatTextComposer
          props={{ ...props, draft, onDraftChange }}
          startupDraftContext={{ key: "ready-chat", label: "New conversation", newChat: true }}
        />
      );
    }
    try {
      await act(async () => root.render(<ReadyComposer />));
      expect(container.querySelector("#cockpit-chat-send-reason")).toBeNull();
      const offer = "4565d705-636c-44f8-81ba-1f7b95b100d7";
      await vi.waitFor(() =>
        expect(postMessage).toHaveBeenCalledWith(
          expect.objectContaining({ type: "goatcitadel.startup-draft", action: "ready" }),
        ),
      );
      const ready = postMessage.mock.calls.find(
        ([message]) => message.type === "goatcitadel.startup-draft" && message.action === "ready",
      )?.[0];
      await act(async () => {
        webview.dispatchEvent(
          new MessageEvent("message", {
            data: {
              ...ready,
              action: "offer",
              origin: window.location.origin,
              offer,
              text: "draft typed before Chat was ready",
              append: false,
              focus: true,
            },
          }),
        );
      });
      expect(container.querySelector("textarea")?.value).toBe("draft typed before Chat was ready");
      expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ action: "ack", outcome: "applied", offer }));
      expect(props.onSend).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("sends a plain reply through the existing controller callback", async () => {
    const props = composerProps();
    await act(async () => root.render(<ChatTextComposer props={props} />));
    await act(async () => sendButton().click());
    expect(props.onSend).toHaveBeenCalledOnce();
  });

  it("passes an immediate Enter to the controller while the display preflight is pending", async () => {
    const props = composerProps({ canSend: false, routePreflightLoading: true });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    expect(sendButton().disabled).toBe(false);
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(props.onSend).toHaveBeenCalledOnce();
  });

  it("only shows the route-check hint once a check outlasts the delay", async () => {
    vi.useFakeTimers();
    try {
      const props = composerProps({ canSend: false, routePreflightLoading: true });
      await act(async () => root.render(<ChatTextComposer props={props} />));
      expect(container.textContent).not.toContain("Checking the selected model");
      expect(container.querySelector("textarea")?.getAttribute("aria-describedby")).toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(ROUTE_CHECK_HINT_DELAY_MS));
      expect(container.textContent).toContain("Checking the selected model");
      await act(async () =>
        root.render(<ChatTextComposer props={{ ...props, canSend: true, routePreflightLoading: false }} />),
      );
      expect(container.textContent).not.toContain("Checking the selected model");
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends attached files alone while the route check is pending", async () => {
    const props = composerProps({
      draft: "",
      canSend: false,
      routePreflightLoading: true,
      pendingAttachments: [{ attachmentId: "a", fileName: "a.txt", mimeType: "text/plain", sizeBytes: 1 }],
    });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    expect(sendButton().disabled).toBe(false);
    await act(async () => sendButton().click());
    expect(props.onSend).toHaveBeenCalledOnce();
  });

  it("offers a way back from a read-only earlier version and links the reason to the draft", async () => {
    const props = composerProps({ historicalReadOnly: true });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    const reason = container.querySelector("#cockpit-chat-send-reason");
    expect(reason?.textContent).toContain("earlier version of the conversation");
    expect(container.querySelector("textarea")?.getAttribute("aria-describedby")).toBe("cockpit-chat-send-reason");
    const back = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Back to latest");
    await act(async () => back?.click());
    expect(props.onReturnToLatest).toHaveBeenCalledOnce();
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it("names the controlling client and never points at another shell for an inline decision", () => {
    const banner = { model: { ownerLabel: "External controller" } } as ComposerProps["sessionControlBanner"];
    expect(cockpitSendBlockReason(composerProps({ sessionControlBanner: banner }))).toContain("External controller");
    const pending = cockpitSendBlockReason(
      composerProps({ pendingApproval: {} as MissionThreadedActiveSessionSurfaceProps["pendingApproval"] }),
    );
    expect(pending).toContain("above");
    expect(pending).not.toMatch(/current Chat|classic/i);
  });

  it("leaves the layout switch to the sidebar instead of a generic classic link under the composer", async () => {
    await act(async () => root.render(<ChatTextComposer props={composerProps()} />));
    const panel = await openPlusPanel();
    expect(buttonIn(panel, "Commands and context")).toBeDefined();
    const labels = [...container.querySelectorAll("button"), ...panel.querySelectorAll("button")].map((b) =>
      b.textContent?.trim(),
    );
    expect(labels).not.toContain("Open classic view");
    expect(labels).not.toContain("More controls");
    expect(cockpitSendBlockReason(composerProps({ canSend: false })) ?? "").not.toMatch(/classic/i);
  });

  it("does not send through a pending decision while the route is checking", async () => {
    const props = composerProps({
      canSend: false,
      routePreflightLoading: true,
      pendingApproval: {} as MissionThreadedActiveSessionSurfaceProps["pendingApproval"],
    });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    expect(textarea.getAttribute("aria-describedby")).toBe("cockpit-chat-send-reason");
    expect(container.querySelector("#cockpit-chat-send-reason")?.hasAttribute("role")).toBe(false);
    await act(async () => textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it("preserves the draft and blocks Enter while the Gateway is unavailable", async () => {
    const props = composerProps({ canSend: false, routePreflightLoading: true });
    await act(async () => root.render(<ChatTextComposer props={props} gatewayUnavailable />));
    expect(sendButton().disabled).toBe(true);
    expect(container.querySelector("textarea")?.value).toBe("Hello");
    expect(container.textContent).toContain("GoatCitadel is unavailable");
    await act(async () =>
      container.querySelector("textarea")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    expect(props.onSend).not.toHaveBeenCalled();
    await act(async () => root.render(<ChatTextComposer props={props} />));
    expect(sendButton().disabled).toBe(false);
    expect(container.querySelector("textarea")?.value).toBe("Hello");
  });

  it("opens personality settings when no presence record is attached", async () => {
    const props = composerProps();
    const openModelOptions = async () =>
      act(async () => {
        const trigger = container.querySelector<HTMLButtonElement>(
          'button[aria-label*="Model and reasoning options"]',
        )!;
        trigger.focus();
        trigger.click();
        await vi.dynamicImportSettled();
      });
    const personalityButton = () =>
      document.body.querySelector<HTMLButtonElement>('button[aria-label$="Open personality settings"]');
    await act(async () => root.render(<ChatTextComposer props={props} />));
    await openModelOptions();
    await vi.waitFor(() => {
      expect(personalityButton()?.disabled).toBe(false);
    });
    const button = personalityButton()!;
    expect(button.textContent?.trim()).toBe("Choose");
    await act(async () => button.click());
    expect(props.onOpenPersonalitiesSettings).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(personalityButton()).toBeNull());
    await act(async () =>
      root.render(<ChatTextComposer props={composerProps({ onOpenPersonalitiesSettings: undefined })} />),
    );
    await openModelOptions();
    await vi.waitFor(() => expect(personalityButton()?.disabled).toBe(true));
  });

  it("keeps attached files sendable and blocks unresolved decisions or route changes", async () => {
    expect(
      cockpitSendBlockReason(
        composerProps({
          pendingAttachments: [{ attachmentId: "a", fileName: "a", mimeType: "text/plain", sizeBytes: 1 }],
        }),
      ),
    ).toBeNull();
    expect(
      cockpitSendBlockReason(
        composerProps({ pendingApproval: {} as MissionThreadedActiveSessionSurfaceProps["pendingApproval"] }),
      ),
    ).toContain("decision");
    expect(cockpitSendBlockReason(composerProps({ routeBoundaryAckRequired: true }))).toContain("Acknowledge");
    expect(cockpitSendBlockReason(composerProps({ canSend: false, providerOptions: [] }))).toBe(
      "No model is connected yet.",
    );
    const props = composerProps({
      draft: "$skill",
      commandSuggestions: [{ key: "one", command: "Skill", description: "Choose a skill", applyValue: "$skill" }],
    });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    expect(sendButton().disabled).toBe(true);
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it("keeps the full attachment name and restores draft focus after removal", async () => {
    const fileName = "meeting-notes-".repeat(20) + ".txt";
    const props = composerProps({
      pendingAttachments: [{ attachmentId: "a", fileName, mimeType: "text/plain", sizeBytes: 1 }],
    });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    const files = container.querySelector('[aria-label="Attached files"]')!;
    expect(files.querySelector("bdi")?.title).toBe(fileName);
    const remove = files.querySelector("button")!;
    remove.focus();
    await act(async () => remove.click());
    expect(props.onRemoveAttachment).toHaveBeenCalledWith("a");
    expect(document.activeElement).toBe(props.composerRef.current);
  });

  it("uses the controller for attached-file send and model selection", async () => {
    const props = composerProps({
      draft: "",
      pendingAttachments: [{ attachmentId: "a", fileName: "a.txt", mimeType: "text/plain", sizeBytes: 1 }],
      providerOptions: [{ providerId: "local", label: "Local", models: ["model-a", "model-b"] }],
      selectedProviderId: "local",
      selectedModel: "model-a",
    });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    await act(async () => sendButton().click());
    expect(props.onSend).toHaveBeenCalledOnce();
    // The chip names the file's type and size, and removes through a lucide icon button, not a glyph.
    expect(container.querySelector('[aria-label="Attached files"]')?.textContent).toContain("Text · 1 B");
    expect(container.querySelector('button[aria-label="Remove a.txt"] svg')).not.toBeNull();
    await act(async () => (container.querySelector('button[aria-label="Remove a.txt"]') as HTMLButtonElement).click());
    expect(props.onRemoveAttachment).toHaveBeenCalledWith("a");
    await act(async () =>
      (container.querySelector('button[aria-label*="Model and reasoning options"]') as HTMLButtonElement).click(),
    );
    await vi.waitFor(() => {
      const select = document.body.querySelector<HTMLSelectElement>('select[aria-label="Model"]');
      expect(select).toBeInstanceOf(HTMLSelectElement);
      expect(select?.disabled).toBe(false);
    });
    const select = document.body.querySelector('select[aria-label="Model"]') as HTMLSelectElement;
    await act(async () => {
      select.value = "model-b";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(props.onRequestModelChange).not.toHaveBeenCalled();
    // The choice is sent when the popover is closed.
    await act(async () =>
      [...document.body.querySelectorAll("button")].find((node) => node.textContent === "Done")!.click(),
    );
    expect(props.onRequestModelChange).toHaveBeenCalledWith("model-b");
  });

  it("sends or cancels an edit branch through the shared controller", async () => {
    const props = composerProps({ draft: "Revised message", editingTurnId: "turn-1" });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    expect(container.textContent).toContain("Editing a new version of this message.");
    const send = [...container.querySelectorAll("button")].find(
      (element) => element.textContent?.trim() === "Send edited message",
    ) as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    await act(async () => send.click());
    expect(props.onSend).toHaveBeenCalledOnce();
    const cancel = [...container.querySelectorAll("button")].find(
      (element) => element.textContent?.trim() === "Cancel edit",
    ) as HTMLButtonElement;
    await act(async () => cancel.click());
    expect(props.onCancelEdit).toHaveBeenCalledOnce();
  });

  it("applies an uncommitted command suggestion on Enter and sends a committed command", async () => {
    const commandSuggestions = [
      { key: "status", command: "/status", description: "Show status", applyValue: "/status" },
    ];
    const partial = composerProps({ draft: "/stat", commandSuggestions });
    await act(async () => root.render(<ChatTextComposer props={partial} />));
    expect(sendButton().disabled).toBe(true);
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    await act(async () => textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(partial.onApplyDraftCommand).toHaveBeenCalledWith("/status");
    expect(partial.onSend).not.toHaveBeenCalled();

    // The palette trigger keeps a complete slash command's suggestion listed; Enter must send, not re-apply.
    const committed = composerProps({ draft: "/status", commandSuggestions });
    await act(async () => root.render(<ChatTextComposer props={committed} />));
    expect(sendButton().disabled).toBe(false);
    await act(async () =>
      (container.querySelector("textarea") as HTMLTextAreaElement).dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      ),
    );
    expect(committed.onSend).toHaveBeenCalledOnce();
    expect(committed.onApplyDraftCommand).not.toHaveBeenCalled();
  });

  it("describes the open suggestion list and keeps the textbox role (U-CH-004)", async () => {
    const commandSuggestions = [
      { key: "status", command: "/status", description: "Show status", applyValue: "/status" },
    ];
    await act(async () => root.render(<ChatTextComposer props={composerProps({ draft: "/", commandSuggestions })} />));
    const draft = container.querySelector<HTMLTextAreaElement>("#cockpit-chat-draft")!;
    const hint = () => document.getElementById("cockpit-composer-suggestions-hint");
    expect(draft.hasAttribute("role")).toBe(false);
    expect(draft.getAttribute("aria-describedby")).toContain("cockpit-composer-suggestions-hint");
    expect(hint()?.textContent).toBe(
      "Suggestions are open. Use the up and down arrows to choose one and Enter to insert it.",
    );
    expect(hint()?.hasAttribute("aria-live")).toBe(false);
    await act(async () => root.render(<ChatTextComposer props={composerProps({ draft: "hello" })} />));
    expect(hint()?.textContent).toBe("");
  });

  it("names the conversation whose message the box holds, so that no other gets a text that was meant for it", async () => {
    const box = () => container.querySelector<HTMLElement>("#cockpit-chat-draft")!;
    await act(async () => root.render(<ChatTextComposer props={composerProps({ selectedSessionId: "session-1" })} />));
    expect(box().dataset.session).toBe("session-1");
    await act(async () => root.render(<ChatTextComposer props={composerProps({ selectedSessionId: "session-2" })} />));
    expect(box().dataset.session).toBe("session-2");
  });

  it("Escape closes the slash menu and keeps the draft", async () => {
    const commandSuggestions = [
      { key: "status", command: "/status", description: "Show status", applyValue: "/status" },
    ];
    const props = composerProps({ draft: "/", commandSuggestions });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    expect(container.querySelector('[role="listbox"]')).not.toBeNull();
    expect(sendButton().disabled).toBe(true);
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => textarea.dispatchEvent(escape));
    expect(escape.defaultPrevented).toBe(true);
    expect(props.onComposerKeyDown).not.toHaveBeenCalled();
    expect(container.querySelector('[role="listbox"]')).toBeNull();
    expect(sendButton().disabled).toBe(false);
    expect(container.textContent).not.toContain("Choose a suggestion");
    expect(textarea.value).toBe("/");
    expect(textarea.hasAttribute("aria-controls")).toBe(false);
    expect(props.onDraftChange).not.toHaveBeenCalled();
    // Hidden items can't take navigation keys, but Shift+Tab still toggles planning.
    await act(async () => {
      for (const key of ["ArrowUp", "ArrowDown", "Tab", "Escape"]) {
        textarea.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      }
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true }));
    });
    expect(props.onComposerKeyDown).toHaveBeenCalledTimes(2);
    expect(props.onComposerKeyDown).toHaveBeenNthCalledWith(1, expect.objectContaining({ key: "Escape" }), true);
    expect(props.onComposerKeyDown).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ key: "Tab", shiftKey: true }),
      true,
    );
    // A dismissed menu does not apply its hidden suggestion on Enter.
    await act(async () => textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(props.onApplyDraftCommand).not.toHaveBeenCalled();
    expect(props.onSend).toHaveBeenCalledOnce();
    await act(async () => root.render(<ChatTextComposer props={{ ...props, historicalReadOnly: true }} />));
    expect(sendButton().disabled).toBe(true);
    // The next keystroke brings the menu back.
    await act(async () => root.render(<ChatTextComposer props={{ ...props, draft: "/s" }} />));
    expect(container.querySelector('[role="listbox"]')).not.toBeNull();
  });

  it("reveals the selected option when results change at the same index", async () => {
    const props = composerProps({
      draft: "/",
      commandIndex: 0,
      commandSuggestions: [{ key: "status", command: "/status", description: "Show status", applyValue: "/status" }],
    });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    const scroll = vi.fn();
    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scroll });
    try {
      await act(async () =>
        root.render(
          <ChatTextComposer
            props={{
              ...props,
              commandSuggestions: [{ key: "help", command: "/help", description: "Show help", applyValue: "/help" }],
            }}
          />,
        ),
      );
      expect(scroll.mock.contexts).toContain(container.querySelector('[role="option"]'));
    } finally {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", descriptor);
      else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    }
  });

  it.each(["touch", "Escape"])("closes Commands and context via %s and returns to the phone draft", async (action) => {
    media.phone = media.coarse = true;
    const palette = {
      enabled: true,
      globalOpen: true,
      query: "missing",
      failures: [],
      onOpen: vi.fn(),
      onQueryChange: vi.fn(),
      onClose: vi.fn(),
      onIndexChange: vi.fn(),
      onSelect: vi.fn(),
      loading: true,
    };
    const props = composerProps({ draft: "Keep this draft", commandSuggestions: [], composerPalette: palette });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    expect(sendButton().disabled).toBe(true);
    const close = container.querySelector<HTMLButtonElement>('button[aria-label="Close Commands and context"]')!;
    const input = container.querySelector<HTMLInputElement>('input[role="combobox"]')!;
    await act(async () => {
      if (action === "touch") close.click();
      else input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(palette.onClose).toHaveBeenCalledOnce();
    const closed = { ...props, composerPalette: { ...palette, globalOpen: false } };
    await act(async () => root.render(<ChatTextComposer props={closed} />));
    expect(container.querySelector('[role="listbox"]')).toBeNull();
    expect(document.activeElement).toBe(container.querySelector("textarea"));
    expect(container.querySelector("textarea")?.value).toBe(props.draft);
    expect(sendButton().disabled).toBe(false);
    expect(props.onDraftChange).not.toHaveBeenCalled();
    expect(props.onSend).not.toHaveBeenCalled();
    expect(palette.onSelect).not.toHaveBeenCalled();
  });

  it.each([
    { key: "ArrowUp", shiftKey: false },
    { key: "Tab", shiftKey: true },
  ])("forwards $key after closing Commands and context on an empty draft", async (shortcut) => {
    const palette = {
      enabled: true,
      globalOpen: true,
      query: "",
      failures: [],
      onOpen: vi.fn(),
      onQueryChange: vi.fn(),
      onClose: vi.fn(),
      onIndexChange: vi.fn(),
      onSelect: vi.fn(),
      loading: false,
    };
    const props = composerProps({ draft: "", composerPalette: palette });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    const close = container.querySelector<HTMLButtonElement>('button[aria-label="Close Commands and context"]')!;
    await act(async () => close.click());
    expect(palette.onClose).toHaveBeenCalledOnce();
    const closed = { ...props, composerPalette: { ...palette, globalOpen: false } };
    await act(async () => root.render(<ChatTextComposer props={closed} />));
    const textarea = container.querySelector("textarea")!;
    await act(async () => textarea.dispatchEvent(new KeyboardEvent("keydown", { ...shortcut, bubbles: true })));
    expect(props.onComposerKeyDown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(shortcut), true);
  });

  it("badges only rows that differ from the usual state, and keeps the menu open while searching", async () => {
    const paletteState = (loading: boolean) => ({
      enabled: true,
      globalOpen: false,
      query: "",
      failures: [],
      onOpen: vi.fn(),
      onQueryChange: vi.fn(),
      onClose: vi.fn(),
      onIndexChange: vi.fn(),
      onSelect: vi.fn(),
      loading,
    });
    const props = composerProps({
      draft: "/",
      commandSuggestions: [
        {
          key: "a",
          command: "/status",
          description: "Show status",
          applyValue: "/status",
          availabilityLabel: "Available",
        },
        {
          key: "b",
          command: "/shell",
          description: "Run one command",
          applyValue: "/shell",
          availabilityLabel: "Needs review",
        },
      ] as ComposerProps["commandSuggestions"],
      composerPalette: paletteState(false),
    });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    const options = [...container.querySelectorAll('[role="option"]')];
    expect(options[0]?.textContent).not.toContain("Available");
    expect(options[1]?.textContent).toContain("Needs review");

    const searching = composerProps({ draft: "/", commandSuggestions: [], composerPalette: paletteState(true) });
    await act(async () => root.render(<ChatTextComposer props={searching} />));
    expect(container.textContent).toContain("Searching");
    const textarea = container.querySelector("textarea")!;
    await act(async () => textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(container.textContent).not.toContain("Searching");
    await act(async () => root.render(<ChatTextComposer props={props} />));
    expect(container.querySelector('[role="listbox"]')).toBeNull();
    await act(async () => root.render(<ChatTextComposer props={{ ...props, selectedSessionId: "other" }} />));
    expect(container.querySelector('[role="listbox"]')).not.toBeNull();
  });

  it("puts the 'choose a suggestion' hint beside Send, not on its own line below", async () => {
    const props = composerProps({
      draft: "/he",
      commandSuggestions: [{ key: "help", command: "/help", description: "Show help", applyValue: "/help" }],
    });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    const hint = [...container.querySelectorAll('[role="status"]')].find((element) =>
      element.textContent?.includes("Choose a suggestion before sending."),
    );
    expect(hint).toBeDefined();
    expect(hint?.parentElement?.contains(sendButton())).toBe(true);
  });

  it("the draft is text-md at every width", async () => {
    await act(async () => root.render(<ChatTextComposer props={composerProps()} />));
    const classes = (container.querySelector("textarea") as HTMLTextAreaElement).className.split(/\s+/);
    expect(classes).toContain("text-md");
    // No breakpoint shrinks it back below 16px, so phones never zoom on focus.
    expect(classes.filter((name) => /(?:^|:)text-(?:xs|sm)$/.test(name))).toEqual([]);
  });

  it("opens the schedule owner without a model turn for the exact provider-free command", async () => {
    const props = composerProps({ draft: "/schedule", canSend: false });
    const onOpenSchedules = vi.fn();
    await act(async () => root.render(<ChatTextComposer props={props} onOpenSchedules={onOpenSchedules} />));
    const button = [...container.querySelectorAll("button")].find(
      (element) => element.textContent?.trim() === "Open schedules",
    ) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    expect(props.onDraftChange).toHaveBeenCalledWith("");
    expect(onOpenSchedules).toHaveBeenCalledOnce();
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it.each(["/timer", "/status"])("passes %s through the controller without model readiness", async (command) => {
    const props = composerProps({
      draft: command,
      canSend: false,
      chatTimerPanel: command === "/timer" ? ({ open: false } as ComposerProps["chatTimerPanel"]) : undefined,
      sessionStatusPanel: command === "/status" ? ({ open: false } as ComposerProps["sessionStatusPanel"]) : undefined,
      commandSuggestions: [{ key: command, command, description: "Local command", applyValue: command }],
    });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    const button = [...container.querySelectorAll("button")].find(
      (element) => element.textContent?.trim() === (command === "/timer" ? "Open timer" : "Show status"),
    ) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(container.textContent).toContain(
      command === "/timer"
        ? "Open a reminder that stays with this conversation."
        : "Show the current status of this conversation",
    );
    expect(container.textContent).toContain("Nothing is sent to the model.");
    await act(async () => button.click());
    expect(props.onSend).toHaveBeenCalledOnce();
    expect(props.onApplyDraftCommand).not.toHaveBeenCalled();
  });

  it("keeps local commands blocked in a historical view or when an attachment is pending", async () => {
    const props = composerProps({
      draft: "/timer",
      canSend: false,
      historicalReadOnly: true,
      chatTimerPanel: { open: false } as ComposerProps["chatTimerPanel"],
    });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    expect(sendButton().disabled).toBe(true);
    await act(async () =>
      root.render(
        <ChatTextComposer
          props={{
            ...props,
            historicalReadOnly: false,
            pendingAttachments: [{ attachmentId: "a", fileName: "a.txt", mimeType: "text/plain", sizeBytes: 1 }],
          }}
        />,
      ),
    );
    expect(sendButton().disabled).toBe(true);
  });

  it("does not send the Enter that confirms an IME composition", async () => {
    const props = composerProps();
    await act(async () => root.render(<ChatTextComposer props={props} />));
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    // Cancelable events, so `defaultPrevented` can tell whether the composer took the Enter.
    const ime229 = new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true, cancelable: true });
    await act(async () => textarea.dispatchEvent(ime229));
    expect(ime229.defaultPrevented).toBe(false);
    const imeComposing = new KeyboardEvent("keydown", {
      key: "Enter",
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => textarea.dispatchEvent(imeComposing));
    expect(imeComposing.defaultPrevented).toBe(false);
    expect(props.onSend).not.toHaveBeenCalled();
    const plainEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => textarea.dispatchEvent(plainEnter));
    expect(plainEnter.defaultPrevented).toBe(true);
    expect(props.onSend).toHaveBeenCalledOnce();
  });

  it("does not choose a command when the Enter key confirms an IME composition in the palette", async () => {
    const props = composerProps({
      commandSuggestions: [{ key: "status", command: "/status", description: "Show status", applyValue: "/status" }],
      composerPalette: {
        enabled: true,
        globalOpen: true,
        query: "",
        failures: [],
        onOpen: vi.fn(),
        onQueryChange: vi.fn(),
        onClose: vi.fn(),
        onIndexChange: vi.fn(),
        onSelect: vi.fn(),
        loading: false,
      },
    });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    const paletteInput = [...container.querySelectorAll("label")]
      .find((label) => label.textContent?.startsWith("Find a command"))
      ?.querySelector("input");
    expect(paletteInput).toBeInstanceOf(HTMLInputElement);
    const input = paletteInput as HTMLInputElement;
    const imeEnter = new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true, cancelable: true });
    await act(async () => input.dispatchEvent(imeEnter));
    expect(imeEnter.defaultPrevented).toBe(false);
    expect(props.composerPalette?.onSelect).not.toHaveBeenCalled();
    const plainEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => input.dispatchEvent(plainEnter));
    expect(plainEnter.defaultPrevented).toBe(true);
    expect(props.composerPalette?.onSelect).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "gives the suggestions listbox to exactly one focused owner with non-tabbable options (palette=%s)",
    async (globalOpen) => {
      const props = composerProps({
        commandSuggestions: [
          { key: "status", command: "/status", description: "Show status", applyValue: "/status" },
          { key: "help", command: "/help", description: "Show help", applyValue: "/help" },
        ],
        commandIndex: 1,
        composerPalette: {
          enabled: true,
          globalOpen,
          query: "",
          failures: [],
          onOpen: vi.fn(),
          onQueryChange: vi.fn(),
          onClose: vi.fn(),
          onIndexChange: vi.fn(),
          onSelect: vi.fn(),
          loading: false,
        },
      });
      await act(async () => root.render(<ChatTextComposer props={props} />));
      const owners = [...container.querySelectorAll('[aria-controls="cockpit-composer-suggestions"]')];
      expect(owners).toHaveLength(1);
      expect(owners[0]!.tagName).toBe(globalOpen ? "INPUT" : "TEXTAREA");
      expect(container.querySelectorAll("[aria-activedescendant]")).toHaveLength(1);
      expect(owners[0]!.getAttribute("aria-activedescendant")).toBe("cockpit-suggestion-1");
      const textarea = container.querySelector("textarea")!;
      // A textarea keeps its implicit textbox role (HTML-ARIA allows no explicit role on it), so it never
      // carries combobox-only aria-expanded; the listbox relationship rides on aria-controls/activedescendant.
      expect(textarea.hasAttribute("role")).toBe(false);
      expect(textarea.hasAttribute("aria-expanded")).toBe(false);
      expect(textarea.getAttribute("aria-autocomplete")).toBe("list");
      const options = [...container.querySelectorAll<HTMLElement>('[role="option"]')];
      expect(options.map((option) => option.tabIndex)).toEqual([-1, -1]);
      expect(container.querySelector(".shadow-overlay")).toBeNull();
      const mouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      options[0]!.dispatchEvent(mouseDown);
      expect(mouseDown.defaultPrevented).toBe(true);
      await act(async () => options[0]!.click());
      expect(props.composerPalette?.onSelect).toHaveBeenCalledWith(props.commandSuggestions[0]);
    },
  );
});

it("keeps governed external-control recovery actions available while send is locked", async () => {
  const onRevoke = vi.fn();
  const onEmergencyTakeover = vi.fn();
  const props = composerProps({
    sessionControlBanner: {
      model: {
        externalControlActive: true,
        sendLocked: true,
        generation: 2,
        pendingRequestCount: 0,
        ownerLabel: "External controller",
        generationLabel: "Generation 2",
        tone: "external-live",
        sendLockReason: "Externally controlled",
        leaseStateLabel: "Live lease",
        capabilitiesLabel: "Send",
        clientInstanceId: "fixture-client",
        companionSessionId: "fixture-companion",
        tokenFingerprint: null,
        lastHeartbeatAt: null,
        leaseExpiresAt: null,
        reconnectExpiresAt: null,
      },
      onRevoke,
      onEmergencyTakeover,
      actionPending: null,
      actionError: null,
      statusError: null,
    } as ComposerProps["sessionControlBanner"],
  });
  await act(async () => root.render(<ChatTextComposer props={props} />));
  await vi.waitFor(() =>
    expect(container.querySelector('[aria-label="Revoke external session control"]')).not.toBeNull(),
  );
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="Revoke external session control"]')!.click(),
  );
  expect(onRevoke).toHaveBeenCalledOnce();
  expect(props.onSend).not.toHaveBeenCalled();
});

it("submits a running turn only through the shared queue admission and preserves blockers", async () => {
  const props = composerProps({
    draft: "Next request",
    sending: true,
    hasActiveStream: true,
    canSend: false,
    canSendWhileRunning: true,
    midTurnDisposition: "queue",
  });
  await act(async () => root.render(<ChatTextComposer props={props} />));
  const queue = [...container.querySelectorAll("button")].find((button) => button.textContent === "Queue message")!;
  expect(queue.disabled).toBe(false);
  await act(async () => queue.click());
  expect(props.onSend).toHaveBeenCalledOnce();
  await act(async () =>
    root.render(<ChatTextComposer props={{ ...props, pendingApproval: { approvalId: "waiting" } as never }} />),
  );
  expect(queue.disabled).toBe(true);
});

const sourceControls = (onLoadCandidates: () => void): NonNullable<ComposerProps["externalSourceControls"]> => ({
  attachments: [],
  candidates: [],
  candidatesSupported: true,
  selectedAttachmentIds: [],
  loading: false,
  error: null,
  canMutate: true,
  busyAttachmentId: null,
  onLoadCandidates,
  onToggleSelect: vi.fn(),
  onClearSelection: vi.fn(),
  onAttach: vi.fn(),
  onReload: vi.fn(),
  onDetach: vi.fn(),
  onRequestKnowledgeSnapshot: vi.fn(),
});

it("loads Sources on first open without transferring held attach intent to another session", async () => {
  expect(sourcesCode.starts).toBe(0);
  let releaseCode!: () => void;
  sourcesCode.held = new Promise<void>((resolve) => {
    releaseCode = resolve;
  });
  try {
    const oldRead = vi.fn();
    const newRead = vi.fn();
    const oldProps = composerProps({ externalSourceControls: sourceControls(oldRead) });
    const newProps = composerProps({ selectedSessionId: "session-2", externalSourceControls: sourceControls(newRead) });
    await act(async () => root.render(<ChatTextComposer props={oldProps} />));
    const openSources = async () => {
      const panel = await openPlusPanel();
      const action = buttonIn(panel, "Sources: none")!;
      await act(async () => {
        action.focus();
        action.click();
      });
    };
    expect(sourcesCode.starts).toBe(0);
    await openSources();
    await vi.waitFor(() => expect(sourcesCode.starts).toBe(1));
    expect(oldRead).not.toHaveBeenCalled();
    await act(async () => root.render(<ChatTextComposer props={newProps} />));
    await act(async () => releaseCode());
    expect(oldRead).not.toHaveBeenCalled();
    expect(newRead).not.toHaveBeenCalled();
    expect(container.querySelector('[role="dialog"][aria-modal="true"]')).toBeNull();

    await openSources();
    await vi.waitFor(() => expect(newRead).toHaveBeenCalledOnce());
    const picker = container.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]')!;
    const close = buttonIn(picker, "Close")!;
    expect(document.activeElement).toBe(close);
    await act(async () => close.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(container.querySelector('[role="dialog"][aria-modal="true"]')).toBeNull();
    expect(newRead).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(newProps.composerRef.current);
    expect(sourcesCode.starts).toBe(1);
  } finally {
    releaseCode();
    sourcesCode.held = undefined;
  }
});

it.each(["desktop", "phone"])("keeps a warm Sources disclosure on %s", async (device) => {
  media.phone = device === "phone";
  const attachment = {
    attachmentId: "att-1",
    sourceId: "src",
    importId: "imp",
    itemId: "item",
    revision: 1,
    normalizedArtifactSha256: "a".repeat(64),
    attachedAt: "2026-10-01T00:00:00Z",
  };
  const controls = {
    attachments: [attachment],
    candidates: [],
    selectedAttachmentIds: [],
    loading: false,
    error: null,
    canMutate: true,
    busyAttachmentId: null,
    onToggleSelect: vi.fn(),
    onClearSelection: vi.fn(),
    onAttach: vi.fn(),
    onDetach: vi.fn(),
    onRequestKnowledgeSnapshot: vi.fn(),
    onReload: vi.fn(),
  } as unknown as NonNullable<ComposerProps["externalSourceControls"]>;
  await act(async () => root.render(<ChatTextComposer props={composerProps({ externalSourceControls: controls })} />));
  if (media.phone) {
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Options"]')!.click());
  }
  const chip = await vi.waitFor(() => {
    const found = [...container.querySelectorAll("button")].find((button) => button.textContent === "Sources: 1");
    expect(found).toBeDefined();
    return found!;
  });
  const readPanel = () => container.querySelector('section[aria-label="Read-only external source attachments"]');
  expect(chip.getAttribute("aria-expanded")).toBe("false");
  expect(document.getElementById(chip.getAttribute("aria-controls")!)?.hidden).toBe(true);
  expect(readPanel()).toBeNull();
  await act(async () => {
    chip.focus();
    chip.click();
  });
  await vi.waitFor(() => expect(readPanel()).not.toBeNull());
  expect(chip.getAttribute("aria-expanded")).toBe("true");
  const panel = readPanel()!;
  expect(panel.closest("[hidden]")).toBeNull();
  await act(async () => chip.click());
  expect(readPanel()).toBe(panel);
  expect(panel.closest("[hidden]")).not.toBeNull();
  await act(async () => chip.click());
  expect(readPanel()).toBe(panel);
  expect(panel.closest("[hidden]")).toBeNull();
  expect(container.querySelector("textarea")?.getAttribute("rows")).toBe("1");
});

describe("composer + panel and message options", () => {
  it("opens attachments and commands from + and keeps message settings separate", async () => {
    const onOpen = vi.fn();
    const props = composerProps({
      composerPalette: { enabled: true, onOpen } as unknown as ComposerProps["composerPalette"],
    });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    expect(buttonIn(container, "Message options")).toBeDefined();
    expect(container.querySelector('button[aria-label="Attach files"]')).toBeNull();
    expect(buttonIn(container, "Plan first")).toBeUndefined();
    expect(container.querySelector('button[aria-label*="Model and reasoning options"]')).not.toBeNull();
    let panel = await openPlusPanel();
    await act(async () => buttonIn(panel, "Attach files")!.click());
    expect(props.onAttachFiles).toHaveBeenCalledOnce();
    expect(document.querySelector('[role="dialog"][aria-label="Add and options"]')).toBeNull();
    panel = await openPlusPanel();
    expect(buttonIn(panel, "Plan first")).toBeUndefined();
    await act(async () => buttonIn(panel, "Commands and context")!.click());
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it("summarizes active modes and changes them without closing the panel", async () => {
    const props = composerProps({ planningMode: "advisory", currentWebMode: "deep", currentReviewDepth: "standard" });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    const trigger = buttonIn(container, "Message options")!;
    expect(trigger.getAttribute("aria-description")).toBe("Plan first, Web: Deep, Review answer");
    expect(trigger.textContent).toBe("3");
    await act(async () => trigger.click());
    const panel = await vi.waitFor(() => {
      const modes = document.querySelector<HTMLElement>('[aria-label="Modes"]');
      expect(modes).toBeTruthy();
      return modes!;
    });
    await act(async () => buttonIn(panel, "Plan first")!.click());
    expect(props.onTogglePlanningMode).toHaveBeenCalledOnce();
    const web = panel.querySelector<HTMLSelectElement>('select[aria-label="Web search"]')!;
    await act(async () => {
      web.value = "auto";
      web.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(props.onSetWebMode).toHaveBeenCalledWith("auto");
    await act(async () => buttonIn(panel, "Review answer")!.click());
    expect(props.onToggleReviewMode).toHaveBeenCalledOnce();
    expect(panel.isConnected).toBe(true);
  });

  it("shows no count at the defaults", async () => {
    const props = composerProps({ planningMode: "off", currentWebMode: "auto", currentReviewDepth: "off" });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    expect(buttonIn(container, "Message options")?.textContent).toBe("");
  });

  it("only offers a microphone shortcut for a working voice input and lets an active talk stop", async () => {
    const props = composerProps({ onToggleVoiceTalk: vi.fn() });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    expect(buttonIn(container, "Push-to-talk")).toBeUndefined();
    await act(async () => root.render(<ChatTextComposer props={{ ...props, voiceInputAvailable: true }} />));
    await act(async () => buttonIn(container, "Push-to-talk")!.click());
    await act(async () =>
      root.render(<ChatTextComposer props={{ ...props, voiceTalkActive: true, voiceBusy: true }} />),
    );
    await act(async () => buttonIn(container, "Stop talking")!.click());
    expect(props.onToggleVoiceTalk).toHaveBeenCalledTimes(2);
  });
});

it("says a message goes ahead of a goal at work, in that conversation only", async () => {
  const placeholder = () => container.querySelector("textarea")?.getAttribute("placeholder");
  await act(async () => setRunningChatGoal("s1"));
  await act(async () => root.render(<ChatTextComposer props={composerProps({ selectedSessionId: "s1" })} />));
  expect(placeholder()).toContain("(your message goes first, then the goal carries on)");
  await act(async () => root.render(<ChatTextComposer props={composerProps({ selectedSessionId: "s2" })} />));
  expect(placeholder()).not.toContain("goal");
  await act(async () => setRunningChatGoal(undefined));
});

describe("touch and phone composer", () => {
  const enter = (init: KeyboardEventInit = {}) =>
    new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init });

  it("keeps Enter as send and the Shift+Enter hint for a keyboard and fine pointer", async () => {
    const props = composerProps();
    await act(async () => root.render(<ChatTextComposer props={props} />));
    expect(container.querySelector("textarea")?.placeholder).toBe("Message GoatCitadel");
    expect(container.querySelector("textarea")?.title).toContain("Shift+Enter for a new line");
    const event = enter();
    await act(async () => container.querySelector("textarea")!.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    expect(props.onSend).toHaveBeenCalledOnce();
  });

  it("makes a plain Enter a new line on touch, hides the Shift hint and sends from the button or Ctrl+Enter", async () => {
    media.coarse = true;
    const props = composerProps();
    await act(async () => root.render(<ChatTextComposer props={props} />));
    expect(container.textContent).not.toContain("Shift+Enter");
    expect(container.querySelector("textarea")?.getAttribute("placeholder")).not.toContain("Shift+Enter");
    const textarea = container.querySelector("textarea")!;
    const plain = enter();
    await act(async () => textarea.dispatchEvent(plain));
    expect(plain.defaultPrevented).toBe(false);
    expect(props.onSend).not.toHaveBeenCalled();
    const ctrl = enter({ ctrlKey: true });
    await act(async () => textarea.dispatchEvent(ctrl));
    expect(ctrl.defaultPrevented).toBe(true);
    expect(props.onSend).toHaveBeenCalledOnce();
    await act(async () => sendButton().click());
    expect(props.onSend).toHaveBeenCalledTimes(2);
  });

  it("still applies a highlighted partial command suggestion with Enter on touch", async () => {
    media.coarse = true;
    const suggestion = {
      applyValue: "/status ",
      label: "/status",
    } as unknown as ComposerProps["commandSuggestions"][number];
    const props = composerProps({ draft: "/sta", commandSuggestions: [suggestion] });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    const event = enter();
    await act(async () => container.querySelector("textarea")!.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    expect(props.onApplyDraftCommand).toHaveBeenCalledWith("/status ");
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it.each(["phone", "landscape"])("keeps Attach, Options and named Send beside the draft on %s", async (device) => {
    media.phone = device === "phone";
    media.short = device === "landscape";
    media.coarse = true;
    const props = composerProps();
    await act(async () => root.render(<ChatTextComposer props={props} />));
    const textarea = container.querySelector("textarea")!;
    expect(textarea.className).toContain("text-md");
    const row = container.querySelector<HTMLElement>('[aria-label="Composer controls"]')!;
    expect(row.parentElement).toBe(textarea.parentElement);
    expect(textarea.getAttribute("rows")).toBe("1");
    await act(async () => buttonIn(textarea.parentElement!, "Attach files")!.click());
    expect(props.onAttachFiles).toHaveBeenCalledOnce();
    const options = row.querySelector<HTMLButtonElement>('button[aria-label="Options"]')!;
    expect(options.getAttribute("aria-expanded")).toBe("false");
    // Mode, model, web and voice controls are not stacked above the draft.
    expect(container.querySelector('button[aria-label*="Model and reasoning options"]')).toBeNull();
    expect(container.querySelector('select[aria-label="Web search"]')).toBeNull();
    expect(container.textContent).not.toContain("Voice and images");
    expect(container.textContent).not.toContain("Commands and context");
    // The hidden file input stays mounted so Attach works from the sheet.
    expect(container.querySelector('input[aria-label="Choose files to attach"]')).not.toBeNull();
    await act(async () => sendButton().click());
    expect(props.onSend).toHaveBeenCalledOnce();
    await act(async () => options.click());
    const sheet = container.querySelector<HTMLElement>('[role="dialog"][aria-label="Message options"]')!;
    expect(options.getAttribute("aria-expanded")).toBe("true");
    await vi.waitFor(() =>
      expect(sheet.querySelector('button[aria-label*="Model and reasoning options"]')).not.toBeNull(),
    );
    expect(sheet.querySelector('button[aria-label="Attach files"]')).not.toBeNull();
    expect(sheet.textContent).toContain("Voice and images");
    expect(sheet.querySelectorAll('input[aria-label="Choose files to attach"]')).toHaveLength(0);
    await act(async () => sheet.querySelector<HTMLButtonElement>('button[aria-label="Attach files"]')!.click());
    expect(props.onAttachFiles).toHaveBeenCalledTimes(2);
  });

  it("keeps the end of a landscape draft in view without following a selection elsewhere", async () => {
    const props = composerProps({ draft: "First line\nSecond line\nLast line" });
    const render = () => act(async () => root.render(<ChatTextComposer props={props} />));
    await render();
    const draft = container.querySelector("textarea")!;
    Object.defineProperty(draft, "scrollHeight", { configurable: true, value: 120 });
    draft.focus();
    draft.setSelectionRange(props.draft.length, props.draft.length);
    media.short = true;
    await render();
    expect(draft.scrollTop).toBeGreaterThan(0);
    media.short = false;
    await render();
    draft.setSelectionRange(0, 4);
    draft.scrollTop = 0;
    media.short = true;
    await render();
    expect(draft.scrollTop).toBe(0);
  });

  it("opens the goal form from the phone's Message options, and closes the sheet", async () => {
    const { closeChatGoalForm, useChatGoalUi } = await import("./chat-goal-ui");
    const Probe = () => <output>{useChatGoalUi().formSessionId ?? "none"}</output>;
    media.phone = true;
    await act(async () =>
      root.render(
        <>
          <ChatTextComposer props={composerProps({ selectedSessionId: "s1" })} />
          <Probe />
        </>,
      ),
    );
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Options"]')!.click());
    const goal = () => container.querySelector<HTMLButtonElement>('button[aria-label="Work until this is done"]');
    await vi.waitFor(() => expect(goal()).not.toBeNull());
    await act(async () => goal()!.click());
    expect(container.querySelector("output")?.textContent).toBe("s1");
    expect(goal()).toBeNull();
    await act(async () => closeChatGoalForm());
  });

  it("keeps a running turn stoppable and queueable from the phone row", async () => {
    media.phone = true;
    const props = composerProps({ hasActiveStream: true, canSendWhileRunning: true });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    const row = container.querySelector<HTMLElement>('[aria-label="Composer controls"]')!;
    await act(async () => row.querySelector<HTMLButtonElement>('button[aria-label="Stop response"]')!.click());
    expect(props.onStopActiveTurn).toHaveBeenCalledOnce();
    expect([...row.querySelectorAll("button")].some((button) => button.textContent === "Queue message")).toBe(true);
  });
});

describe("channel conversation composer", () => {
  const ask = { mode: "ask", channelLabel: "Telegram", targetTitle: "You", status: "on" } as const;
  const post = { mode: "post", channelLabel: "Telegram", targetTitle: "Maya", status: "on" } as const;
  const buttonNamed = (label: string) =>
    [...container.querySelectorAll("button")].find((button) => button.textContent?.trim() === label);
  const placeholder = () => container.querySelector("textarea")?.getAttribute("placeholder");

  it("asks GoatCitadel in the operator's own conversation", async () => {
    const props = composerProps({ channelReply: ask });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    expect(placeholder()).toBe("Ask GoatCitadel. The answer also goes to Telegram.");
    expect(sendButton().disabled).toBe(false);
    await act(async () => sendButton().click());
    expect(props.onSend).toHaveBeenCalledOnce();
  });

  it("posts verbatim in someone else's or a group conversation", async () => {
    const props = composerProps({ channelReply: post });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    expect(placeholder()).toBe("Posts to Maya on Telegram as your bot");
    expect(buttonNamed("Send")).toBeUndefined();
    await act(async () => buttonNamed("Post to Maya")!.click());
    expect(props.onSend).toHaveBeenCalledOnce();
    const group = { ...post, targetTitle: "Family group" };
    await act(async () => root.render(<ChatTextComposer props={{ ...props, channelReply: group }} />));
    expect(placeholder()).toBe("Posts to Family group on Telegram as your bot");
    expect(buttonNamed("Post to Family group")).toBeDefined();
  });

  it("keeps the submit label for a running turn, an edit and a send in flight", async () => {
    await act(async () =>
      root.render(
        <ChatTextComposer
          props={composerProps({ channelReply: post, hasActiveStream: true, canSendWhileRunning: true })}
        />,
      ),
    );
    expect(buttonNamed("Queue message")).toBeDefined();
    await act(async () =>
      root.render(<ChatTextComposer props={composerProps({ channelReply: post, editingTurnId: "turn-1" })} />),
    );
    expect(buttonNamed("Send edited message")).toBeDefined();
    await act(async () =>
      root.render(<ChatTextComposer props={composerProps({ channelReply: post, sending: true })} />),
    );
    expect(buttonNamed("Sending…")).toBeDefined();
  });

  it("hides model and attachment tools in channel conversations", async () => {
    for (const channelReply of [ask, post]) {
      await act(async () => root.render(<ChatTextComposer props={composerProps({ channelReply })} />));
      expect(container.querySelector('button[aria-label*="Model and reasoning options"]')).toBeNull();
      expect(buttonIn(container, "Message options")).toBeUndefined();
      const panel = await openPlusPanel();
      expect(buttonIn(panel, "Attach files")).toBeUndefined();
      expect(panel.querySelector('select[aria-label="Web search"]')).toBeNull();
      expect(buttonIn(panel, "Plan first")).toBeUndefined();
      expect(buttonIn(panel, "Review answer")).toBeUndefined();
      expect(panel.textContent).not.toContain("Voice and images");
      await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    }
    await act(async () => root.render(<ChatTextComposer props={composerProps()} />));
    expect(container.querySelector('button[aria-label*="Model and reasoning options"]')).not.toBeNull();
    const panel = await openPlusPanel();
    expect(buttonIn(panel, "Attach files")).toBeDefined();
    expect(buttonIn(container, "Message options")).toBeDefined();
    expect(panel.textContent).toContain("Voice and images");
  });

  it("keeps the queue, the route notices and the way to a command beside the draft", async () => {
    const props = composerProps({ channelReply: post, routeBoundaryAckRequired: true });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    await import("./ChatRouteNotices");
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(buttonNamed("Acknowledge fallback")).toBeDefined();
    });
    // The model tools are hidden, so the notice cannot send the operator to a model picker.
    expect(buttonNamed("Choose another model")).toBeUndefined();
    expect(buttonIn(await openPlusPanel(), "Commands and context")).toBeDefined();
  });

  it("hides the Options sheet's model and attachment tools on a phone", async () => {
    media.phone = true;
    media.coarse = true;
    const props = composerProps({ channelReply: post });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    expect(placeholder()).toBe("Posts to Maya on Telegram as your bot");
    // The icon button keeps the full label as its accessible name.
    await act(async () => buttonNamed("Post to Maya")!.click());
    expect(props.onSend).toHaveBeenCalledOnce();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Composer controls"] button[aria-label="Options"]')!
        .click(),
    );
    const sheet = container.querySelector<HTMLElement>('[role="dialog"][aria-label="Message options"]')!;
    expect(sheet.querySelector('button[aria-label="Attach files"]')).toBeNull();
    expect(sheet.querySelector('button[aria-label*="Model and reasoning options"]')).toBeNull();
    expect(sheet.textContent).not.toContain("Voice and images");
    expect(sheet.textContent).toContain("Commands and context");
  });

  it("explains a removed channel beside Send and does not send", async () => {
    const props = composerProps({ channelReply: { ...post, status: "removed" } });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    const reason = container.querySelector("#cockpit-chat-send-reason");
    expect(reason?.textContent).toBe("This channel was removed. Its conversations stay readable.");
    expect(container.querySelector("textarea")?.getAttribute("aria-describedby")).toBe("cockpit-chat-send-reason");
    // The button no longer promises where the message would go, and it cannot send.
    expect(buttonNamed("Post to Maya")).toBeUndefined();
    expect(container.querySelector('button[aria-label="Post to Maya"]')).toBeNull();
    expect(sendButton().disabled).toBe(true);
    // Nothing invites typing a message that cannot go anywhere: the box is off and says why instead of "Posts to".
    const draft = container.querySelector("textarea")!;
    expect(draft.disabled).toBe(true);
    expect(draft.placeholder).toBe("This channel was removed. Its conversations stay readable.");
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => container.querySelector("textarea")!.dispatchEvent(enter));
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it("asks for the channel to be turned back on while it is off", async () => {
    const props = composerProps({ channelReply: { ...ask, status: "off" } });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    expect(container.querySelector("#cockpit-chat-send-reason")?.textContent).toBe("Turn Telegram back on to reply.");
    expect(sendButton().disabled).toBe(true);
    expect(cockpitSendBlockReason(props)).toBe("Turn Telegram back on to reply.");
    const draft = container.querySelector("textarea")!;
    expect(draft.disabled).toBe(true);
    expect(draft.placeholder).toBe("Turn Telegram back on to reply.");
  });

  it("says why a WhatsApp reply can't go once their last message is a day old, in the one reason line", async () => {
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
    const whatsapp = { ...post, channelLabel: "WhatsApp" } as const;
    const props = composerProps({
      channelReply: { ...whatsapp, replyWindow: { channelKey: "whatsapp", lastInboundAt: hoursAgo(25) } },
    });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    const reason = container.querySelector("#cockpit-chat-send-reason");
    expect(reason?.textContent).toBe(WHATSAPP_REPLY_WINDOW_CLOSED);
    // The sentence rides the composer's existing reason line: no second live region appears for it.
    expect(container.querySelectorAll('[role="status"], [role="alert"], [aria-live]')).toHaveLength(1);
    expect(reason?.getAttribute("role")).toBe("status");
    const draft = container.querySelector("textarea")!;
    expect(draft.disabled).toBe(true);
    expect(draft.placeholder).toBe(WHATSAPP_REPLY_WINDOW_CLOSED);
    expect(draft.getAttribute("aria-describedby")).toBe("cockpit-chat-send-reason");
    expect(sendButton().disabled).toBe(true);
    expect(cockpitSendBlockReason(props)).toBe(WHATSAPP_REPLY_WINDOW_CLOSED);
    await act(async () =>
      container
        .querySelector("textarea")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })),
    );
    expect(props.onSend).not.toHaveBeenCalled();

    // An hour after their message the window is open, and nothing is blocked.
    const open = composerProps({
      channelReply: { ...whatsapp, replyWindow: { channelKey: "whatsapp", lastInboundAt: hoursAgo(1) } },
    });
    await act(async () => root.render(<ChatTextComposer props={open} />));
    expect(container.querySelector("#cockpit-chat-send-reason")).toBeNull();
    expect(container.querySelectorAll('[role="status"], [role="alert"], [aria-live]')).toHaveLength(0);
    expect(container.querySelector("textarea")!.disabled).toBe(false);
    expect(container.querySelector("textarea")!.placeholder).toBe("Posts to Maya on WhatsApp as your bot");
  });

  it("stays sendable while the channel needs attention", async () => {
    const props = composerProps({ channelReply: { ...post, status: "needs_attention" } });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    expect(container.querySelector("#cockpit-chat-send-reason")).toBeNull();
    expect(container.querySelector("textarea")!.disabled).toBe(false);
    expect(container.querySelector("textarea")!.placeholder).toBe("Posts to Maya on Telegram as your bot");
    await act(async () => buttonNamed("Post to Maya")!.click());
    expect(props.onSend).toHaveBeenCalledOnce();
  });

  it("adds no file from a drop or a paste, and still pastes text", async () => {
    const base = composerProps({ channelReply: post, onDrop: vi.fn(), onComposerPaste: vi.fn() });
    await act(async () => root.render(<ChatTextComposer props={withoutFileInput(base)} />));
    const file = new File(["x"], "a.txt", { type: "text/plain" });
    const fire = (target: Element, type: string, extra: Record<string, unknown>) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      for (const [key, value] of Object.entries(extra)) Object.defineProperty(event, key, { value });
      act(() => void target.dispatchEvent(event));
      return event;
    };
    const drop = fire(container.querySelector("form")!, "drop", { dataTransfer: { types: ["Files"], files: [file] } });
    expect(base.onDrop).not.toHaveBeenCalled();
    expect(drop.defaultPrevented).toBe(true);
    const textarea = container.querySelector("textarea")!;
    const image = fire(textarea, "paste", { clipboardData: { types: ["Files"], files: [file], items: [] } });
    expect(base.onComposerPaste).not.toHaveBeenCalled();
    expect(image.defaultPrevented).toBe(true);
    const text = fire(textarea, "paste", { clipboardData: { types: ["text/plain"], files: [], items: [] } });
    expect(base.onComposerPaste).toHaveBeenCalledOnce();
    expect(text.defaultPrevented).toBe(false);
  });

  it("does not send a file that is attached, with or without a message", async () => {
    const pendingAttachments = [{ attachmentId: "a", fileName: "a.txt", mimeType: "text/plain", sizeBytes: 1 }];
    const reason = "Files aren't sent in channel conversations. Remove them to send.";
    for (const draft of ["", "Hello"]) {
      const props = composerProps({ channelReply: post, pendingAttachments, draft });
      await act(async () => root.render(<ChatTextComposer props={props} />));
      expect((buttonNamed("Post to Maya") as HTMLButtonElement).disabled).toBe(true);
      expect(container.querySelector("#cockpit-chat-send-reason")?.textContent).toBe(reason);
      // The chip stays so the operator can remove the file.
      expect(container.textContent).toContain("a.txt");
      expect(props.onSend).not.toHaveBeenCalled();
    }
  });

  it("shows a neutral, unsendable composer while the channel is being checked", async () => {
    const props = composerProps({ channelCheck: "checking" });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    expect(placeholder()).toBe("Checking this channel…");
    expect(container.querySelector("#cockpit-chat-send-reason")?.textContent).toBe("Checking this channel…");
    expect(sendButton().disabled).toBe(true);
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => container.querySelector("textarea")!.dispatchEvent(enter));
    expect(props.onSend).not.toHaveBeenCalled();
    expect(container.querySelector('button[aria-label="Attach files"]')).toBeNull();
    expect(container.querySelector('button[aria-label*="Model and reasoning options"]')).toBeNull();
    expect(buttonNamed("Plan first")).toBeUndefined();
    expect(container.textContent).not.toContain("Voice and images");
  });

  it("says so when the channel could not be checked", async () => {
    const props = composerProps({ channelCheck: "unavailable" });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    const message = "Couldn't check this channel. Try again from Messaging.";
    expect(placeholder()).toBe(message);
    expect(container.querySelector("#cockpit-chat-send-reason")?.textContent).toBe(message);
    expect(sendButton().disabled).toBe(true);
    expect(cockpitSendBlockReason(props)).toBe(message);
  });
});

it("requires current Sources reload consent and preserves the composer when canceled", async () => {
  const load = vi.fn(async () => {
    throw new TypeError("Failed to fetch dynamically imported module: private-fixture");
  });
  sourcesCode.override = load;
  const reload = vi.spyOn(window.location, "reload").mockImplementation(() => undefined);
  try {
    const { beginApprovalOperation, releaseApprovalOperationCheck } =
      await import("@goatcitadel/mission-control-shared/state/scoped-operation-attempts");
    const controls = sourceControls(vi.fn());
    const props = composerProps({ draft: "Keep this unsent draft", externalSourceControls: controls });
    await act(async () => root.render(<ChatTextComposer props={props} />));
    const action = buttonIn(await openPlusPanel(), "Sources: none")!;
    await act(async () => {
      action.focus();
      action.click();
    });
    await vi.waitFor(() => expect(container.textContent).toContain("Sources could not load."));
    expect(load).toHaveBeenCalledOnce();
    expect(container.textContent).not.toContain("private-fixture");
    const recovery = buttonIn(container, "Reload app");
    expect(recovery).toBeDefined();
    const dialog = () => document.querySelector<HTMLElement>('[role="dialog"][aria-labelledby]');
    const review = async () => {
      recovery!.focus();
      await act(async () => recovery!.click());
      await vi.waitFor(() => {
        const panel = dialog();
        expect(panel?.textContent).toContain("Reload app?");
        expect(panel && buttonIn(panel, "Cancel")).toBeDefined();
      });
      expect(reload).not.toHaveBeenCalled();
      return dialog()!;
    };
    const first = await review();
    const cancel = buttonIn(first, "Cancel")!;
    expect(document.activeElement).toBe(cancel);
    await act(async () => cancel.click());
    await vi.waitFor(() => expect(document.activeElement).toBe(recovery));
    expect(props.composerRef.current?.value).toBe("Keep this unsent draft");
    expect(reload).not.toHaveBeenCalled();

    const confirm = buttonIn(await review(), "Reload app")!;
    const scope = JSON.stringify(["chat-context", "session-1"]);
    const presentation = JSON.stringify(["fixture", "fixture", scope]);
    const key = JSON.stringify(["library-operation", presentation]);
    const pending = beginApprovalOperation(key, "fixture-revision")!;
    try {
      await act(async () => confirm.click());
      expect(reload).not.toHaveBeenCalled();
    } finally {
      releaseApprovalOperationCheck(key, pending);
    }
    await act(async () => {
      confirm.click();
      confirm.click();
    });
    expect(reload).toHaveBeenCalledOnce();
    expect(load).toHaveBeenCalledOnce();
    expect(props.onSend).not.toHaveBeenCalled();
    expect(controls.onLoadCandidates).not.toHaveBeenCalled();
  } finally {
    reload.mockRestore();
    sourcesCode.override = undefined;
  }
});

it.each([
  { device: "desktop", outside: false },
  { device: "desktop", outside: true },
  { device: "phone", outside: false },
])(
  "preserves a cold Sources palette handoff only while focus remains owned ($device, outside=$outside)",
  async ({ device, outside }) => {
    media.phone = device === "phone";
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const load = vi.fn(async () => {
      await held;
      return vi.importActual<SourcesCode>("../../../features/threaded-surface/ThreadedExternalSourceStrip");
    });
    sourcesCode.override = load;
    try {
      const read = vi.fn();
      const props = composerProps({
        externalSourceControls: sourceControls(read),
        commandSuggestions: [
          {
            key: "sources",
            command: "Attach a source",
            description: "Choose a read-only source",
            applyValue: "",
            action: { type: "launch_external_source" },
          },
        ],
      });
      function Harness() {
        const [open, setOpen] = useState(true);
        return (
          <>
            <button type="button">Outside composer</button>
            <ChatTextComposer
              props={{
                ...props,
                composerPalette: {
                  enabled: true,
                  globalOpen: open,
                  query: "",
                  failures: [],
                  onOpen: () => setOpen(true),
                  onClose: () => setOpen(false),
                  onQueryChange: vi.fn(),
                  onIndexChange: vi.fn(),
                  onSelect: vi.fn(),
                  loading: false,
                },
              }}
            />
          </>
        );
      }
      await act(async () => root.render(<Harness />));
      const palette = container.querySelector<HTMLInputElement>('input[role="combobox"]')!;
      await act(async () => {
        palette.focus();
        palette.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      });
      await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
      expect(read).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(props.composerRef.current);
      const other = buttonIn(container, "Outside composer")!;
      if (outside) await act(async () => other.focus());
      await act(async () => {
        release();
        await load.mock.results[0]?.value;
      });
      const picker = () => container.querySelector('[role="dialog"][aria-modal="true"]');
      if (outside) {
        expect(read).not.toHaveBeenCalled();
        expect(picker()).toBeNull();
        expect(document.activeElement).toBe(other);
      } else {
        await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
        expect(picker()?.contains(document.activeElement)).toBe(true);
        if (device === "phone") expect(picker()?.closest('[aria-label="Message options"]')).toBeTruthy();
      }
    } finally {
      release();
      sourcesCode.override = undefined;
    }
  },
);

describe("Escape while a reply runs", () => {
  // The key listener loads once a reply runs.
  const show = (props: ComposerProps) =>
    act(async () => {
      root.render(<ChatTextComposer props={props} />);
      await import("./EscapeToStopResponse");
      await vi.dynamicImportSettled();
    });

  async function pressEscape(target: EventTarget, init: KeyboardEventInit = {}) {
    await act(async () => {
      target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init }));
      // The stop is decided after every other Escape listener has had its turn.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it("stops the reply from the message box or the page, and keeps the draft", async () => {
    const props = composerProps({ draft: "Next question", hasActiveStream: true });
    await show(props);
    await pressEscape(props.composerRef.current!);
    await pressEscape(document.body);
    expect(props.onStopActiveTurn).toHaveBeenCalledTimes(2);
    expect(props.onDraftChange).not.toHaveBeenCalled();
    const stop = [...container.querySelectorAll("button")].find((button) => button.textContent === "Stop response");
    expect(stop?.title).toBe("Stop response (Esc)");
  });

  it("does nothing without a running reply or while it is already stopping", async () => {
    const props = composerProps({ hasActiveStream: false });
    await show(props);
    await pressEscape(document.body);
    await show({ ...props, hasActiveStream: true, isStopPending: true });
    await pressEscape(document.body);
    expect(props.onStopActiveTurn).not.toHaveBeenCalled();
  });

  it.each([
    ["another text field", "<input />", "input"],
    ["an open menu", '<div role="menu"><button type="button">Item</button></div>', "button"],
    ["the inspector", '<aside data-inspector-mode="docked"><button type="button">Close</button></aside>', "button"],
    ["a dialog", '<div role="dialog"><button type="button">OK</button></div>', "button"],
    ["a waiting question", '<form data-chat-waiting-decision=""><input type="radio" /></form>', "input"],
    ["an open tooltip", '<button type="button">Pin</button><span role="tooltip">Pin</span>', "button"],
  ])("leaves Escape to %s", async (_label, html, selector) => {
    const props = composerProps({ hasActiveStream: true });
    await show(props);
    const other = document.createElement("div");
    other.innerHTML = html;
    document.body.append(other);
    try {
      await pressEscape(other.querySelector(selector)!);
      expect(props.onStopActiveTurn).not.toHaveBeenCalled();
    } finally {
      other.remove();
    }
  });

  it("leaves Escape to a tooltip that opened before the reply started and closes first", async () => {
    await show(composerProps({ hasActiveStream: false }));
    const tooltip = document.createElement("span");
    tooltip.setAttribute("role", "tooltip");
    document.body.append(tooltip);
    // Registered before the reply's listener, so the tooltip is gone by the time that one runs.
    const close = () => tooltip.remove();
    document.addEventListener("keydown", close);
    try {
      const props = composerProps({ hasActiveStream: true });
      await show(props);
      await pressEscape(document.body);
      expect(tooltip.isConnected).toBe(false);
      expect(props.onStopActiveTurn).not.toHaveBeenCalled();
      await pressEscape(document.body);
      expect(props.onStopActiveTurn).toHaveBeenCalledOnce();
    } finally {
      document.removeEventListener("keydown", close);
      tooltip.remove();
    }
  });

  it("ignores a held key, so closing something with Escape cannot also stop the reply", async () => {
    const props = composerProps({ hasActiveStream: true });
    await show(props);
    await pressEscape(document.body, { repeat: true });
    expect(props.onStopActiveTurn).not.toHaveBeenCalled();
  });
});
