import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopUpdateStatus } from "@goatcitadel/contracts";
const bridge = vi.hoisted(() => ({ status: null as DesktopUpdateStatus | null, requestDesktopUpdate: vi.fn() }));
vi.mock("./desktop-update-bridge", () => ({
  useDesktopUpdates: () => bridge.status,
  requestDesktopUpdate: bridge.requestDesktopUpdate,
}));
import type { DialogProps } from "../../cockpit/ui/Dialog";
vi.mock("../../cockpit/ui/Dialog", () => ({
  Dialog: ({ open, title, children }: DialogProps) => (open ? <section aria-label={title}>{children}</section> : null),
}));
import { DesktopUpdatesPanel } from "./DesktopUpdatesPanel";
import { DesktopUpdateSettings } from "../../cockpit/areas/settings/DesktopUpdateSettings";
import { __resetDesktopUpdateActionsForTests } from "./use-desktop-update-actions";

const available: DesktopUpdateStatus = {
  channel: "preview",
  phase: "available",
  installedVersion: "0.1.0-preview.1.0",
  installedCommit: "a".repeat(40),
  lastSuccessfulCheck: "2026-09-19T12:00:00Z",
  nextCheckAt: null,
  snoozedUntil: null,
  downloadedBytes: 0,
  downloadedPath: null,
  message: "An update is available.",
  availableRelease: {
    channel: "preview",
    tag: "preview-2-1",
    version: "0.1.0-preview.2.0",
    sourceCommit: "b".repeat(40),
    buildSequence: 2,
    publishedAt: "2026-09-19T12:00:00Z",
    releaseNotes: "Fix chat history.",
    publisherSigned: false,
    installer: { name: "setup.exe", url: "https://example.test/setup.exe", sizeBytes: 100, sha256: "c".repeat(64) },
  },
};
describe.each([
  ["classic", DesktopUpdatesPanel],
  ["cockpit", DesktopUpdateSettings],
] as const)("%s desktop update controls", (_name, Panel) => {
  beforeEach(() => {
    __resetDesktopUpdateActionsForTests();
    bridge.status = structuredClone(available);
    bridge.requestDesktopUpdate.mockReset().mockResolvedValue(undefined);
  });
  it("offers only a fixed GitHub guide for manual Stable, even with a previous unsigned notice", async () => {
    bridge.status = {
      ...available,
      channel: "stable",
      phase: "idle",
      availableRelease: null,
      unsignedNoticeVersion: "0.9.19",
      manualStableVersion: "1.0.0",
    };
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<Panel />);
    });
    const link = renderer.root.findByType("a");
    expect(link.props.href).toBe("https://github.com/goatcitadel/GoatCitadel/releases/tag/1.0.0");
    expect(link.props.rel).toBe("noopener noreferrer");
    expect(link.props.target).toBe("_blank");
    const output = JSON.stringify(renderer.toJSON());
    expect(output).toContain("Windows cannot verify the publisher.");
    expect(output).toContain("Manual update guide on GitHub");
    expect(output).not.toContain("windows-unsigned-");
    expect(
      renderer.root.findAllByType("button").some((button) => /Download|Install/.test(button.children.join(""))),
    ).toBe(false);
    expect(bridge.requestDesktopUpdate).not.toHaveBeenCalled();
    await act(async () => {
      renderer.unmount();
    });
  });
  it.each(["v1.0.0", "1.0.0/other", "1.0.1", "https://example.com"])("rejects manual tag %s", async (version) => {
    bridge.status = { ...available, phase: "idle", availableRelease: null, manualStableVersion: version };
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<Panel />);
    });
    expect(renderer.root.findAllByType("a")).toHaveLength(0);
    await act(async () => {
      renderer.unmount();
    });
  });
  it.each(["1.0.1", "0.9.19"])("shows the manual guide for %s alongside a Stable error", async (version) => {
    bridge.status = {
      ...available,
      channel: "stable",
      phase: "error",
      message: "Stable verification failed.",
      availableRelease: null,
      unsignedNoticeVersion: version,
    };
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<Panel />);
    });
    const output = JSON.stringify(renderer.toJSON());
    expect(output).toContain("releases/tag/windows-unsigned-" + version);
    expect(output).toContain("Stable verification failed.");
    expect(renderer.root.findAllByType("button").some((button) => button.children.includes("Download"))).toBe(false);
    expect(bridge.requestDesktopUpdate).not.toHaveBeenCalled();
    await act(async () => {
      renderer.unmount();
    });
  });
  it.each(["0.9", "00.9.19", "1.0.0.1", "1.0.0+build", "1.0.0/other"])("rejects invalid %s", async (version) => {
    bridge.status = { ...available, phase: "idle", availableRelease: null, unsignedNoticeVersion: version };
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<Panel />);
    });
    expect(JSON.stringify(renderer.toJSON())).not.toContain("releases/tag/windows-unsigned-");
    expect(bridge.requestDesktopUpdate).not.toHaveBeenCalled();
    await act(async () => {
      renderer.unmount();
    });
  });
  it("shows what an update waits for, and lets the operator update now or stop waiting", async () => {
    bridge.status = {
      ...available,
      phase: "downloaded",
      downloadedPath: "setup.exe",
      waiting: {
        version: "0.1.0-preview.2.0",
        state: "running",
        work: { items: [{ kind: "chat", title: "Compare heat pump prices" }], total: 3 },
      },
    };
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<Panel />);
    });
    const button = (label: string) =>
      renderer.root.findAllByType("button").find((entry) => entry.children.join("") === label);
    const text = JSON.stringify(renderer.toJSON());
    expect(text).toContain("Updating when running work finishes");
    expect(text).toContain("Still running: Compare heat pump prices, and 2 more");
    expect(button("Update and restart")).toBeUndefined();

    await act(async () => button("Don’t update yet")!.props.onClick());
    expect(bridge.requestDesktopUpdate).toHaveBeenLastCalledWith("cancel-wait", expect.anything());
    await act(async () => button("Update now")!.props.onClick());
    expect(bridge.requestDesktopUpdate).toHaveBeenLastCalledWith("install", {
      channel: undefined,
      releaseTag: "preview-2-1",
    });
    await act(async () => {
      renderer.unmount();
    });
  });
  it("says so when the app cannot check what is running", async () => {
    bridge.status = {
      ...available,
      phase: "downloaded",
      downloadedPath: "setup.exe",
      waiting: { version: "0.1.0-preview.2.0", state: "unknown", work: { items: [], total: 0 } },
    };
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<Panel />);
    });
    const announced = renderer.root.findAllByProps({ role: "status" }).flatMap((entry) => entry.children);
    expect(announced.join(" ")).toContain("could not check what is running");
    await act(async () => {
      renderer.unmount();
    });
  });
  it("names the card App updates in both shells", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<Panel />);
    });
    const text = JSON.stringify(renderer.toJSON());
    expect(text).toContain("App updates");
    expect(text).not.toContain("Application updates");
    await act(async () => {
      renderer.unmount();
    });
  });
  it("shows versions and unsigned truth and waits for an explicit download click", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<Panel />);
    });
    const text = JSON.stringify(renderer.toJSON());
    expect(text).toContain("Unsigned preview");
    expect(text).toContain("0.1.0-preview.2.0");
    expect(bridge.requestDesktopUpdate).not.toHaveBeenCalled();
    const button = renderer.root.findAllByType("button").find((candidate) => candidate.children.includes("Download"))!;
    await act(async () => {
      button.props.onClick();
    });
    expect(bridge.requestDesktopUpdate).toHaveBeenCalledWith(
      "download",
      expect.objectContaining({ releaseTag: "preview-2-1" }),
    );
    bridge.status = { ...available, phase: "downloaded", downloadedPath: "setup.exe", downloadedBytes: 100 };
    await act(async () => renderer.update(<Panel />));
    const action = (name: string) =>
      renderer.root.findAllByType("button").find((candidate) => candidate.children.includes(name));
    expect(action("Download")).toBeUndefined();
    expect(JSON.stringify(renderer.toJSON())).toContain("Unsigned preview");
    expect(bridge.requestDesktopUpdate).toHaveBeenCalledTimes(1);
    await act(async () => action("Update and restart")!.props.onClick());
    await act(async () => action("Show installer")!.props.onClick());
    expect(bridge.requestDesktopUpdate).toHaveBeenNthCalledWith(
      2,
      "install",
      expect.objectContaining({ releaseTag: "preview-2-1" }),
    );
    expect(bridge.requestDesktopUpdate).toHaveBeenNthCalledWith(3, "reveal", expect.anything());
    await act(async () => {
      renderer.unmount();
    });
  });
  it("offers channel selection and persisted snoozing through the native owner", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<Panel />);
    });
    await act(async () => {
      renderer.root.findByType("select").props.onChange({ target: { value: "stable" } });
    });
    expect(bridge.requestDesktopUpdate).toHaveBeenCalledWith("channel", expect.objectContaining({ channel: "stable" }));
    const later = renderer.root
      .findAllByType("button")
      .find((candidate) => candidate.children.includes("Remind me tomorrow"))!;
    await act(async () => {
      later.props.onClick();
    });
    expect(bridge.requestDesktopUpdate).toHaveBeenCalledWith("snooze", expect.anything());
    await act(async () => {
      renderer.unmount();
    });
  });
  it("has a useful browser fallback and disables controls during download", async () => {
    bridge.status = null;
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<Panel />);
    });
    expect(JSON.stringify(renderer.toJSON())).toContain("installed Windows app");
    expect(renderer.root.findAllByType("button")).toHaveLength(0);
    bridge.status = { ...available, phase: "downloading", downloadedBytes: 50 };
    await act(async () => {
      renderer.update(<Panel />);
    });
    expect(renderer.root.findByType("progress").props.value).toBe(50);
    expect(renderer.root.findAllByType("button").every((button) => button.props.disabled)).toBe(true);
    await act(async () => {
      renderer.unmount();
    });
  });
  it("keeps one dispatch pending across a settings remount and rereads the host after an uncertain reply", async () => {
    let reject!: (reason: Error) => void;
    bridge.requestDesktopUpdate.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, fail) => {
          reject = fail;
        }),
    );
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<Panel />);
    });
    const button = (name: string) =>
      renderer.root.findAllByType("button").find((item) => item.children.includes(name))!;
    const send = button("Download").props.onClick;
    await act(async () => {
      send();
      send();
    });
    expect(bridge.requestDesktopUpdate).toHaveBeenCalledTimes(1);
    await act(async () => {
      renderer.unmount();
    });
    await act(async () => {
      renderer = create(<Panel />);
    });
    expect(button("Download").props.disabled).toBe(true);
    await act(async () => {
      reject(new Error("The host did not respond."));
    });
    expect(JSON.stringify(renderer.toJSON())).toContain("refresh host status");
    expect(button("Download").props.disabled).toBe(true);
    await act(async () => {
      button("Download").props.onClick();
    });
    expect(bridge.requestDesktopUpdate).toHaveBeenCalledTimes(1);
    expect(button("Check for updates").props.disabled).toBe(false);
    await act(async () => {
      await button("Check for updates").props.onClick();
    });
    expect(bridge.requestDesktopUpdate).toHaveBeenNthCalledWith(
      2,
      "check",
      expect.objectContaining({ releaseTag: available.availableRelease!.tag }),
    );
    expect(button("Download").props.disabled).toBe(false);
    await act(async () => {
      await button("Download").props.onClick();
    });
    expect(bridge.requestDesktopUpdate).toHaveBeenCalledTimes(3);
    await act(async () => {
      renderer.unmount();
    });
  });
});

