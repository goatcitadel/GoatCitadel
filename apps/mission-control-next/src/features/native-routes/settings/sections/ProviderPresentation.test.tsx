import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import type { LlmProviderOAuthProblem } from "@goatcitadel/contracts";
import type { OpenAICodexOAuthStatus } from "@goatcitadel/mission-control-shared/api/client";
import { createEmptyLlmTransportDraft } from "@goatcitadel/mission-control-shared/components/LlmTransportFields";
import { ProviderProfileFields } from "./ProviderProfileFields";
import { ProviderModelPicker } from "./ProviderModelPicker";
import { ProviderAdvicePanel } from "./ProviderAdvicePanel";
import { ProviderOAuthPanel } from "./ProviderOAuthPanel";
import { ProviderConnectionDiagnostics } from "./ProviderConnectionDiagnostics";
import { NativeButton, NativeMetricGrid } from "../../primitives";
import { SettingsActionList, SettingsField, SettingsNotice } from "../SettingsShared";
import { createEmptyProviderEditorDraft } from "../../SettingsNativePage";

let renderer: ReactTestRenderer;
afterEach(() => {
  act(() => renderer?.unmount());
});
const field = (label: string) => renderer.root.findAllByType(SettingsField).find((item) => item.props.label === label)!;

describe("extracted provider presentation", () => {
  it("changes one controlled public field while preserving the owner draft and transport", () => {
    const draft = { ...createEmptyProviderEditorDraft(), providerId: "local", label: "Local", apiKeyEnv: "LOCAL_KEY" };
    const setProviderDraft = vi.fn();
    const setTransport = vi.fn();
    act(() => {
      renderer = create(
        <ProviderProfileFields
          providerDraft={draft}
          setProviderDraft={setProviderDraft}
          providerTransportDraft={createEmptyLlmTransportDraft()}
          setProviderTransportDraft={setTransport}
          providerRequestValidation={{ error: null }}
        />,
      );
    });
    act(() =>
      field("Base URL")
        .findByType("input")
        .props.onChange({ target: { value: "http://localhost:1234/v1" } }),
    );
    const changed = setProviderDraft.mock.calls[0]![0](draft);
    expect(changed).toEqual({ ...draft, baseUrl: "http://localhost:1234/v1" });
    expect(draft.baseUrl).toBe("");
    expect(setTransport).not.toHaveBeenCalled();
    expect(
      renderer.root.findAllByType("button").some((item) => String(item.props.children).includes("Save provider")),
    ).toBe(false);
  });

  it.each(["google-adc", "codex-oauth"] as const)("preserves %s credential-field restrictions", (authMode) => {
    act(() => {
      renderer = create(
        <ProviderProfileFields
          providerDraft={{ ...createEmptyProviderEditorDraft(), authMode }}
          setProviderDraft={vi.fn()}
          providerTransportDraft={createEmptyLlmTransportDraft()}
          setProviderTransportDraft={vi.fn()}
          providerRequestValidation={{ error: "Invalid transport draft" }}
        />,
      );
    });
    expect(field("API key env")).toBeUndefined();
    if (authMode === "codex-oauth") expect(field("Credential mode").findByType("select").props.disabled).toBe(true);
    else expect(field("Google Cloud project")).toBeDefined();
    expect(
      renderer.root
        .findAllByType(SettingsNotice)
        .some((item) => item.props.notice.message === "Invalid transport draft"),
    ).toBe(true);
  });

  it("keeps blocked models inert and delegates model staging and local endpoint setup", () => {
    const onSelect = vi.fn();
    const onSetup = vi.fn();
    const base = {
      id: "ready",
      providerId: "provider",
      providerLabel: "Provider",
      model: "model",
      label: "Provider/model",
      searchText: "",
      availability: "ready",
      availabilityReason: "Live",
      endpointIdentity: "localhost",
      credentialStatus: "configured",
      probeState: "ready",
    } as const;
    const props: ComponentProps<typeof ProviderModelPicker> = {
      providers: [],
      universalModelOptions: [
        base,
        { ...base, id: "blocked", availability: "blocked" },
        { ...base, id: "local", providerId: "llamacpp" },
      ],
      modelPickerQuery: "",
      setModelPickerQuery: vi.fn(),
      onSetupLlamaCpp: onSetup,
      onSelect,
    };
    act(() => {
      renderer = create(<ProviderModelPicker {...props} />);
    });
    const items = renderer.root.findByType(SettingsActionList).props.items;
    expect(items[1].actionLabel).toBe("Blocked");
    expect(items[1].onClick).toBeUndefined();
    act(() => {
      items[0].onClick();
      items[2].onClick();
    });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith({ providerId: "provider", model: "model" });
    expect(onSetup).toHaveBeenCalledOnce();
  });

  it("keeps advice unavailable and loading evidence distinct and delegates only its read callback", () => {
    const onLoad = vi.fn();
    act(() => {
      renderer = create(
        <ProviderAdvicePanel
          providerAdvice={{ loading: false, error: "Owner unavailable", data: null }}
          onLoad={onLoad}
        />,
      );
    });
    expect(
      renderer.root.findAllByType(SettingsNotice).some((item) => item.props.notice.message === "Owner unavailable"),
    ).toBe(true);
    const button = renderer.root.findByType("button");
    act(() => button.props.onClick());
    expect(onLoad).toHaveBeenCalledOnce();
    act(() =>
      renderer.update(
        <ProviderAdvicePanel providerAdvice={{ loading: true, error: null, data: null }} onLoad={onLoad} />,
      ),
    );
    expect(renderer.root.findByType("button").props.disabled).toBe(true);
    expect(JSON.stringify(renderer.toJSON())).toContain("Advice has not been loaded.");
  });

  const problem = (kind: LlmProviderOAuthProblem["kind"]) => ({ kind, message: `What to do when it is ${kind}.` });
  const showLogin = (codexOAuthStatus: Partial<OpenAICodexOAuthStatus>) => {
    const refreshCodexOAuthStatus = vi.fn(async () => undefined);
    const props = {
      oauth: {
        codexOAuthStatus,
        codexOAuthConnected: codexOAuthStatus.connected,
        mutation: {},
        refreshCodexOAuthStatus,
      },
      codexSetup: { change: undefined, refresh: vi.fn() },
      hasCodexOAuthProvider: true,
    } as unknown as ComponentProps<typeof ProviderOAuthPanel>;
    act(() => {
      renderer = create(<ProviderOAuthPanel {...props} />);
    });
    return refreshCodexOAuthStatus;
  };
  const button = (label: string) =>
    renderer.root.findAllByType(NativeButton).find((item) => [item.props.children].flat().includes(label));

  it.each([
    [{ available: false, connected: false, problem: problem("no_keychain") }, "No keychain on this computer"],
    [{ available: true, connected: false, problem: problem("unreadable") }, "Sign-in could not be read"],
    [{ available: true, connected: false, requiresReauth: true, problem: problem("unusable") }, "Reauth"],
    [{ available: true, connected: false }, "Not started"],
    [{ available: true, connected: true }, "Connected"],
  ])("shows the ChatGPT login state %j as %s", (codexOAuthStatus, label) => {
    showLogin(codexOAuthStatus);
    expect(renderer.root.findByType(NativeMetricGrid).props.items).toContainEqual({ label: "Login", value: label });
  });

  it("says that the ChatGPT login could not be read and reads it again, before any new login", () => {
    const refresh = showLogin({ available: true, connected: false, problem: problem("unreadable") });
    const text = JSON.stringify(renderer.toJSON());
    expect(text).toContain("What to do when it is unreadable.");
    expect(text).not.toContain("Press Start ChatGPT login.");
    expect(text).not.toContain("Connect ChatGPT");
    act(() => button("Refresh OAuth status")!.props.onClick());
    expect(refresh).toHaveBeenCalledOnce();
    expect(button("Start ChatGPT login")!.props.disabled).toBeFalsy();
  });

  it("offers no ChatGPT login on a computer without a keychain", () => {
    showLogin({ available: false, connected: false, problem: problem("no_keychain") });
    expect(JSON.stringify(renderer.toJSON())).toContain("What to do when it is no_keychain.");
    expect(button("Start ChatGPT login")!.props.disabled).toBe(true);
  });

  it("lets the operator renew or remove a ChatGPT login that can no longer be used", () => {
    showLogin({ available: true, connected: false, requiresReauth: true, problem: problem("unusable") });
    expect(JSON.stringify(renderer.toJSON())).toContain("What to do when it is unusable.");
    expect(button("Reconnect ChatGPT")!.props.disabled).toBeFalsy();
    expect(button("Disconnect")!.props.disabled).toBeFalsy();
  });

  it.each([
    ["no_keychain", false, "No keychain on this computer"],
    ["unreadable", false, "Sign-in could not be read"],
    ["unusable", true, "Reauth"],
  ] as const)("does not call a ChatGPT login missing in the connection details: %s", (kind, requiresReauth, value) => {
    const codexOAuthStatus = { connected: false, requiresReauth, problem: problem(kind) };
    const props = {
      selectedProvider: { providerId: "openai-codex", label: "OpenAI Codex", models: [] },
      secretState: {},
      oauth: { codexOAuthStatus, codexOAuthConnected: false, codexOAuthPending: false },
    } as unknown as ComponentProps<typeof ProviderConnectionDiagnostics>;
    act(() => {
      renderer = create(<ProviderConnectionDiagnostics {...props} />);
    });
    expect(renderer.root.findByType(NativeMetricGrid).props.items).toContainEqual(
      expect.objectContaining({ label: "OAuth", value }),
    );
    const credential = renderer.root.findByType(SettingsActionList).props.items[0];
    expect(credential.description).toBe(problem(kind).message);
    expect(credential.meta).not.toContain("not connected");
  });
});
