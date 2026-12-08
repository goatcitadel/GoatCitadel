// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create as createRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatPendingApprovalPanel } from "./ChatPendingApprovalPanel";
import { ChatPendingUserInputPanel, focusPendingUserInputControl } from "./ChatPendingUserInputPanel";

describe("chat pending blocking panels", () => {
  it("labels optional input as work continuing and uses a polite live region", async () => {
    let renderer!: ReturnType<typeof createRenderer>;
    await act(async () => {
      renderer = createRenderer(
        <ChatPendingUserInputPanel
          pending={false}
          onSubmit={vi.fn()}
          pendingUserInput={{
            turnId: "turn-1",
            promptId: "optional-1",
            kind: "text",
            title: "Style",
            question: "Which style?",
            required: false,
            delivery: "background",
            expiresAt: "2099-01-01T00:00:00.000Z",
          }}
        />,
      );
    });
    expect(JSON.stringify(renderer.toJSON())).toContain("Optional · Work continues");
    expect(renderer.root.findByProps({ role: "status" }).props["aria-live"]).toBe("polite");
    await act(async () => {
      renderer.unmount();
    });
  });
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
    }
    container?.remove();
    root = null;
    container = null;
  });

  it("dismisses a dismissible user-input prompt on Escape", async () => {
    const onDismiss = vi.fn();
    const onSubmit = vi.fn();

    await act(async () => {
      root?.render(
        <ChatPendingUserInputPanel
          pending={false}
          pendingUserInput={{
            turnId: "turn-1",
            promptId: "prompt-1",
            kind: "text",
            title: "Need detail",
            question: "What should happen next?",
            dismissible: true,
          }}
          onSubmit={onSubmit}
          onDismiss={onDismiss}
        />,
      );
    });

    const prompt = container?.querySelector(".chat-user-input-card");
    await act(async () => {
      prompt?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("does not dismiss a required user-input prompt on Escape", async () => {
    const onDismiss = vi.fn();

    await act(async () => {
      root?.render(
        <ChatPendingUserInputPanel
          pending={false}
          pendingUserInput={{
            turnId: "turn-1",
            promptId: "prompt-1",
            kind: "text",
            title: "Need detail",
            question: "What should happen next?",
            dismissible: false,
          }}
          onSubmit={vi.fn()}
          onDismiss={onDismiss}
        />,
      );
    });

    const input = container?.querySelector("input");
    input?.focus();
    expect(document.activeElement).toBe(input);

    await act(async () => {
      input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    expect(onDismiss).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(input);
  });

  it("keeps option help open on the first click and lets Escape close it before dismissing the prompt", async () => {
    const onDismiss = vi.fn();
    await act(async () => {
      root?.render(
        <ChatPendingUserInputPanel
          pending={false}
          pendingUserInput={{
            turnId: "turn-1",
            promptId: "prompt-help",
            kind: "single_select",
            title: "Pick path",
            question: "Which path?",
            dismissible: true,
            options: [{ optionId: "safe", label: "Safe", description: "Use safe path", helpText: "Lower risk" }],
          }}
          onSubmit={vi.fn()}
          onDismiss={onDismiss}
        />,
      );
    });

    const help = container!.querySelector<HTMLButtonElement>("button.chat-user-input-help-hint")!;
    const visibleHelp = () => container!.querySelector('[role="tooltip"]:not([hidden])');
    await act(async () => {
      help.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      help.focus();
    });
    expect(visibleHelp()?.textContent).toBe("Lower risk");
    await act(async () => help.click());
    expect(visibleHelp()?.textContent).toBe("Lower risk");

    const escape = () => help.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await act(async () => {
      escape();
    });
    expect(visibleHelp()).toBeNull();
    expect(document.activeElement).toBe(help);
    expect(onDismiss).not.toHaveBeenCalled();

    await act(async () => help.click());
    expect(visibleHelp()?.textContent).toBe("Lower risk");
    await act(async () => help.blur());
    expect(visibleHelp()).toBeNull();
  });

  it("submits selected and typed user-input prompt responses", async () => {
    const onSubmit = vi.fn();

    await act(async () => {
      root?.render(
        <ChatPendingUserInputPanel
          pending={false}
          pendingUserInput={{
            turnId: "turn-1",
            promptId: "prompt-select",
            kind: "single_select",
            title: "Pick path",
            question: "Which path?",
            submitLabel: "Choose",
            options: [
              { optionId: "safe", label: "Safe", description: "Use safe path", helpText: "Lower risk" },
              { optionId: "fast", label: "Fast", description: "Use fast path" },
            ],
          }}
          onSubmit={onSubmit}
        />,
      );
    });

    const submitButton = [...(container?.querySelectorAll("button") ?? [])].find(
      (item) => item.textContent === "Choose",
    );
    expect(submitButton?.hasAttribute("disabled")).toBe(true);

    const radio = container?.querySelector<HTMLInputElement>('input[type="radio"][value="safe"]');
    await act(async () => {
      radio?.click();
    });
    expect(radio?.checked).toBe(true);
    expect(submitButton?.hasAttribute("disabled")).toBe(false);
    await act(async () => {
      submitButton?.click();
    });
    expect(onSubmit).toHaveBeenCalledWith({ kind: "single_select", optionId: "safe" });

    const textRenderer = createRenderer(
      <ChatPendingUserInputPanel
        pending={false}
        pendingUserInput={{
          turnId: "turn-2",
          promptId: "prompt-text",
          kind: "text",
          title: "Need note",
          question: "What note should be attached?",
          placeholder: "Add note",
          expiresAt: "2026-05-14T12:00:00.000Z",
        }}
        onSubmit={onSubmit}
      />,
    );
    const textInput = textRenderer.root.findByProps({ className: "chat-user-input-input" });
    let textSubmit = textRenderer.root.findByProps({ className: "gc-button chat-approval-allow" });
    expect(textSubmit.props.disabled).toBe(true);
    await act(async () => {
      textInput.props.onChange({ target: { value: "  Continue with evidence  " } });
    });
    textSubmit = textRenderer.root.findByProps({ className: "gc-button chat-approval-allow" });
    expect(textSubmit.props.disabled).toBe(false);
    await act(async () => {
      textSubmit.props.onClick();
    });
    expect(onSubmit).toHaveBeenCalledWith({ kind: "text", text: "Continue with evidence" });
    textRenderer.unmount();
  });

  it("submits secure configuration directly and clears the secret field", async () => {
    const onSubmit = vi.fn();
    const secureRenderer = createRenderer(
      <ChatPendingUserInputPanel
        pending={false}
        pendingUserInput={{
          turnId: "turn-secure",
          promptId: "prompt-secure",
          kind: "text",
          title: "Configure Brave Search",
          question: "Enter the credential needed to enable Brave Search.",
          required: true,
          submitLabel: "Save and verify",
          secureConfiguration: {
            targetId: "brave_search",
            targetLabel: "Brave Search",
            secretFieldLabel: "Brave Search API key",
            acquisitionUrl: "https://brave.com/search/api/",
            acquisitionLabel: "Get a Brave Search API key",
            storage: "os_keychain",
            scope: "installation",
            verification: "live_probe",
          },
        }}
        onSubmit={onSubmit}
      />,
    );

    let secureInput = secureRenderer.root.findByProps({ className: "chat-user-input-input" });
    expect(secureInput.props.type).toBe("password");
    expect(secureInput.props.autoComplete).toBe("new-password");
    expect(JSON.stringify(secureRenderer.toJSON())).toContain("goes directly to the Gateway");
    expect(JSON.stringify(secureRenderer.toJSON())).toContain("excluded from Chat, the model, and memory");
    const acquisitionLink = secureRenderer.root.findByProps({ href: "https://brave.com/search/api/" });
    expect(acquisitionLink.props.target).toBe("_blank");
    expect(acquisitionLink.props.rel).toContain("noopener");
    expect(acquisitionLink.children).toContain("Get a Brave Search API key");

    let secureSubmit = secureRenderer.root.findByProps({ className: "gc-button chat-approval-allow" });
    expect(secureSubmit.props.disabled).toBe(true);
    await act(async () => {
      secureInput.props.onChange({ target: { value: "brave-secret-value" } });
    });
    secureSubmit = secureRenderer.root.findByProps({ className: "gc-button chat-approval-allow" });
    expect(secureSubmit.props.disabled).toBe(false);

    await act(async () => {
      secureSubmit.props.onClick();
    });
    expect(onSubmit).toHaveBeenCalledWith({ kind: "secure_configuration", secret: "brave-secret-value" });
    secureInput = secureRenderer.root.findByProps({ className: "chat-user-input-input" });
    expect(secureInput.props.value).toBe("");
    secureRenderer.unmount();
  });

  it("clears a typed credential synchronously when the active secure prompt changes", async () => {
    const onSubmit = vi.fn();
    const secureConfiguration = {
      targetId: "search.brave",
      targetLabel: "Brave Search",
      secretFieldLabel: "Brave Search API key",
      acquisitionUrl: "https://brave.com/search/api/",
      acquisitionLabel: "Get a Brave Search API key",
      storage: "os_keychain" as const,
      scope: "installation" as const,
      verification: "live_probe" as const,
    };
    const secureRenderer = createRenderer(
      <ChatPendingUserInputPanel
        pending={false}
        pendingUserInput={{
          turnId: "turn-secure-a",
          promptId: "prompt-secure-a",
          kind: "text",
          title: "Configure Brave Search",
          question: "Enter the Brave credential.",
          required: true,
          secureConfiguration,
        }}
        onSubmit={onSubmit}
      />,
    );

    await act(async () => {
      secureRenderer.root
        .findByProps({ className: "chat-user-input-input" })
        .props.onChange({ target: { value: "credential-for-prompt-a" } });
    });
    expect(secureRenderer.root.findByProps({ className: "chat-user-input-input" }).props.value).toBe(
      "credential-for-prompt-a",
    );

    await act(async () => {
      secureRenderer.update(
        <ChatPendingUserInputPanel
          pending={false}
          pendingUserInput={{
            turnId: "turn-secure-b",
            promptId: "prompt-secure-b",
            kind: "text",
            title: "Configure Brave Search again",
            question: "Enter a fresh Brave credential.",
            required: true,
            secureConfiguration,
          }}
          onSubmit={onSubmit}
        />,
      );
    });

    expect(secureRenderer.root.findByProps({ className: "chat-user-input-input" }).props.value).toBe("");
    expect(secureRenderer.root.findByProps({ className: "gc-button chat-approval-allow" }).props.disabled).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
    secureRenderer.unmount();
  });

  it("does not approve or deny approval prompts on Escape", async () => {
    const onApprove = vi.fn();
    const onDeny = vi.fn();

    await act(async () => {
      root?.render(
        <ChatPendingApprovalPanel
          pending={false}
          pendingApproval={{
            approvalId: "approval-1",
            kind: "tool_call",
            toolName: "filesystem.write",
          }}
          onApprove={onApprove}
          onDeny={onDeny}
        />,
      );
    });

    const button = [...(container?.querySelectorAll("button") ?? [])].find((item) => item.textContent === "Allow once");
    button?.focus();
    expect(document.activeElement).toBe(button);

    await act(async () => {
      button?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    expect(onApprove).not.toHaveBeenCalled();
    expect(onDeny).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(button);
  });

  it("wires approval actions to explicit scopes and disables workspace approval without workspace context", async () => {
    const onApprove = vi.fn();
    const onDeny = vi.fn();

    await act(async () => {
      root?.render(
        <ChatPendingApprovalPanel
          pending={false}
          pendingApproval={{
            approvalId: "approval-1",
            kind: "tool_call",
            toolName: "http.get",
            rememberable: true,
            reason: "Need to read the release notes.",
            riskLevel: "caution",
            remainingCount: 2,
            affectedResources: ["README.md"],
            codePreview: "write README.md",
          }}
          onApprove={onApprove}
          onDeny={onDeny}
        />,
      );
    });

    const buttons = [...(container?.querySelectorAll("button") ?? [])];
    const once = buttons.find((item) => item.textContent === "Allow once");
    const session = buttons.find((item) => item.textContent === "Allow in session");
    const workspace = buttons.find((item) => item.textContent === "Allow in workspace");
    const deny = buttons.find((item) => item.textContent === "Deny");

    expect(workspace?.hasAttribute("disabled")).toBe(true);

    await act(async () => {
      once?.click();
      session?.click();
      deny?.click();
    });

    expect(onApprove).toHaveBeenCalledWith("once");
    expect(onApprove).toHaveBeenCalledWith("session");
    expect(onApprove).not.toHaveBeenCalledWith("workspace");
    expect(onDeny).toHaveBeenCalledTimes(1);

    await act(async () => {
      root?.render(
        <ChatPendingApprovalPanel
          pending={false}
          workspaceId="default"
          pendingApproval={{
            approvalId: "approval-2",
            kind: "tool_call",
            toolName: "http.get",
            rememberable: true,
          }}
          onApprove={onApprove}
          onDeny={onDeny}
        />,
      );
    });

    const workspaceEnabled = [...(container?.querySelectorAll("button") ?? [])].find(
      (item) => item.textContent === "Allow in workspace",
    );
    expect(workspaceEnabled?.hasAttribute("disabled")).toBe(false);
    await act(async () => {
      workspaceEnabled?.click();
    });
    expect(container?.textContent).toContain("in the current workspace for 30 days");
    const confirm = [...(container?.querySelectorAll("button") ?? [])].find(
      (item) => item.textContent === "Confirm workspace allow",
    );
    await act(async () => {
      confirm?.click();
    });
    expect(onApprove).toHaveBeenCalledWith("workspace");
  });

  it.each([false, undefined])("offers only one-time approval when rememberable is %s", async (rememberable) => {
    await act(async () => {
      root?.render(
        <ChatPendingApprovalPanel
          pending={false}
          workspaceId="default"
          pendingApproval={{ approvalId: "approval-shell", kind: "shell.exec", toolName: "shell.exec", rememberable }}
          onApprove={vi.fn()}
          onDeny={vi.fn()}
        />,
      );
    });
    const labels = [...(container?.querySelectorAll("button") ?? [])].map((item) => item.textContent);
    expect(labels).toContain("Allow once");
    expect(labels).toContain("Deny");
    expect(labels).not.toContain("Allow in session");
    expect(labels).not.toContain("Allow in workspace");
    expect(container?.textContent).toContain("Only one-time approval is available here.");
    expect(container?.textContent).not.toContain("Code Mode");
  });

  it("limits Code Mode approvals to one-time approval controls", async () => {
    const onApprove = vi.fn();
    const onDeny = vi.fn();

    await act(async () => {
      root?.render(
        <ChatPendingApprovalPanel
          pending={false}
          workspaceId="default"
          pendingApproval={{
            approvalId: "approval-code-mode",
            kind: "code_mode.run",
            codeHash: "code-hash",
            wrapperManifestHash: "wrapper-hash",
            capabilitySnapshotId: "capability-snapshot",
          }}
          onApprove={onApprove}
          onDeny={onDeny}
        />,
      );
    });

    const buttons = [...(container?.querySelectorAll("button") ?? [])];
    expect(buttons.some((item) => item.textContent === "Allow once")).toBe(true);
    expect(buttons.some((item) => item.textContent === "Allow in session")).toBe(false);
    expect(buttons.some((item) => item.textContent === "Allow in workspace")).toBe(false);

    await act(async () => {
      buttons.find((item) => item.textContent === "Allow once")?.click();
    });
    expect(onApprove).toHaveBeenCalledWith("once");
  });

  it("labels every answer control with the blocking question", async () => {
    await act(async () => {
      root?.render(
        <ChatPendingUserInputPanel
          pending={false}
          pendingUserInput={{
            turnId: "turn-label",
            promptId: "prompt-label",
            kind: "text",
            title: "Need detail",
            question: "Which database should I migrate first?",
            placeholder: "Type a name",
          }}
          onSubmit={vi.fn()}
        />,
      );
    });

    const field = container?.querySelector("input[type='text']");
    const labelledBy = field?.getAttribute("aria-labelledby");
    expect(labelledBy).toBeTruthy();
    expect(container?.querySelector(`#${labelledBy}`)?.textContent).toBe("Which database should I migrate first?");
  });

  it("focuses the text field that submits the answer, not the page", async () => {
    await act(async () => {
      root?.render(
        <ChatPendingUserInputPanel
          pending={false}
          pendingUserInput={{
            turnId: "turn-focus",
            promptId: "prompt-focus",
            kind: "text",
            title: "Need detail",
            question: "What should happen next?",
          }}
          onSubmit={vi.fn()}
        />,
      );
    });

    expect(focusPendingUserInputControl()).toBe(true);
    expect(document.activeElement).toBe(container?.querySelector("input[type='text']"));
  });

  it("focuses an option without choosing it for a selection prompt", async () => {
    const onSubmit = vi.fn();
    await act(async () => {
      root?.render(
        <ChatPendingUserInputPanel
          pending={false}
          pendingUserInput={{
            turnId: "turn-select",
            promptId: "prompt-select",
            kind: "single_select",
            title: "Pick one",
            question: "Which environment?",
            options: [
              { optionId: "staging", label: "Staging" },
              { optionId: "production", label: "Production" },
            ],
          }}
          onSubmit={onSubmit}
        />,
      );
    });

    expect(focusPendingUserInputControl()).toBe(true);
    const radios = [...(container?.querySelectorAll("input[type='radio']") ?? [])];
    expect(document.activeElement).toBe(radios[0]);
    expect(radios.every((radio) => !(radio as HTMLInputElement).checked)).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("reports no pending control when the panel is not mounted", () => {
    expect(focusPendingUserInputControl()).toBe(false);
  });
});
