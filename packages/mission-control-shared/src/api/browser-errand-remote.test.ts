import { describe, expect, it } from "vitest";
import { ApiRequestError } from "./http-internal.js";
import { describeBrowserErrandPointerRefusal, readBrowserErrandPointerRefusal } from "./browser-errand-remote.js";

const conflict = (body: unknown) =>
  new ApiRequestError("API error 409", { kind: "http", method: "POST", path: "/x", status: 409, body });

describe("browser errand pointer refusals", () => {
  it("reads a refusal and keeps the Gateway's own words for it", () => {
    const error = conflict({ error: "The page changed. Look again, then press.", reason: "page_changed" });
    expect(readBrowserErrandPointerRefusal(error)).toBe("page_changed");
    expect(describeBrowserErrandPointerRefusal(error)).toBe("The page changed. Look again, then press.");
  });

  it("gives no words for a conflict that is not a pointer refusal, or a refusal without words", () => {
    expect(describeBrowserErrandPointerRefusal(conflict({ error: "Busy.", reason: "something_else" }))).toBeUndefined();
    expect(describeBrowserErrandPointerRefusal(conflict({ reason: "not_pressed" }))).toBeUndefined();
    expect(describeBrowserErrandPointerRefusal(new Error("offline"))).toBeUndefined();
  });
});
