// @vitest-environment happy-dom
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { MissionThreadedContextDockProps } from "@goatcitadel/threaded-surface-core";
import { afterEach, describe, expect, it, vi } from "vitest";
const switchState = vi.hoisted(() => ({ on: false as boolean | undefined }));
vi.mock("../settings/feature-switches", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useFeatureSwitchOn: () => switchState.on,
}));
import { ChatFeatureSettings } from "./ChatFeatureSettings";

vi.mock("@goatcitadel/mission-control-shared/components/ConfirmModal", () => ({
  ConfirmModal: (props: { open: boolean; confirmDisabled: boolean; onConfirm: () => void }) =>
    props.open ? (
      <button type="button" data-confirm-auto disabled={props.confirmDisabled} onClick={props.onConfirm}>
        Confirm
      </button>
    ) : null,
}));
let tree: ReactTestRenderer;
afterEach(async () => {
  if (tree) await act(async () => tree.unmount());
});
function fixture() {
  return {
    selectedSessionId: "session-1",
    prefs: { subagentPolicy: "ask_when_useful" },
    sending: false,
    automaticFanout: { enabled: false },
    supervisedDelegationAvailable: false,
    codingDelegationAvailable: false,
    providerFallbackAvailable: false,
    providerOptions: [],
    onPrefPatch: vi.fn(async () => {}),
    onSuggestDelegation: vi.fn(async () => {}),
    onRunCodeDelegation: vi.fn(async () => {}),
    onAcceptDelegation: vi.fn(async () => {}),
  } as unknown as MissionThreadedContextDockProps;
}
async function render(dock: MissionThreadedContextDockProps) {
  await act(async () => {
    tree = create(<ChatFeatureSettings dock={dock} />);
  });
}
describe("Cockpit execution settings", () => {
  it("says Subagents in Chat is turned off and links to its switch", async () => {
    switchState.on = false;
    await render(fixture());
    const json = JSON.stringify(tree.toJSON());
    expect(json).toContain("Subagents in Chat is turned off on this installation.");
    expect(json).toContain("Your saved preference is kept.");
    expect(json).toContain("feature-switch-subagents-in-chat");
    expect(json).not.toContain("not enabled for this runtime");
  });
  it("names resumable runs, with no link, when the switch is on but delegation is still unavailable", async () => {
    switchState.on = true;
    await render(fixture());
    const json = JSON.stringify(tree.toJSON());
    expect(json).toContain("Subagents in Chat needs resumable runs");
    expect(json).not.toContain("feature-switch-subagents-in-chat");
    switchState.on = false;
  });
  it("does not claim Subagents in Chat is turned off while the switch has not been read", async () => {
    switchState.on = undefined;
    await render(fixture());
    const json = JSON.stringify(tree.toJSON());
    expect(json).toContain("Supervised delegation is not enabled for this runtime.");
    expect(json).not.toContain("Subagents in Chat is turned off");
    expect(json).not.toContain("feature-switch-subagents-in-chat");
    switchState.on = false;
  });
  it("keeps default-off capabilities visible without activating anything", async () => {
    const dock = fixture();
    await render(dock);
    const select = tree.root.findByProps({ "aria-label": "Subagents" });
    expect(select.props.value).toBe("ask_when_useful");
    expect(select.props.disabled).toBe(true);
    expect(tree.root.findAllByProps({ "aria-label": "Backup 1 provider" })).toHaveLength(0);
    expect(dock.onPrefPatch).not.toHaveBeenCalled();
  });

  const localBackup = { providerId: "local", model: "local-backup", allowLocalToCloud: false };
  const hostedBackup = { providerId: "hosted", model: "hosted-backup", allowLocalToCloud: true };

  function backupFixture() {
    const dock = fixture();
    dock.selectedProviderId = "local";
    dock.selectedModel = "local-primary";
    dock.providerFallbackAvailable = true;
    dock.providerOptions = [
      { providerId: "local", label: "Local", models: ["local-primary", "local-backup"], isLocalRuntime: true },
      { providerId: "hosted", label: "Hosted", models: ["hosted-backup"], defaultModel: "hosted-backup" },
      { providerId: "other", label: "Other", models: ["other-backup"], defaultModel: "other-backup" },
    ];
    return dock;
  }

  const button = (name: string) =>
    tree.root.findAllByType("button").find((item) => (item.props["aria-label"] ?? item.children.join("")) === name)!;
  const clickBackup = async (name: string) =>
    act(async () => {
      const control = button(name);
      expect(control.props.disabled).toBe(false);
      await control.props.onClick();
    });
  const changeBackup = async (name: string, value: string) =>
    act(async () => tree.root.findByProps({ "aria-label": name }).props.onChange({ target: { value } }));

  it("adds up to three distinct backups, keeping same-provider models and consent in order", async () => {
    const dock = backupFixture();
    await render(dock);
    await clickBackup("Add backup");
    expect(button("Save backups").props.disabled).toBe(true);
    await changeBackup("Backup 1 provider", "local");
    await changeBackup("Backup 1 model", "local-primary");
    expect(button("Save backups").props.disabled).toBe(true);
    await changeBackup("Backup 1 model", "local-backup");
    await clickBackup("Add backup");
    await changeBackup("Backup 2 provider", "local");
    await changeBackup("Backup 2 model", " local-backup ");
    expect(button("Save backups").props.disabled).toBe(true);
    await changeBackup("Backup 2 provider", "hosted");
    const consent = tree.root.findByProps({ "aria-label": "Allow local-to-hosted fallback for backup 2" });
    expect(consent.props.checked).toBe(false);
    await act(async () => consent.props.onChange({ target: { checked: true } }));
    await clickBackup("Add backup");
    await changeBackup("Backup 3 provider", "other");
    expect(button("Add backup").props.disabled).toBe(true);
    expect(button("Move backup 1 up").props.disabled).toBe(true);
    expect(button("Move backup 3 down").props.disabled).toBe(true);
    await clickBackup("Move backup 2 up");
    await clickBackup("Move backup 2 down");
    await clickBackup("Save backups");
    expect(dock.onPrefPatch).toHaveBeenCalledWith({
      providerFallbacks: [
        hostedBackup,
        { providerId: "other", model: "other-backup", allowLocalToCloud: false },
        localBackup,
      ],
    });
  });

  it("shows the Gateway's ordered preview and removes saved backups including the last one", async () => {
    const dock = backupFixture();
    dock.prefs = { ...dock.prefs!, providerFallback: localBackup, providerFallbacks: [localBackup, hostedBackup] };
    dock.routePreflight = {
      fallbackPolicy: "armed",
      fallbackTargets: [hostedBackup, localBackup],
    } as unknown as MissionThreadedContextDockProps["routePreflight"];
    await render(dock);
    expect(JSON.stringify(tree.toJSON())).toContain("Available in order: Hosted / hosted-backup, Local / local-backup");
    await clickBackup("Remove backup 1");
    expect(tree.root.findByProps({ "aria-label": "Backup 1 model" }).props.value).toBe("hosted-backup");
    await clickBackup("Remove backup 1");
    await clickBackup("Save backups");
    expect(dock.onPrefPatch).toHaveBeenCalledWith({ providerFallbacks: [] });
  });

  it("reads a legacy backup, preserves a failed save draft and clears it on a chat switch", async () => {
    const dock = backupFixture();
    dock.prefs = { ...dock.prefs!, providerFallback: hostedBackup };
    dock.onPrefPatch = vi.fn(async () => {
      throw new Error("write failed");
    });
    await render(dock);
    expect(tree.root.findByProps({ "aria-label": "Backup 1 model" }).props.value).toBe("hosted-backup");
    await changeBackup("Backup 1 model", "manual-id");
    await clickBackup("Save backups");
    expect(JSON.stringify(tree.toJSON())).toContain("Could not save the backups");
    expect(tree.root.findByProps({ "aria-label": "Backup 1 model" }).props.value).toBe("manual-id");
    await act(async () =>
      tree.update(<ChatFeatureSettings dock={{ ...backupFixture(), selectedSessionId: "session-2" }} />),
    );
    expect(tree.root.findAllByProps({ "aria-label": "Backup 1 model" })).toHaveLength(0);
    expect(JSON.stringify(tree.toJSON())).not.toContain("Could not save the backups");
  });

  it("requires explicit confirmation and cancels it when the project grant becomes unavailable", async () => {
    const dock = fixture();
    dock.automaticFanout = { enabled: true };
    await render(dock);
    const selectAuto = async () =>
      act(async () => {
        tree.root.findByProps({ "aria-label": "Subagents" }).props.onChange({ target: { value: "auto_when_useful" } });
      });
    await selectAuto();
    expect(dock.onPrefPatch).not.toHaveBeenCalled();
    await act(async () => tree.root.findByProps({ "data-confirm-auto": true }).props.onClick());
    expect(dock.onPrefPatch).toHaveBeenCalledWith({ subagentPolicy: "auto_when_useful" });
    await selectAuto();
    dock.automaticFanout = { enabled: false, unavailableReason: "Grant expired" };
    await act(async () => tree.update(<ChatFeatureSettings dock={dock} />));
    expect(tree.root.findAllByProps({ "data-confirm-auto": true })).toHaveLength(0);
    expect(dock.onPrefPatch).toHaveBeenCalledTimes(1);
  });
  it("requires a new auto-delegation confirmation after switching between eligible conversations", async () => {
    const first = { ...fixture(), automaticFanout: { enabled: true } };
    const second = { ...fixture(), selectedSessionId: "session-2", automaticFanout: { enabled: true } };
    await render(first);
    const selectAuto = async () =>
      act(async () => {
        tree.root.findByProps({ "aria-label": "Subagents" }).props.onChange({ target: { value: "auto_when_useful" } });
      });
    await selectAuto();
    expect(tree.root.findAllByProps({ "data-confirm-auto": true })).toHaveLength(1);
    await act(async () => tree.update(<ChatFeatureSettings dock={second} />));
    expect(tree.root.findAllByProps({ "data-confirm-auto": true })).toHaveLength(0);
    expect(first.onPrefPatch).not.toHaveBeenCalled();
    expect(second.onPrefPatch).not.toHaveBeenCalled();
    await selectAuto();
    await act(async () => tree.root.findByProps({ "data-confirm-auto": true }).props.onClick());
    expect(second.onPrefPatch).toHaveBeenCalledWith({ subagentPolicy: "auto_when_useful" });
    expect(first.onPrefPatch).not.toHaveBeenCalled();
  });

  it("switches this conversation's tool autonomy through the saved-preference patch (#501)", async () => {
    const dock = fixture();
    dock.prefs = { ...dock.prefs!, toolAutonomy: "manual", planningMode: "off" };
    await render(dock);
    const select = tree.root.findByProps({ "aria-label": "Tool autonomy" });
    expect(select.props.value).toBe("manual");
    expect(select.props.disabled).toBe(false);
    const optionText = select.findAllByType("option").map((option) => option.children.join(""));
    expect(optionText).toEqual([
      "Safe Auto: tools run, approvals still apply",
      "Manual: no tools in this conversation",
    ]);
    await act(async () => select.props.onChange({ target: { value: "safe_auto" } }));
    expect(dock.onPrefPatch).toHaveBeenCalledWith({ toolAutonomy: "safe_auto" });
    dock.sending = true;
    await act(async () => tree.update(<ChatFeatureSettings dock={dock} />));
    expect(tree.root.findByProps({ "aria-label": "Tool autonomy" }).props.disabled).toBe(true);
  });
  it("says advisory planning keeps tools off whatever tool autonomy is saved", async () => {
    const dock = fixture();
    dock.prefs = { ...dock.prefs!, toolAutonomy: "safe_auto", planningMode: "advisory" };
    await render(dock);
    expect(tree.root.findByProps({ "aria-label": "Tool autonomy" }).props.value).toBe("safe_auto");
    const text = tree.root
      .findAllByType("p")
      .map((paragraph) => paragraph.children.join(""))
      .join(" ");
    expect(text).toContain("Advisory planning keeps tools off");
    expect(dock.onPrefPatch).not.toHaveBeenCalled();
  });
  it("offers active specialists, explains their focus and sends just the reviewed profile identity", async () => {
    const dock = fixture();
    dock.supervisedDelegationAvailable = true;
    const selection = { agentId: "qa-id", roleId: "qa", updatedAt: "one" };
    const profile = {
      ...selection,
      name: "QA",
      lifecycleStatus: "active",
      specialist: {
        whenToUse: "Check a release",
        approach: "Try an upgrade",
        verification: "Reopen the project",
        boundaries: "No deploy",
        handoff: "Summarize gaps",
      },
    };
    dock.agentProfiles = [
      profile,
      { ...profile, agentId: "archived", lifecycleStatus: "archived" },
      { ...profile, agentId: "legacy", specialist: undefined },
    ] as never;
    dock.onDismissDelegation = vi.fn();
    await render(dock);
    const picker = tree.root.findByProps({ "aria-label": "Specialist for this plan" });
    expect(picker.findAllByType("option").map((option) => option.props.value)).toEqual(["", "qa-id"]);
    await act(async () => picker.props.onChange({ target: { value: "qa-id" } }));
    expect(dock.onDismissDelegation).toHaveBeenCalledOnce();
    expect(JSON.stringify(tree.toJSON())).toContain("Check a release");
    const button = tree.root.findAllByType("button").find((item) => item.children.join("") === "Suggest delegation")!;
    await act(async () => button.props.onClick());
    expect(dock.onSuggestDelegation).toHaveBeenCalledWith(selection);
    expect(dock.onAcceptDelegation).not.toHaveBeenCalled();
    dock.delegationSuggestion = {
      selectedSpecialist: selection,
      roles: ["qa"],
      mode: "sequential",
      objective: "Run checks",
    } as never;
    await act(async () => tree.update(<ChatFeatureSettings dock={dock} />));
    expect(JSON.stringify(tree.toJSON())).toContain("Summarize gaps");
    const plan = tree.root.findByProps({ "aria-label": "Proposed delegation" });
    expect(plan.findAllByType("p")[1]!.children.join("")).toBe("QA");
    await act(async () => tree.unmount());
    await render({
      ...dock,
      agentProfiles: [profile, { ...profile, agentId: "other", roleId: "release" }] as never,
    });
    const reopened = tree.root.findByProps({ "aria-label": "Specialist for this plan" });
    expect(reopened.props.value).toBe("qa-id");
    expect(reopened.findAllByType("option").map((item) => item.children.join(""))).toEqual([
      "Let Chat suggest roles",
      "QA (Qa)",
      "QA (Release)",
    ]);
    await act(async () => tree.update(<ChatFeatureSettings dock={{ ...dock, agentProfiles: [] }} />));
    expect(JSON.stringify(tree.toJSON())).toContain("This profile changed or is unavailable.");
    const accept = tree.root.findAllByType("button").find((item) => item.children.join("") === "Approve delegation")!;
    expect(accept.props.disabled).toBe(true);
    await act(async () => tree.update(<ChatFeatureSettings dock={{ ...dock, selectedSessionId: "another" }} />));
    expect(tree.root.findByProps({ "aria-label": "Specialist for this plan" }).props.value).toBe("");
  });
  it("names the archived roles a proposed plan left out", async () => {
    const dock = fixture();
    dock.agentProfiles = [{ agentId: "a", roleId: "qa", name: "QA Goat", lifecycleStatus: "archived" }] as never;
    dock.delegationSuggestion = {
      roles: ["product"],
      archivedRoles: ["qa"],
      mode: "sequential",
      objective: "Plan it",
    } as never;
    await render(dock);
    const plan = tree.root.findByProps({ "aria-label": "Proposed delegation" });
    expect(plan.findAllByType("p").map((item) => item.children.join(""))).toContain(
      "Left out because archived: QA Goat",
    );
  });
  it("reads the profiles when it opens and when the person returns to this tab", async () => {
    const dock = fixture();
    dock.readAgentProfiles = vi.fn(async () => {});
    await render(dock);
    expect(dock.readAgentProfiles).toHaveBeenCalledTimes(1);
    vi.mocked(dock.readAgentProfiles).mockRejectedValueOnce(new Error("offline"));
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(dock.readAgentProfiles).toHaveBeenCalledTimes(2);
    await act(async () => tree.unmount());
    window.dispatchEvent(new Event("focus"));
    expect(dock.readAgentProfiles).toHaveBeenCalledTimes(2);
  });
  it("uses the existing governed suggestion, approval, and coding controllers", async () => {
    const dock = fixture();
    dock.supervisedDelegationAvailable = true;
    dock.codingDelegationAvailable = true;
    dock.delegationSuggestion = { mode: "sequential", objective: "Review the project", roles: ["QA"] } as never;
    await render(dock);
    const click = async (label: string) =>
      act(async () => {
        const button = tree.root.findAllByType("button").find((item) => item.children.join("") === label)!;
        expect(button.props.disabled).toBe(false);
        await button.props.onClick();
      });
    await click("Suggest delegation");
    await click("Delegate review");
    await click("Approve delegation");
    expect(dock.onSuggestDelegation).toHaveBeenCalledTimes(1);
    expect(dock.onRunCodeDelegation).toHaveBeenCalledWith("review");
    expect(dock.onAcceptDelegation).toHaveBeenCalledTimes(1);
    dock.sending = true;
    await act(async () => tree.update(<ChatFeatureSettings dock={dock} />));
    expect(tree.root.findAllByType("button").every((item) => item.props.disabled)).toBe(true);
  });
});
