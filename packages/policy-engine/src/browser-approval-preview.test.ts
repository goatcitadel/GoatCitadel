import { describe, expect, it } from "vitest";
import { browserApprovalPreview } from "./browser-approval-preview.js";
import { BROWSER_ERRAND_GOAL_MAX_CHARS, browserErrandScopeOf, DESKTOP_ERRAND_GOAL_MAX_CHARS } from "./tool-registry.js";

describe("browser approval previews", () => {
  it("shows the search query, backend and result limit", () => {
    expect(
      browserApprovalPreview("browser.search", { query: "launch notes", backend: "native", maxResults: 3 }),
    ).toMatchObject({ target: "native", input: "launch notes", optionsSummary: "Maximum results: 3" });
  });

  it("shows the scope of reads and clears, even without a filter", () => {
    expect(browserApprovalPreview("browser.cookies.clear", {})?.input).toBe("All cookies within the allowed scope");
    expect(browserApprovalPreview("browser.storage.get", { origin: "https://example.test" })?.input).toBe(
      "Origin: https://example.test\nStorage: both",
    );
  });

  it("shows browser state targets without echoing values", () => {
    const cookie = browserApprovalPreview("browser.cookies.set", {
      cookies: [{ name: "session", domain: "example.test", value: "cookie-value" }],
    });
    const storage = browserApprovalPreview("browser.storage.set", {
      origin: "https://example.test",
      entries: { session: "storage-value" },
    });
    const context = browserApprovalPreview("browser.context.configure", {
      httpCredentials: { username: "account", password: "credential-value" },
    });
    expect(cookie?.input).toContain("Cookie name: session");
    expect(storage?.input).toContain("Entry: session");
    expect(context?.input).toBe("HTTP credentials: Update");
    expect(JSON.stringify([cookie, storage, context])).not.toMatch(/cookie-value|storage-value|credential-value/);
  });

  it("shows the errand goal when starting a browser or desktop errand needs approval", () => {
    const goal = "Open Discord and send yo in the general channel";
    const browser = browserApprovalPreview("browser.errand", { goal });
    const desktop = browserApprovalPreview("desktop.errand", { goal: `  ${goal}  ` });
    expect(browser).toMatchObject({ target: "GoatCitadel's own browser window on this PC", input: goal });
    expect(desktop).toMatchObject({ target: "The Windows app selected on this PC", input: goal });
    expect(browser?.summary).toContain("asks again before");
    expect(browserApprovalPreview("browser.errand", { goal: "  " })).toBeUndefined();
  });

  it("shows only the part of a long browser goal the errand will run, and refuses an over-long desktop goal", () => {
    const head = "a".repeat(BROWSER_ERRAND_GOAL_MAX_CHARS);
    const browser = browserApprovalPreview("browser.errand", { goal: `  ${head} but never post anything` });
    expect(browser?.input).toBe(head);
    expect(browser?.summary).toContain(`Only the first ${BROWSER_ERRAND_GOAL_MAX_CHARS} characters`);
    expect(browserApprovalPreview("browser.errand", { goal: head })?.summary).not.toContain("Only the first");
    expect(
      browserApprovalPreview("desktop.errand", { goal: "b".repeat(DESKTOP_ERRAND_GOAL_MAX_CHARS + 1) }),
    ).toBeUndefined();
    expect(browserApprovalPreview("desktop.errand", { goal: "b".repeat(DESKTOP_ERRAND_GOAL_MAX_CHARS) })).toBeDefined();
  });

  it("says a read-only browser errand skips risky steps instead of asking", () => {
    const readOnly = browserApprovalPreview("browser.errand", { goal: "compare prices", scope: "read_only" });
    expect(readOnly?.summary).toContain("read-only");
    expect(readOnly?.summary).toContain("skips steps that look like signing in, submitting a form");
    expect(readOnly?.summary).toContain("doesn't recognize as one of these can still run without asking");
    expect(readOnly?.summary).not.toContain("asks again before");
    const acting = browserApprovalPreview("browser.errand", { goal: "order it", scope: "act_with_approval" });
    expect(acting?.summary).toContain("asks again before");
    // A desktop errand has no scope: an unexpected one changes nothing.
    expect(browserApprovalPreview("desktop.errand", { goal: "x", scope: "read_only" })?.summary).toContain(
      "asks again before",
    );
  });

  it("reads a browser errand's scope, treating anything but read_only as acting with approval", () => {
    expect(browserErrandScopeOf({ scope: "read_only" })).toBe("read_only");
    expect(browserErrandScopeOf({ scope: "act_with_approval" })).toBe("act_with_approval");
    expect(browserErrandScopeOf({})).toBe("act_with_approval");
    expect(browserErrandScopeOf({ scope: "READ_ONLY" })).toBe("act_with_approval");
  });
});
