import { describe, expect, it } from "vitest";
import { hasEmailDraftIntent } from "./email-draft-detect.js";

describe("email draft detection", () => {
  it("reads requests to draft or compose an email", () => {
    expect(hasEmailDraftIntent("Draft an email to the plumber asking for a quote, but don't send it.")).toBe(true);
    expect(hasEmailDraftIntent("Can you draft a quick e-mail to my landlord about the heater?")).toBe(true);
    expect(hasEmailDraftIntent("Compose an email to Sam about Friday.")).toBe(true);
    expect(hasEmailDraftIntent("Save this as a Gmail draft.")).toBe(true);
    expect(hasEmailDraftIntent("Write a draft reply to Dana's email.")).toBe(true);
  });

  it("leaves other drafting and email talk alone", () => {
    expect(hasEmailDraftIntent("Draft a blog post about spring gardening.")).toBe(false);
    expect(hasEmailDraftIntent("Check my inbox for anything from the landlord.")).toBe(false);
    expect(hasEmailDraftIntent("Write a function that validates an email address.")).toBe(false);
    expect(hasEmailDraftIntent("The draft of my essay is done. Email me a summary later.")).toBe(false);
  });
});
