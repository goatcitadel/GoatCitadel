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
    expect(tree.root.findByProps({ "aria-label": "Fallback provider" }).props.value).toBe("");
    expect(dock.onPrefPatch).not.toHaveBeenCalled();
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
