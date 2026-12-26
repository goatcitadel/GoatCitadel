import { describe, expect, it } from "vitest";
import {
  presentApprovalKind,
  presentExportValidation,
  presentImportCompatibility,
  presentRecordedCancellation,
  presentRunFailure,
} from "./work-vocabulary";

describe("Work run label maps", () => {
  it("names known approval kinds and falls back to Other for anything else", () => {
    expect(presentApprovalKind("tool.invoke")).toBe("Use a tool");
    expect(presentApprovalKind("something_new")).toBe("Other");
    expect(presentApprovalKind("__proto__")).toBe("Other");
    expect(presentApprovalKind("constructor")).toBe("Other");
    expect(presentApprovalKind("toString")).toBe("Other");
  });

  it("names automation validation values and falls back to Not recognised", () => {
    expect(presentExportValidation("blocked")).toBe("Blocked");
    expect(presentExportValidation("ready_for_operator_import_review")).toBe("Ready for your import review");
    expect(presentExportValidation("__proto__")).toBe("Not recognised");
    expect(presentExportValidation("constructor")).toBe("Not recognised");
    expect(presentImportCompatibility("not_verified")).toBe("Not verified");
    expect(presentImportCompatibility("__proto__")).toBe("Not recognised");
    expect(presentImportCompatibility("constructor")).toBe("Not recognised");
  });
});

describe("recorded cancellations", () => {
  it("says an operator cancelled only for a recorded operator or signed-in caller", () => {
    for (const text of [
      "cancelled by operator",
      "Cancelled by operator.",
      "cancelled by auth:[REDACTED]",
      "cancelled by auth:none",
      "cancelled by device:abc",
      "cancelled by companion:xyz",
      "cancelled by ip:10.0.0.2",
      "cancelled by background-task-rail:operator",
      "cancelled by token:ab12cd",
      "cancelled by basic:admin",
      "cancelled by loopback:127.0.0.1",
      "cancelled by anonymous",
      "cancelled by fanout:operator_stop",
    ]) {
      expect(presentRecordedCancellation(text)).toBe("Cancelled by an operator.");
    }
  });

  it("words the system and parent causes truthfully", () => {
    expect(presentRecordedCancellation("cancelled by fanout:parent_cancelled")).toBe(
      "Cancelled because the run that started it was cancelled.",
    );
    expect(presentRecordedCancellation("cancelled by abort_signal")).toBe(
      "Cancelled because the request that started it was stopped.",
    );
    expect(presentRecordedCancellation("cancelled by worktree-lease-fence")).toBe("Cancelled by the system.");
  });

  it("leaves text it cannot classify alone", () => {
    expect(presentRecordedCancellation("cancelled by orchestration")).toBeUndefined();
    expect(presentRecordedCancellation("cancelled by fanout:something_else")).toBeUndefined();
    expect(presentRecordedCancellation("cancelled by discord:123")).toBeUndefined();
    expect(presentRecordedCancellation("cancelled by")).toBeUndefined();
    expect(presentRecordedCancellation("Tool failed, cancelled by operator")).toBeUndefined();
    expect(presentRecordedCancellation("")).toBeUndefined();
  });
});

describe("recorded command failures", () => {
  it.each([
    ["exitCode=3, timedOut=false)", "The command ended with exit code 3."],
    [
      "exitCode=1, timedOut=false) stderr: 3 links (of 9) broke",
      "The command ended with exit code 1. It printed: 3 links (of 9) broke",
    ],
    [
      "exitCode=null, timedOut=true) stderr: ...still busy",
      "The command took too long and was stopped. It printed: ...still busy",
    ],
    ["exitCode=null, timedOut=false)", "The command was stopped before it ended."],
    ["exitCode=null, timedOut=false, spawnError=ENOENT)", "The command wasn't found."],
    ["exitCode=null, timedOut=false, spawnError=EACCES)", "The command couldn't start (EACCES)."],
  ])("reads %s as plain words", (details, words) => {
    expect(presentRunFailure(`no_agent cron job failed: nightly-links (${details}`)).toBe(words);
  });

  it("leaves any other failure as it was recorded", () => {
    for (const text of ["The inbox was unavailable.", "no_agent cron job missing command: nightly-links"])
      expect(presentRunFailure(text)).toBe(text);
  });
});