describe("Cockpit rollback controls", () => {
  const rollback = {
    targetBuild: "0.9.10-build",
    installerSha256: "a".repeat(64),
    backupName: "pre-upgrade-to-0.9.11",
  };
  const ready = {
    state: "ready",
    targetBuild: rollback.targetBuild,
    version: "0.9.10",
    installedAt: "2026-11-28T12:00:00Z",
    restorePointAt: "2026-11-30T12:00:00Z",
    recoveryBackupName: "pre-rollback-2026-12-03",
    request: rollback,
  } as const;

  beforeEach(() => {
    __resetDesktopUpdateActionsForTests();
    bridge.requestDesktopUpdate.mockReset().mockResolvedValue(undefined);
    bridge.status = {
      ...available,
      rollbackOptions: [
        ready,
        {
          state: "blocked",
          targetBuild: "0.9.9-build",
          version: "0.9.9",
          installedAt: "2026-11-24T12:00:00Z",
          reason: "A verified backup is missing.",
        },
      ],
    };
  });

  it("shows a blocked reason and sends the reviewed binding only after confirmation", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<DesktopUpdateSettings />);
    });
    try {
      expect(JSON.stringify(renderer.toJSON())).toContain("A verified backup is missing.");
      const review = renderer.root.findByProps({ "aria-label": "Review rollback to 0.9.10" });
      await act(async () => {
        review.props.onClick();
      });
      expect(bridge.requestDesktopUpdate).not.toHaveBeenCalled();
      const confirm = () =>
        renderer.root.findAllByType("button").find(({ children }) => children.includes("Back up and roll back"));
      expect(confirm()).toBeTruthy();
      const reviewText = JSON.stringify(renderer.toJSON());
      expect(reviewText).toContain("pre-rollback-2026-12-03");
      expect(reviewText).toContain("upgrade again to the version that created it");
      expect(reviewText).toContain("separate offline step");
      expect(reviewText).toContain("config/");
      expect(reviewText).toContain("runtime-root/.env");
      await act(async () => {
        confirm()?.props.onClick();
      });
      expect(bridge.requestDesktopUpdate).toHaveBeenCalledWith("rollback", { rollback });
    } finally {
      await act(async () => {
        renderer.unmount();
      });
    }
  });

  it("refuses confirmation after the restore point changes", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(<DesktopUpdateSettings />);
    });
    try {
      const review = renderer.root.findByProps({ "aria-label": "Review rollback to 0.9.10" });
      await act(async () => {
        review.props.onClick();
      });
      bridge.status = { ...available, rollbackOptions: [{ ...ready, restorePointAt: "2026-12-01T12:00:00Z" }] };
      await act(async () => {
        renderer.update(<DesktopUpdateSettings />);
      });
      const confirm = () =>
        renderer.root.findAllByType("button").find(({ children }) => children.includes("Back up and roll back"));
      expect(confirm()?.props.disabled).toBe(true);
      await act(async () => {
        confirm()?.props.onClick();
      });
      expect(bridge.requestDesktopUpdate).not.toHaveBeenCalled();
    } finally {
      await act(async () => {
        renderer.unmount();
      });
    }
  });
});
